# Bun adapter: query string, headers and remote address (`bun-query-headers`)

Area: `src/bun.js` — `HttpRequest.getQuery(key)`, `getHeader`, `forEach`, `getRemoteAddressAsText` and
`addressText`. Engine: Bun 1.4.5 (the file only runs under Bun).

**As combined** (`combined-bun.md`): all three optimizations are in the combined `src/bun.js`. Three things differ,
marked below and summed up in the last section:

- a cache miss of 2 encodes with the WebSocket area's scratch-buffer `arrayBufferOf`;
- the cache also serves `WebSocket.getRemoteAddressAsText()`, where the WebSocket area had its own encoding;
- `getHeader()` received a parity fix.

## Machine and method

- Intel Xeon E5-2696 v3 @ 2.30 GHz (Haswell, 36 logical CPUs, shared machine), Linux 6.12, Bun 1.4.5.
- Every timing run went through `.tools/perf/benchslot` (two reserved physical cores), the measured
  process pinned with `taskset -c $BENCH_SERVER_CPU`, the load generator with `$BENCH_CLIENT_CPU`.
- "base" is `.tools/base/dist/bun.js` (identical to the untouched `src/bun.js`), "head" is the edited
  `src/bun.js`. Both are loaded into the same process for micro-benchmarks and run ABAB… interleaved,
  order swapped each round.
- Micro-benchmarks load each copy of `bun.js` with its internal classes exported:

  ```js
  const load = (file) => {
    const src = fs.readFileSync(file, 'utf8') + '\nmodule.exports.__i = { HttpRequest, HttpResponse, addressText };';
    const m = { exports: {} };
    new Function('module', 'exports', 'require', src)(m, m.exports, require);
    return m.exports.__i;
  };
  ```

- End-to-end: one Bun process serves `uWS.App().get('/api/items', handler)` from the copy under test;
  a small C load generator (epoll, 32 connections, 16 pipelined `GET`s per connection) loads it for
  6 s; req/s is the median of the per-second counts after the first two seconds, CPU per request is
  `process.cpuUsage()` of the server over the same window divided by the requests it served. A fresh
  server per run, base and head alternating, 7 rounds.

## Kept optimizations

### 1. `getQuery(key)`: walk the query in place instead of `new URLSearchParams(query).get(key)`

**What changed.** `HttpRequest.getQuery(key)` calls a new module-level `queryValue(query, key)` (with
helper `queryDecoded`) instead of building a `URLSearchParams` for every lookup.

**How it works.** `queryValue` walks the `&`-separated pairs of the raw query with `indexOf('&', from)`;
the position of the next `=` is remembered across pairs (searched again only once the walk has passed
it), so every character is looked at by one native search at most. A pair matches when its raw name has
the key's length and `query.startsWith(key, start)` holds; the value is then the one `slice` up to the
next `&`. No intermediate array, no list of pairs, no decoding of pairs that are skipped.
It reproduces the URLSearchParams rules exactly:

- one leading `?` is dropped, empty pairs are skipped, a pair without `=` has the value `''`, the name
  ends at the first `=`, the first matching pair wins;
- when the query contains `%` or `+`, names that could decode to the key are decoded (`+` → space,
  then `decodeURIComponent`). Decoding never makes a name longer, so only names at least as long as the
  key are decoded; a raw name equal to the key counts only if the key has no `%`/`+`;
- whenever `decodeURIComponent` throws (malformed escape, invalid UTF-8 — cases where URLSearchParams
  is lenient and inserts the text or U+FFFD), and whenever the key is not a string or the key or the
  query holds a lone surrogate (URLSearchParams turns those into U+FFFD), the call falls back to
  `new URLSearchParams(query).get(key) ?? undefined`, the old code. `decodeURIComponent` only succeeds
  on valid UTF-8, where it agrees with the URL percent-decoder.

**Why it is faster.** On Bun, `URLSearchParams` is a native WebCore object: constructing it crosses into
C++, parses and percent-decodes every pair of the query into a vector of string pairs, allocates the
wrapper, and `get` crosses back. That costs ~1.5 µs for a short query, and it was paid again for every
key looked up. The walk stays in JS: `indexOf`, `startsWith` and `slice` are JSC intrinsics on the
8-bit string (the slice is a substring that shares the buffer), so a lookup is a few dozen
nanoseconds of searching plus one small allocation.

**Benchmark.** Micro: `new HttpRequest({url, …})` per iteration (64 distinct URLs rotated) and the
listed lookups, the lengths of the results summed into a printed sink; 300 000 iterations per round,
warmed up with 200 000, 9 rounds ABAB. ns per request (construction + lookups):

| case | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| `page=3&sort=name&limit=20&q=shoes&color=red&n=i`, 1 key | 3225 (2601–4508) | 873 (714–2891) | −72.9 % |
| same query, 3 keys (`page`, `q`, a missing one) | 9327 (8221–9830) | 1427 (1029–1755) | −84.7 % |
| `id=12345&n=i`, 1 key | 1606 (1422–1952) | 534 (465–652) | −66.7 % |
| `q=hello+world&lang=en-US&redirect=%2Fhome%3Fx%3D1&n=i`, 2 keys (decoded) | 4694 (4026–5041) | 1859 (1443–2284) | −60.4 % |

End-to-end: handler `req.getQuery('q'); req.getQuery('page'); req.getQuery('limit'); res.end(…)`, request
`GET /api/items?page=3&sort=name&limit=20&q=shoes&color=red`, 7 rounds:

| | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| req/s | 10 349 (8 829–10 846) | 14 341 (13 630–23 167) | +38.6 % |
| user CPU ns/request | 17 811 (13 755–19 319) | 9 473 (9 165–10 568) | −46.8 % |

```sh
benchslot sh -c '.tools/qh/e2e.sh query 7 6 "/api/items?page=3&sort=name&limit=20&q=shoes&color=red"'
# per run: bun srv.js <bun.js> <port> query  +  pload 32 <port> 16 6 <target>
```

**Correctness.** Differential fuzz of base `getQuery` against head `getQuery` on the same fake requests
(`{ url: 'http://h/p?' + query }`): all combinations of 26 edge-case queries (empty, `?`, `&&`, `=`,
`a=b=c`, duplicate keys, `??a=1`, `a+b=c+d`, `%`, `a=%zz`, `%2B=%2B` …) with 22 edge keys (`''`, `'a b'`,
`'a+b'`, `'%'`, `'='`, `'&'`, lone surrogate, `'�'`, emoji …) and non-string keys (`undefined`, `null`, a
number, an object, an `ArrayBuffer`, a `Symbol` — errors compared too), plus 2 000 000 random queries
built from atoms that include malformed escapes (`%`, `%2`, `%zz`, `%%`, `%g1`), truncated, overlong and
surrogate UTF-8 (`%E2%82`, `%C0%AF`, `%ED%A0%80`, `%FF`), a BOM, `+`, `?`, `#`, NUL, non-ASCII and lone
surrogates, with keys taken raw or decoded from the query itself or random (xorshift32 generator,
1 565 434 distinct queries), plus 500 000 request objects on which 2–6 keys (and `getQuery()` without a
key) are looked up one after the other: **4 002 132 lookups, 0 differences**. Two deliberate mutants
(decoding only strictly longer names; matching raw names equal to a key with `+`) are caught by the same
fuzz (3 272 and 15 009 differences in 200 523). `runtests all`: same three lines as the baseline.

### 2. `getRemoteAddressAsText()`: the converted address is cached per address

**What changed.** `HttpResponse.getRemoteAddressAsText()` and `WebSocket.getRemoteAddressAsText()` call a
new `addressBuffer(address)` instead of `encoder.encode(addressText(address)).buffer`. `addressBuffer`
keeps the encoded `ArrayBuffer` of every address it converted in a module-level `Map` (cleared when it
reaches 1024 entries, so memory stays bounded whatever the clients) and returns `buffer.slice(0)`.
The `requestIP() === null` case is unchanged.

*As combined:* on a miss the text is encoded with `arrayBufferOf` (the scratch buffer of the WebSocket area)
instead of `encoder.encode(...).buffer`. In the combined file that was −15.3 % on the WebSocket call, −5.4 % with
4 096 distinct addresses, −3.2 % on IPv4, and the same on a single v6 address. The WebSocket area's own change of
`WebSocket.getRemoteAddressAsText()` (encode on every call, 1 260 ns) gave way to this cache (281 ns).

**How it works / why it is faster.** `addressText` expands an IPv6 address to the eight 4-digit groups
the addon prints. It does this with `split`, `map(Number)`, a template string, array spreads, `fill`,
`padStart` and `join` — about a dozen short-lived arrays and strings, 3–4.5 µs on Bun for
`::ffff:127.0.0.1` or `::1`. Then `TextEncoder.encode` crosses into native code and allocates a
`Uint8Array` plus its buffer. A server sees the same few client addresses again and again (every request
of a keep-alive connection has the same one), so a `Map` hit on the address string (hashed once, then
cached in the string) replaces all of that; `slice(0)` of the cached buffer is one native copy of ≤39
bytes. The caller still gets its own fresh `ArrayBuffer`, as before (it may write to it or transfer it).
An IPv4 address (`127.0.0.1`, which `addressText` returns unchanged) only saves the encode: within noise.

**Benchmark.** Micro: per iteration a `new HttpResponse({}, { requestIP: () => ip })` and one
`getRemoteAddressAsText()`, the last byte summed into a sink (the native `requestIP` is faked: it is
the same on both sides); 200 000 iterations per round, 9 rounds ABAB, ns per call:

| case | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| `127.0.0.1` | 1028 (740–1485) | 869 (781–973) | −15.5 % (inside the spread: no win claimed) |
| `::ffff:10.0.i.7`, 64 rotating clients | 5880 (5753–6082) | 1097 (817–1259) | −81.3 % |
| `::1` | 3981 (3260–4612) | 1175 (953–1495) | −70.5 % |

End-to-end: handler `res.end(String(res.getRemoteAddressAsText().byteLength))`, the server listening on
`::` (dual stack, so the 127.0.0.1 client is `::ffff:127.0.0.1`), `GET /api/items`, 7 rounds:

| | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| req/s | 14 519 (13 254–17 081) | 22 617 (20 130–25 383) | +55.8 % |
| user CPU ns/request | 17 233 (14 829–19 891) | 9 570 (8 764–11 602) | −44.5 % |

```sh
benchslot sh -c 'HOST=:: .tools/qh/e2e.sh addr 7 6 /api/items'
```

**Correctness.** Differential fuzz of base and head `getRemoteAddressAsText()` (bytes, byteLength,
resizable, or the error thrown) and `addressText` on 1 000 000 addresses: random IPv4, v4-mapped,
compressed and full IPv6, a pool of 50 repeated addresses (cache hits), malformed strings (`''`, `::`,
`:::`, `1::2::3`, `1:::2`, nine groups with `::` — a RangeError —, `1.2.3`, `1.2.3.4.5`, `::ffff:1e2.0x10. 1.`,
`fe80::1%eth0`, random `[0-9a-f:.]` strings) and `requestIP() === null`; 569 730 distinct addresses, so
the cache is cleared many times. Along the way head buffers are written to
and transferred (detached) to prove later answers are unaffected. **0 differences.** `runtests all`:
same lines as the baseline.

### 3. `addressText`: one pass over a well-formed address

**What changed.** `addressText(address)` first calls the new `addressTextFast(address)` (helper
`digitsEnd`); only when that returns `null` does the original code run, unchanged.

**How it works.** `addressTextFast` walks the address once with `charCodeAt`: each group of 1–4 hex
digits is appended to the text before or after the `::` already padded (`'0000'.slice(n) + group`), a
trailing dotted quad (four decimal octets of 1–3 digits, each ≤ 255) becomes two padded hex groups, and
the missing zero groups are inserted at the end. Anything else — a fifth hex digit, an empty group, a
second `::`, a lone `:` at either end, a malformed or out-of-range quad, more than eight groups with a
`::` (where the original code throws a RangeError) — returns `null` and takes the original path, so odd
input gives exactly the old result or error.

**Why it is faster.** The original builds the answer from `split(':')`, `split('.')`, `map(Number)`, two
`split('::')`/`split(':')` arrays, spreads, `Array(n).fill`, `map(padStart)` and `join`: on Bun every
`split` alone costs 250–330 ns here and each step allocates. The one pass allocates only the substrings
it appends. It matters when the cache of optimization 2 misses: a client's first request, or a server
with more distinct clients than the 1024 entries.

**Benchmark.** Micro, same harness as optimization 2, base = the code after optimization 2, 9 rounds,
ns per `getRemoteAddressAsText()`:

| case | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| `::ffff:10.a.b.7`, 4096 rotating clients (every call misses) | 12 590 (11 778–14 601) | 9 236 (8 132–9 704) | −26.6 % |
| `2001:db8:i::42`, 4096 rotating clients (misses) | 10 451 (9 599–12 218) | 7 500 (7 173–8 174) | −28.2 % |
| `127.0.0.1` / 64 v4-mapped clients / `::1` (cache hits) | 1243 / 1592 / 1299 | 1117 / 1238 / 1296 | inside the spread (not touched) |

`addressText` alone (single run, 10⁶ calls, not interleaved, for orientation): v4-mapped 3.7–4.0 µs →
1.7 µs, `2001:db8:i::42` 3.2 µs → 0.9 µs.

End-to-end: the address route on `::`; the load generator binds each of 2048 connections to its own
source address `127.1.x.y` (more distinct clients than the cache holds, one request in flight per
connection), 7 rounds, base = after optimization 2:

| | base median (min–max) | head median (min–max) | delta |
| --- | --- | --- | --- |
| req/s | 13 539 (11 812–15 402) | 14 660 (14 321–17 304) | +8.3 % (inside the spread) |
| user CPU ns/request | 21 047 (18 226–23 450) | 15 600 (15 164–17 505) | −25.9 % |

```sh
benchslot sh -c 'HOST=:: SRC_SPREAD=1 CONNS=2048 DEPTH=1 BASE=<bun.js after opt. 2> .tools/qh/e2e.sh addr 7 6 /api/items'
```

**Correctness.** The address fuzz of optimization 2 (1 000 000 addresses, 569 730 distinct, malformed
ones included, errors compared) against the untouched base: **0 differences**. Mutant check: dropping
the `zeros < 0` bail-out (which keeps the RangeError of the original) gives 1 355 differences in
100 000. `runtests all`: same lines as the baseline.

## Tried and rejected

- **Pass 3, header access (dropped, nothing kept).**
  - `forEach` via `headers.toJSON()` + sorted keys instead of `headers.forEach`: 2733 ns vs 1689 ns per
    call on a real 8-header request — slower; `for…of` over the headers was slower still (2607 vs 2217 ns
    in an earlier run), `toJSON()` alone already costs 1358 ns. Bun also orders `forEach` (sorted names,
    `set-cookie` entries last) differently from `toJSON` (common headers first), so any of these would
    need extra work to stay identical.
  - `getHeader` with the `Headers` object cached on the request (`this._headers ??= request.headers`) and
    the `text()` call skipped for strings: 3 lookups 517 → 432 ns (−16 %, 9 rounds, ranges 400–567 vs
    384–513), then 793 → 756 ns (−4.6 %, 15 rounds) while an A/A control of identical code moved −7.6 %:
    noise. `request.headers` costs ~20 ns, `get` ~100–180 ns of native work that no JS change avoids.
  - `getQuery`: the whole-query checks (`isWellFormed`, `%`, `+`) computed once per request instead of
    per lookup: plain 3 keys 1937 → 1920 ns, encoded 2 keys 3091 → 2736 ns, 1 key +1 % / +8 %; all inside
    the spread. Each check is one native scan of a short string (~40 ns).
  - `getQuery` on encoded queries: remembering the next `%` and `+` so names and values without one are
    neither sliced nor decoded: mixed `utm_…&q=red+shoes&page=2` 4052 → 3165 ns (−22 %, ranges just
    touch: 3570–4298 vs 2945–3568), fully encoded +8.9 %, plain unchanged; end-to-end on the mixed
    query no difference (req/s 25 801–29 901 base vs 26 782–33 001 head, user 8.2–9.0 vs 7.7–10.2 µs/req;
    the run hit the 8-minute limit after 9 of 14 servers). Not kept.
- **Pass 5, loop fusion in the query walk (dropped).** One `charCodeAt` loop per pair finding both
  the first `=` and the next `&`, instead of the two remembered-position `indexOf` searches: plain 1 key
  770 → 685 ns (ranges 666–1133 vs 613–1269), plain 3 keys −1.2 %, `id=` +6.5 %, mixed −7.3 %, encoded
  +9.1 %, 11 rounds: all inside the spread. On these short strings the native searches cost about the
  same as the JIT-compiled loop. Also considered and not tried: memoizing `server.requestIP()` per
  request (~2.3 µs native call) — after the peer is gone the base returns `''` and a memo would not, so
  it is not behaviour-neutral; avoiding the `slice(0)` copy of the cached address — the caller must get
  its own `ArrayBuffer`, and that allocation (~500 ns) is the floor.

Note on the fuzz volumes above: an early version of the fuzzers used an LCG that overflowed double
precision and cycled after ~14 500 values; all figures reported here come from the corrected xorshift32
generator, with the distinct-input counts printed by the harness.

## Appendix: harness sources (the scratch copies under `.tools/` were removed)

Server (`srv.js <bun.js> <port> <scenario>`, `HOST` env picks the listen address):

```js
// e2e server: srv.js <bun.js> <port> <scenario>
const uWS = require(require('path').resolve(process.argv[2]));
const port = +process.argv[3], scenario = process.argv[4];
let n = 0, c0 = null, n0 = 0;
const app = uWS.App();
const routes = {
  mixed: (res, req) => { n++; const q = req.getQuery('q'), p = req.getQuery('page'), r = req.getQuery('ref'); res.end(`${q}${p}${r}`); },
  query: (res, req) => { n++; const q = req.getQuery('q'), p = req.getQuery('page'), l = req.getQuery('limit'); res.end(`${q}${p}${l}`); },
  header: (res, req) => { n++; const a = req.getHeader('user-agent'), b = req.getHeader('accept'), c = req.getHeader('x-request-id'); res.end(`${a.length + b.length + c.length}`); },
  foreach: (res, req) => { n++; let s = 0; req.forEach((k, v) => { s += k.length + v.length; }); res.end(`${s}`); },
  addr: (res, req) => { n++; const a = res.getRemoteAddressAsText(); res.end(`${a.byteLength}`); },
};
app.get('/api/items', routes[scenario]);
app.listen(process.env.HOST || '127.0.0.1', port, (t) => { if (!t) process.exit(1); console.log('listening'); });
// cpu is sampled from the second request burst on: /api/items requests before mark are warm-up
setTimeout(() => { c0 = process.cpuUsage(); n0 = n; }, +process.env.WARM_MS || 2000);
process.on('SIGTERM', () => { const c = process.cpuUsage(c0); console.log(`STAT ${n - n0} ${c.user} ${c.system}`); process.exit(0); });
```

Run loop (`e2e.sh <scenario> <rounds> <secs> <target>`, inside one `benchslot` call):

```sh
#!/bin/sh
# e2e.sh <scenario> <rounds> <secs> <target> [headers...]: ABAB base/head, prints per-run req/s (median of the seconds after warm-up) and user cpu ns/req
S=$1; R=$2; D=$3; T=$4; shift 4
cd "$(dirname "$0")/../.."
for r in $(seq 1 $R); do
  if [ $((r % 2)) = 1 ]; then order="base head"; else order="head base"; fi
  for side in $order; do
    if [ $side = base ]; then M=${BASE:-.tools/base/dist/bun.js}; else M=src/bun.js; fi
    PORT=$((20410 + r % 50))
    HOST=$HOST taskset -c $BENCH_SERVER_CPU bun .tools/qh/srv.js $M $PORT $S > .tools/qh/srv.out 2>&1 &
    SP=$!
    for i in $(seq 1 50); do grep -q listening .tools/qh/srv.out && break; sleep 0.1; done
    RPS=$(taskset -c $BENCH_CLIENT_CPU .tools/qh/pload ${CONNS:-32} $PORT ${DEPTH:-16} $D "$T" "$@" | tail -n +3 | sort -n | awk '{a[NR]=$1} END {print a[int((NR+1)/2)]}')
    kill -TERM $SP; wait $SP 2>/dev/null
    STAT=$(grep STAT .tools/qh/srv.out)
    echo "$side $RPS $STAT" | awk '{printf "%s rps %d  user_ns/req %.0f  total_ns/req %.0f\n", $1, $2, $5*1000/$4, ($5+$6)*1000/$4}'
  done
done
```

Load generator (`gcc -O2 pload.c -o pload`; `pload <conns> <port> <depth> <secs> <target>`, `SRC_SPREAD=1` binds connection i to 127.1.x.y):

```c
// pipelined HTTP/1.1 load: pload <conns> <port> <depth> <seconds> <request-target> [header lines...]
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
int main(int argc, char **argv) {
  int conns = atoi(argv[1]), port = atoi(argv[2]), depth = atoi(argv[3]); double secs = atof(argv[4]);
  char req[4096]; int rl = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nHost: 127.0.0.1\r\n", argv[5]);
  for (int i = 6; i < argc; i++) rl += snprintf(req + rl, sizeof req - rl, "%s\r\n", argv[i]);
  rl += snprintf(req + rl, sizeof req - rl, "\r\n");
  char *batch = malloc(rl * depth); for (int i = 0; i < depth; i++) memcpy(batch + i * rl, req, rl);
  int ep = epoll_create1(0); int *st = calloc(conns, sizeof(int)); long *pend = calloc(conns, sizeof(long));
  const char *pat = "HTTP/1.1 "; int pl = 9;
  for (int c = 0; c < conns; c++) {
    int fd = socket(AF_INET, SOCK_STREAM, 0); struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port) };
    inet_pton(AF_INET, "127.0.0.1", &a.sin_addr); int one = 1;
    if (getenv("SRC_SPREAD")) { struct sockaddr_in b = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(0x7f010000 | (c + 1)) }; if (bind(fd, (void *)&b, sizeof b)) { perror("bind"); return 1; } } setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    if (connect(fd, (void *)&a, sizeof a)) { perror("connect"); return 1; }
    fcntl(fd, F_SETFL, O_NONBLOCK);
    struct epoll_event e = { .events = EPOLLIN, .data.u32 = c }; epoll_ctl(ep, EPOLL_CTL_ADD, fd, &e);
    st[c] = fd; if (write(fd, batch, rl * depth) != rl * depth) { perror("write"); return 1; }
  }
  int *mstate = calloc(conns, sizeof(int)); long *got = calloc(conns, sizeof(long));
  long total = 0, last = 0; double t0 = now(), tick = t0 + 1; char buf[65536]; struct epoll_event ev[256];
  while (now() - t0 < secs) {
    int n = epoll_wait(ep, ev, 256, 100);
    for (int i = 0; i < n; i++) {
      int c = ev[i].data.u32, fd = st[c]; ssize_t r = read(fd, buf, sizeof buf);
      if (r <= 0) { if (r < 0 && errno == EAGAIN) continue; fprintf(stderr, "closed\n"); return 1; }
      int m = mstate[c]; long k = 0;
      for (ssize_t j = 0; j < r; j++) { if (buf[j] == pat[m]) { if (++m == pl) { k++; m = 0; } } else m = buf[j] == pat[0] ? 1 : 0; }
      mstate[c] = m; got[c] += k; total += k;
      while (got[c] >= depth) { got[c] -= depth; if (write(fd, batch, rl * depth) != rl * depth) { perror("write2"); return 1; } }
    }
    double t = now(); if (t >= tick) { printf("%ld\n", total - last); fflush(stdout); last = total; tick += 1; }
  }
  return 0;
}
```

Micro-benchmark loop of `getQuery` (`microq.js`; the address and header ones have the same shape):

```js
// A/B micro of getQuery: argv base.js head.js rounds
const load = require('./load.js');
const sides = [['base', load(process.argv[2]).HttpRequest], ['head', load(process.argv[3]).HttpRequest]];
const rounds = +process.argv[4] || 9;
const cases = {
  'plain 1 key': [['page=3&sort=name&limit=20&q=shoes&color=red'], ['q']],
  'plain 3 keys': [['page=3&sort=name&limit=20&q=shoes&color=red'], ['page', 'q', 'missing']],
  'short 1 key': [['id=12345'], ['id']],
  'mixed 2 keys': [['utm_source=newsletter&utm_medium=email&utm_campaign=spring+sale&ref=home&q=red+shoes&page=2'], ['q', 'page']],
  'encoded 2 keys': [['q=hello+world&lang=en-US&redirect=%2Fhome%3Fx%3D1'], ['q', 'redirect']],
};
const reqs = {};
for (const [name, [qs]] of Object.entries(cases)) reqs[name] = Array.from({ length: 64 }, (_, i) => ({ url: `http://127.0.0.1:20400/api/items?${qs[0]}&n=${i}`, headers: null, method: 'GET' }));
const run = (C, name, N) => {
  const list = reqs[name], keys = cases[name][1];
  let sink = 0;
  const t = Bun.nanoseconds();
  for (let i = 0; i < N; i++) {
    const req = new C(list[i & 63], null, null);
    for (let k = 0; k < keys.length; k++) { const v = req.getQuery(keys[k]); sink += v === undefined ? 1 : v.length; }
  }
  return [(Bun.nanoseconds() - t) / N, sink];
};
for (const name of Object.keys(cases)) {
  for (const [, C] of sides) run(C, name, 200000); // warm-up
  const res = { base: [], head: [] };
  let sinks = 0;
  for (let r = 0; r < rounds; r++) for (const [s, C] of (r & 1 ? sides.slice().reverse() : sides)) { const [ns, sk] = run(C, name, 300000); res[s].push(ns); sinks += sk; }
  const st = (a) => { a = a.slice().sort((x, y) => x - y); return { med: a[a.length >> 1], min: a[0], max: a[a.length - 1] }; };
  const b = st(res.base), h = st(res.head);
  console.log(`${name.padEnd(16)} base ${b.med.toFixed(0)} ns (${b.min.toFixed(0)}–${b.max.toFixed(0)})  head ${h.med.toFixed(0)} ns (${h.min.toFixed(0)}–${h.max.toFixed(0)})  ${(100 * (h.med / b.med - 1)).toFixed(1)}%  rounds ${rounds} [sink ${sinks}]`);
}
```

Query differential fuzz (`fuzzq.js <base bun.js> <head bun.js> <N>`):

```js
// differential: base getQuery vs new getQuery
const load = require('./load.js');
const A = load(process.argv[2]).HttpRequest, B = load(process.argv[3]).HttpRequest;
const N = +process.argv[4] || 1e6;
let seed = 12345; const rnd = (n) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const atoms = ['a','b','c','ab','key','=','=','&','&','&','%','%2','%20','%2B','%25','%3D','%26','%41','%zz','%E2%82%AC','%E2%82','%C3%A9','%C3','%ED%A0%80','%C0%AF','%F0%9F%98%80','%FF','%ef%bb%bf','+','+','?','é','€','\uD800','\uDC00','😀','#','~','.','1','%%','%4','%g1',' ','\0'];
const gen = (n) => { let s = ''; for (let i = rnd(n); i > 0; i--) s += atoms[rnd(atoms.length)]; return s; };
const edge = ['', '?', '&', '&&', '=', '==', 'a', 'a=', '=a', 'a=b=c', 'a&a=1', 'a=1&a=2', '?a=1', '??a=1', 'a+b=c+d', 'a%20b=1', 'a b=1', '%=1', 'a=%', 'a=%zz', '&a', 'a&', 'a==', '+=+', '%2B=%2B'];
const keyAtoms = ['a','b','ab','key','','a b','a+b','+',' ','%','%20','=','&','?','é','\uD800','�','€','😀','a=b','%41','A'];
let diffs = 0, n = 0;
const mk = (C, q) => new C({ url: 'http://h/p' + (q === null ? '' : '?' + q), headers: new Headers(), method: 'GET' }, null, null);
const seen = new Set();
const check = (q, key) => {
  seen.add(q);
  n++;
  let ra, rb, ea, eb;
  try { ra = mk(A, q).getQuery(key); } catch (e) { ea = String(e); }
  try { rb = mk(B, q).getQuery(key); } catch (e) { eb = String(e); }
  if (ra !== rb || ea !== eb) { if (diffs++ < 20) console.log('DIFF', JSON.stringify(q), JSON.stringify(key), JSON.stringify(ra), JSON.stringify(rb), ea, eb); }
};
const otherKeys = [undefined, null, 1, true, {}, new ArrayBuffer(1), Symbol('s')];
for (const q of [null, ...edge]) { for (const k of keyAtoms) check(q, k); for (const k of otherKeys) check(q, k); }
for (let i = 0; i < N; i++) {
  const q = rnd(4) === 0 ? edge[rnd(edge.length)] + gen(12) : gen(16);
  let key;
  const r = rnd(4);
  if (r === 0) key = keyAtoms[rnd(keyAtoms.length)];
  else if (r === 1) key = gen(3);
  else { // a name that occurs in q, decoded or raw
    const parts = q.split('&'); const p = parts[rnd(parts.length)].split('=')[0];
    key = rnd(2) ? p : (() => { try { return new URLSearchParams(p + '=').keys().next().value ?? p; } catch { return p; } })();
  }
  check(q, key);
}
// several keys on one request object, the getQuery() without key mixed in
let multi = 0;
for (let i = 0; i < N / 4; i++) {
  const q = rnd(4) === 0 ? edge[rnd(edge.length)] + gen(12) : gen(16);
  const ks = Array.from({ length: 2 + rnd(5) }, () => rnd(5) === 0 ? undefined : rnd(2) ? keyAtoms[rnd(keyAtoms.length)] : q.split('&')[rnd(3)]?.split('=')[0] ?? 'a');
  const a = mk(A, q), b = mk(B, q);
  for (const k of ks) { multi++; let ra, rb, ea, eb;
    try { ra = a.getQuery(k); } catch (e) { ea = String(e); }
    try { rb = b.getQuery(k); } catch (e) { eb = String(e); }
    if (ra !== rb || ea !== eb) { if (diffs++ < 20) console.log('DIFF multi', JSON.stringify(q), JSON.stringify(k), JSON.stringify(ra), JSON.stringify(rb)); } }
}
n += multi;
console.log(`distinct queries ${seen.size}`);
console.log(`checked ${n} (query, key) pairs, ${diffs} differences`);
```

## As combined

All three are in the combined `src/bun.js`, with the miss path of 2 as described there. One more change in this area
came from the addon-against-adapter check:

- **`getHeader()` with a key that is not lower case** now returns `''`, as the addon does. The addon compares the
  key as it is with the lower-case names it keeps; Bun's `Headers.get()` would match `X-One` anyway.
- **A key that is no header name** (`'x one'`) now also returns `''`; Bun's `Headers.get()` throws on it.
- The check is a `toLowerCase()` comparison and a `try`; micro, three `getHeader()` per request:
  206.7 (203.8–208.9) → 209.8 (206.0–212.3) ns, +1.5 %, about 1 ns per call.
- Cases are in `tests/engines.js`.

`getQuery()` and `forEach()` keep URLSearchParams and `Headers` semantics. The addon's own behaviour differs there:

- it matches names undecoded;
- it decodes values in place;
- `forEach` gives the headers in arrival order, with duplicates.

That is listed in `combined-bun.md` with a reproduction each.

End to end, combined file against the untouched base: 8 interleaved rounds, a fresh server per run, 32 keep-alive
connections, 1.5 s warm-up then 3 s. CPU = server utime+stime per request; median (min–max).

| scenario | req/s base | req/s combined | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| three `getQuery(key)` on `/api/items?page=3&sort=name&limit=20&q=shoes&color=red` | 56 372 (54 268–57 653) | 68 620 (67 865–69 847) | 17 769 (17 287–18 427) | 14 577 (14 317–14 719) | −17.4 % (−20.6 % … −17.2 %), lower in 8 of 8 |
| `getRemoteAddressAsText()`, server on `::` (v4-mapped) | 42 724 (39 493–44 843) | 61 522 (57 784–62 981) | 23 447 (22 300–24 806) | 16 208 (15 878–17 248) | −29.5 % (−34.4 % … −27.2 %), lower in 8 of 8 |

Both are clear (lower in 8 of 8 rounds). The micro numbers of the remote address in the combined file are in
`combined-bun.md`.
