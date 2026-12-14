# Node addon: request accessors (`src/HttpRequestWrapper.h`)

Scope: `getHeader`, `getUrl`, `getQuery`, `getParameter`, `getMethod`, `getCaseSensitiveMethod`,
`forEach`, `setYield` of `uWS.HttpRequest` in the Node addon. Nothing in `uWebSockets/` was touched.

## Machine and method

- x86-64, 36 logical CPUs at 2.8 GHz, shared with other jobs; Node 26.15 (V8 14.6), g++ 14.2,
  release flags of `build.c` (`-O3 -flto -march=x86-64-v3`).
- "base" is the addon built from the untouched sources, "new" the addon of this tree. A and B always
  run interleaved (A B A B …) inside one run, pinned with `taskset` to a reserved core.
- **Micro**: one HTTP request is sent to a server; inside its handler each accessor is called in a
  loop (500 000 to 2 000 000 calls per loop, 2 warm-up loops, then 5 timed loops: best of 5 in the
  tables of changes 1 and 2, one timed block of all 5 from change 3 on, because the CPU clock ticks
  in steps of up to 4 ms), results consumed by summing lengths.
  Time is thread CPU time (`process.threadCpuUsage()`), because wall time on this shared machine
  swung by 2x between runs of the same binary. A round is one fresh process per addon.
  Cores differ in speed from one run to the next: compare numbers within a table only.
  The request: `GET /api/users/123/posts?a=1&b=hello&c=3` on route `/api/users/:id/posts` with 9
  browser-like headers (Host, Connection, User-Agent 101 bytes, Accept, Accept-Encoding,
  Accept-Language, Cookie, Content-Type, X-Requested-With).

  ```js
  // per case, N = 600000
  'getUrl': (req) => { for (let i = 0; i < N; i++) sink += req.getUrl().length; },
  'getHeader(host)': (req) => { for (let i = 0; i < N; i++) sink += req.getHeader('host').length; },
  'forEach->object': (req) => { let o; const cb = (k, v) => { o[k] = v; };
      for (let i = 0; i < N / 10; i++) { o = {}; req.forEach(cb); sink += o.host.length; } },
  // timing
  f(req); f(req);
  for (let r = 0; r < 5; r++) { const t = process.threadCpuUsage(); f(req);
      const d = process.threadCpuUsage(t); best = Math.min(best, (d.user + d.system) * 1000 / N); }
  ```
- **End to end**: a server on the reserved server core, a Node client on the client core with 8
  connections, each pipelining batches of 32 of the request above. The server counts requests and
  its own CPU time (`process.cpuUsage()`, after 1.5 s warm-up); 5 s per run.
  - `mix` handler: `getMethod()`, `getUrl()`, `getQuery()`, `getHeader('host')`,
    `getHeader('content-type')`, then `res.end('ok')`.
  - `each` handler: `req.forEach((k, v) => { o[k] = v; })`, then `res.end(req.getUrl())`.
- **Differential check**: the same script runs against the base addon and the new addon with the
  same seed. It sends randomized raw requests one at a time (random methods incl. unknown ones,
  routes with 0–2 parameters and wildcards, query strings with percent-encoded valid and invalid
  UTF-8, malformed escapes, `+`, empty keys; 0–12 headers whose values hold raw Latin-1 bytes,
  UTF-8, tabs; requests the parser rejects) and logs for every request the result or exception of
  about 75 accessor calls: `getUrl`, both methods, `getQuery()` and `getQuery(key)` for 10 keys
  (ASCII, Latin-1, 3- and 4-byte UTF-8, empty, 200 chars), `getParameter` for 9 indices (negative,
  fractional, NaN, 2^32) and 7 names, `getHeader` for 17 names (non-ASCII, lone surrogate, NUL, 300
  chars, upper case), every accessor with wrong argument types (missing, `null`, number, object,
  boolean, `String` object, `Uint8Array`, `ArrayBuffer`, `DataView`), `forEach` (pairs, missing
  callback, throwing callback), `setYield`, and the accessors after the handler returned.
  The SHA-256 of the whole log must be equal for both addons.
- Tests (`runtests all`), before any edit and after every kept change:

  ```
  node: PASS   130 lines   last: All ESM tests passed
  bun: PASS   82 lines   last: All engine tests passed
  cpp: FAIL (exit 2)   8495 lines   last: make: Leaving directory '…/uWebSockets/tests'
  ```
  (`cpp` fails the same way on the untouched base.)

## 1. ASCII text takes V8's one-byte string path

**What**: new helper `HttpRequestWrapper::newUtf8String`, used by `getUrl`, `getQuery`,
`getParameter`, `getMethod`, `getCaseSensitiveMethod` and for both strings of every `forEach` pair
(the 7 places that called `String::NewFromUtf8` on request data). `getHeader` already used `NewFromOneByte`.

**How**: the helper ORs the bytes together 8 at a time; when no byte has its top bit set the text is
ASCII and goes to `String::NewFromOneByte`, otherwise to `String::NewFromUtf8` exactly as before.
ASCII decodes to the same characters as UTF-8 and as Latin-1, so the string is the same.

**Why it is faster**: `NewFromUtf8` runs V8's UTF-8 decoder over the input to find the character
count and the width (one or two bytes per character), allocates, then decodes into the string —
two passes with per-call set-up. `NewFromOneByte` allocates a sequential one-byte string and copies
the bytes. The OR loop over a URL costs about a nanosecond and replaces the decoder passes.
URLs, parameters and methods reaching these accessors are always ASCII (the parser rejects raw
high bytes in the request line); query values after percent-decoding and header values can be
non-ASCII and then take the old path, at the cost of the OR loop.

**Micro** (CPU ns per call; 7 rounds; median (min–max)):

| case | base | new | delta |
|---|---|---|---|
| getUrl | 59.9 (52.79–113.23) | 49.02 (46.02–92.4) | -18.2% |
| getQuery() | 59.8 (50.12–113.22) | 50.65 (46.51–89.94) | -15.3% |
| getQuery(b) | 146.58 (134.1–286.41) | 134.63 (126.12–263.62) | -8.2% |
| getParameter(0) | 70.01 (60.07–129.21) | 53.25 (49.96–105.77) | -23.9% |
| getParameter(id) | 129.7 (117.95–260.38) | 115.5 (109.1–236.31) | -10.9% |
| getMethod | 53.52 (51.23–102.52) | 49.53 (46.55–83.92) | -7.5% |
| getCaseSensitiveMethod | 53.24 (48.45–93.17) | 41.13 (39.84–78.86) | -22.7% |
| forEach, 9 headers, per forEach | 1729.57 (1599.03–3296.27) | 1515.83 (1368.2–2904.58) | -12.4% |
| forEach into an object | 2954.45 (2803.73–5112.85) | 2526.92 (2450.82–4686.3) | -14.5% |
| getHeader(host) (unchanged code) | 99.84 (91.68–206.74) | 99.75 (89.84–205.51) | -0.1% |
| setYield (unchanged code) | 20 (19.97–33.36) | 19.99 (17.38–33.33) | -0.1% |

The max of every row is one round in which the core was slowed for both addons alike (2x); the
unchanged rows show the noise floor.

**End to end** (8 rounds of 5 s; median (min–max)):

| handler | metric | base | new | delta |
|---|---|---|---|---|
| mix | req/s | 460766 (442486–479347) | 472301 (366025–485185) | +2.5% |
| mix | server CPU ns/req | 2152.7 (2047.4–2189) | 2064.7 (2011.2–2686.3) | -4.1% |
| each | req/s | 186120 (92652–202314) | 196913 (92229–217878) | +5.8% |
| each | server CPU ns/req | 5014.2 (4867.4–5284) | 4769 (4505.5–5098.2) | -4.9% |

The medians move the expected way but the ranges overlap: end to end this change alone is at the
edge of the run-to-run spread.

**Correctness**: differential check, 20 000 requests (seed 7), 27 973 log lines, SHA-256 equal for
base and new; 442 of the probed requests returned strings with U+FFFD (invalid UTF-8 through the
old path). `runtests all` equals the baseline.

## 2. The name argument is read in place instead of copied

**What**: new helper `HttpRequestWrapper::withKey`, used by `getHeader(name)`, `getQuery(key)` and
`getParameter(name)` in place of constructing a `NativeString`. `NativeString` itself is unchanged
(the response and WebSocket wrappers use it too).

**How**: for a string argument the helper opens a `v8::String::ValueView` (V8 13+, so Node 24 and
26; Node 22 keeps the old path behind `#if`; as combined, Node 22 copies a short name to the stack
instead, see "As combined"). The view gives a pointer to the characters where V8
stores them. When they are one-byte and all ASCII, those bytes are exactly the UTF-8 that
`NativeString` would have produced, and the lookup (`req->getHeader(name)` …) runs on them
directly. The view is closed before the result string is allocated, as it forbids GC while open.
Everything else — two-byte strings, Latin-1 with bytes above 127, `undefined`, typed arrays,
invalid types and their exception — goes through `NativeString` as before.

**Why it is faster**: `NativeString` costs a thread-local access (a `__tls_get_addr` call in a
shared object), `String::Length()`, `String::IsOneByte()` and `String::WriteUtf8V2()` — three calls
into V8, the last one transcoding into the pool — plus pool bookkeeping in constructor and
destructor. The view is one call in and one out and copies nothing.

**Micro** (CPU ns per call; 7 rounds; median (min–max); "new" contains change 1 as well, which did
not touch `getHeader`; for `getQuery(key)` and `getParameter(name)` change 1 alone gave -8% and -11%):

| case | base | new | delta |
|---|---|---|---|
| getHeader('host') | 96.13 (91.06–111.72) | 72.24 (66.47–73.11) | -24.9% |
| getHeader('user-agent') | 125.95 (121.39–139.8) | 90.32 (86.53–93.17) | -28.3% |
| getHeader('accept-encoding') | 123.27 (106.55–126.54) | 78.78 (75.87–79.88) | -36.1% |
| getHeader('x-missing') | 73.24 (66.61–73.26) | 46.59 (39.97–46.64) | -36.4% |
| getQuery('b') | 139.75 (133.02–149.45) | 105.1 (99.9–106.53) | -24.8% |
| getParameter('id') | 119.56 (118.15–125.91) | 86.03 (79.86–87.18) | -28.0% |

Cost of the fallback: a name that is not ASCII pays for the view and then for `NativeString`:
`getHeader('x-é')` 67.98 (64–76) → 91.99 (88–168), `getHeader('x-€')` 72 (68–107.98) → 92
(88–205.67), 7 rounds. Such names cannot match a header (the parser rejects non-ASCII header
names), so only lookups that miss anyway pay it.

**End to end**, `mix` handler, base against changes 1+2 (8 rounds of 5 s):

| metric | base | new | delta |
|---|---|---|---|
| req/s | 412596 (193458–431620) | 448363 (385376–468856) | +8.7% |
| server CPU ns/req | 2363.8 (2265.1–3030.5) | 2296 (2091.3–2349) | -2.9% |

Ranges overlap; see the cumulative end-to-end run at the end for the firmer number.

**Correctness**: differential check, 20 000 requests (seed 11), 27 917 log lines, SHA-256 equal.
`runtests all` equals the baseline.

## 3. `forEach` hands out header names as internalized strings

**What**: `req_forEach`: the name of each pair is created with `NewStringType::kInternalized`
(through the new `type` argument of `newUtf8String`); the value is created as before.

**How**: with `kInternalized` V8 hashes the bytes and looks them up in its string table. A name
seen before — `host`, `user-agent`, … on every request — comes back as the existing internalized
string, no allocation; a new one is added to the table (the table holds its strings weakly, they
go when nothing uses them). The JS value is the same text either way.

**Why it is faster**: what handlers do with the names is `headers[name] = value` (or a `Map`, or
`name === 'cookie'`). A property key must be an internalized string: given a fresh string, V8
hashes it, looks it up in the string table and turns the fresh string into a forwarding reference,
for every name of every request, and the keyed store runs with a key that its inline cache has
never seen. Given the internalized string, the store compares the key pointer with the cached ones
and writes. The table lookup that had to happen is done once, in C++, and the fresh string and the
second pass over it are gone.

**Micro** (CPU ns per `forEach` over 9 headers; 7 rounds; base here = changes 1+2, to isolate this
change):

| case | changes 1+2 | changes 1+2+3 | delta |
|---|---|---|---|
| `req.forEach((k, v) => { o[k] = v; })` | 2406.93 (2384.85–2659.65) | 1742.8 (1732.17–1848.12) | -27.6% |
| `req.forEach((k, v) => { sink += k.length + v.length; })` | 1383.58 (1359.56–1391.57) | 1495.6 (1471.58–1511.6) | **+8.1%** |
| getMethod (unchanged code) | 47.18 (46.38–47.98) | 47.18 (46.38–49.58) | 0.0% |

The second row is the price: a callback that never uses the name as a key or compares it pays
about 12 ns per header for the table lookup. Building an object of the headers is what `forEach`
is for, so the trade was taken.

**End to end**, `each` handler, changes 1+2 against 1+2+3 (8 rounds of 5 s):

| metric | changes 1+2 | changes 1+2+3 | delta |
|---|---|---|---|
| req/s | 218890 (213765–225404) | 260177 (247038–268722) | +18.9% |
| server CPU ns/req | 4522.9 (4388.2–4627.2) | 3818.4 (3672.6–3964.3) | -15.6% |

The ranges do not overlap.

**Correctness**: differential check, 30 000 requests (seed 43), 42 905 log lines, SHA-256 equal.
`runtests all` equals the baseline.

## 4. Method strings are made once per isolate

**What**: `HttpRequestWrapper::MethodStrings` and `methodString`, used by `req_getMethod` and
`req_getCaseSensitiveMethod`; set up in `HttpRequestWrapper::init`.

**How**: `init` creates the strings `get`, `post`, `put`, `delete`, `patch`, `options`, `head` and
their upper-case forms once, as `v8::Eternal` handles in a small heap struct, and passes the struct
as `v8::External` data to the two function templates (freed by an environment cleanup hook).
The accessors compare the method with the 14 names and return the existing string; the struct is
only fetched from `args.Data()` on a match. Any other method (`PROPFIND`, `Get`, …) is turned into a
string per call as before.

**Why it is faster**: nothing is allocated and V8 is not called at all: an `Eternal` is read
without even opening a handle, where `String::NewFromOneByte` costs the API entry, a new-space
allocation, the copy, and the garbage later. Per-isolate data on the function avoids a
thread-local, which in a shared object is a call into the dynamic linker and would need care when
an isolate goes away.

**Micro** (CPU ns per call, 2 000 000 calls per loop; 7 rounds; base here = changes 1–3):

| request method | case | changes 1–3 | changes 1–4 | delta |
|---|---|---|---|---|
| GET | getMethod | 47.19 (46.79–47.59) | 26.8 (26.8–35.6) | -43.2% |
| GET | getCaseSensitiveMethod | 41.2 (40.8–41.99) | 23.2 (22.8–32) | -43.7% |
| OPTIONS (12th of 14 names) | getMethod | 53.19 (51.99–61.99) | 34.4 (34–35.6) | -35.3% |
| OPTIONS | getCaseSensitiveMethod | 44 (43.59–46) | 24.4 (24.4–26.4) | -44.5% |
| TRACE (not in the table) | getMethod | 50.46 (50.15–51.61) | 53.03 (52.25–57.25) | +5.1% |
| TRACE | getCaseSensitiveMethod | 42.77 (42.51–43.85) | 46.3 (45.69–49.82) | +8.3% |
| PROPFIND (not in the table) | getMethod | 52.06 (51.25–54.23) | 52.98 (52.65–57.96) | +1.8% |
| GET | setYield (floor of a call, unchanged) | 20 (20–20.8) | 20 (20–20.8) | 0.0% |

A method outside the table pays 1–3.5 ns for the failed compares.

**End to end**, `mix` handler (one `getMethod` per request), changes 1–3 against 1–4, 10 rounds of
5 s: req/s 501848 (221962–517943) → 485207 (369714–503334), server CPU ns/req 1980.2
(1912.2–2104) → 2012.3 (1901–2257.6). **Within noise**: 20 ns out of 2000 cannot be seen here.

**Correctness**: differential check, 30 000 requests (seed 53; methods GET, POST, PUT, DELETE,
PATCH, OPTIONS, HEAD, `get`, `Get`, TRACE, PROPFIND, M-SEARCH and random ones), 42 837 log lines,
SHA-256 equal. A worker-thread check (12 workers that load the addon, serve 50 requests and are
terminated or exit, then the main thread serves) passes. `runtests all` equals the baseline.

## 5. Calls and a loop taken out of `forEach`, `getParameter(index)` and the ASCII check

**What and how**
- `req_forEach`: `isolate->GetCurrentContext()` (twice) and `->Global()` were called for every
  header; they are now read once before the loop. Neither changes while the loop runs: the current
  context of an API callback is restored after every call into JS.
- `req_getParameter`: an argument that `IsUint32()` is read with `Uint32::Value()`. Every other
  number (negative, fractional, NaN, above 2^32-1, -0) takes the old
  `IsNumber()` / `GetCurrentContext()` / `Uint32Value(context)` path, so the index is the same.
- `isAscii` (change 1): for 8 bytes and more, the bytes after the last full word are covered by one
  overlapping 8-byte load at `length - 8` instead of a byte loop of up to 7 rounds.

**Why it is faster**: each of these V8 functions is a call through the PLT into the node binary
that the compiler cannot hoist or merge, since it cannot see that they are pure: 27 calls per
`forEach` over 9 headers became 2, and `getParameter(0)` makes 2 calls instead of 3 and skips the
generic conversion with its `Maybe`. The byte loop was 7 dependent iterations for the 15-byte
query of the benchmark; the overlapping load is one.

**Micro** (CPU ns; base here = changes 1–4; first three rows 11 rounds, the others 9 rounds, where
"new" adds only the `isAscii` change to the first two):

| case | before | after | delta |
|---|---|---|---|
| getParameter(0) | 57.19 (54.79–65.99) | 50.39 (48.79–61.99) | -11.9% |
| forEach, 9 headers, lengths summed | 1511.73 (1483.72–1643.76) | 1426.26 (1371.79–1471.76) | -5.7% |
| forEach into an object | 1756.08 (1714.83–1883.33) | 1693.3 (1647.79–1831) | -3.6% (ranges overlap) |
| getQuery() (15 bytes), `isAscii` tail | 56.15 (53.63–58.7) | 49.32 (47.15–50.13) | -12.2% |
| getQuery('b'), `isAscii` tail | 104.94 (100.35–110.59) | 99.1 (94.5–101.32) | -5.6% (ranges touch) |
| getUrl (20 bytes), `isAscii` tail | 48.45 (46.51–52.2) | 46.59 (44.69–48.23) | -3.8% (ranges overlap) |
| setYield (unchanged code) | 20.47 (19.97–21.17) | 20.81 (19.98–22.78) | +1.7% |

**End to end**, `each` handler, changes 1–4 against 1–5 without the `isAscii` part, 10 rounds of
5 s: server CPU ns/req 3803.2 (3678.8–3939.8) → 3717.4 (3622–3824), req/s 259744 (250599–268445) →
266137 (251797–272940). **Within noise.**

**Correctness**: differential check on the final code, 2 × 100 000 requests (seeds 101 and 202;
`getParameter` with indices 0, 1, 2, 3, 7, -1, 1.5, 2^32, NaN, 2^32-1, 65536, 65537, -0, 2^31,
1e21, Infinity, 2.0, 1.9999), 142 881 and 142 705 log lines, SHA-256 equal for base and new.
Worker-thread check passes. `runtests all` equals the baseline.

## All five together: base against the final code

**Micro** (CPU ns per call, 500 000 calls per loop, 9 rounds; median (min–max)):

| case | base | new | delta |
|---|---|---|---|
| getHeader('host') | 92.73 (90.54–96.16) | 68.07 (66.66–70.9) | -26.6% |
| getHeader('user-agent') | 121.49 (119.62–126.65) | 85.61 (84.59–89.58) | -29.5% |
| getHeader('accept-encoding') | 116.58 (113.38–123.49) | 71.4 (69.7–74.87) | -38.8% |
| getHeader('x-missing') | 71.14 (70.33–75.13) | 44.36 (43.16–46.36) | -37.6% |
| getHeader('x-é'), fallback | 62.34 (60.84–65.66) | 82.61 (81.18–86.23) | **+32.5%** |
| getHeader('x-€'), fallback | 68.74 (67.3–71.95) | 84.74 (82.96–88.62) | **+23.3%** |
| getUrl | 54.32 (53.41–55.4) | 44.61 (44.12–46.25) | -17.9% |
| getQuery() | 53.65 (51.98–55.33) | 47.92 (46.44–49.98) | -10.7% |
| getQuery('b') | 135.9 (134.32–141.64) | 95.67 (91.86–121.49) | -29.6% |
| getParameter(0) | 61.58 (60.3–65.03) | 49.03 (47.21–50.75) | -20.4% |
| getParameter('id') | 120.67 (117.39–128.59) | 80.82 (78.22–84.72) | -33.0% |
| getMethod | 53.58 (51.31–55.64) | 28.78 (28.74–30.38) | -46.3% |
| getCaseSensitiveMethod | 48.84 (47.27–50.53) | 25.58 (23.88–26.24) | -47.6% |
| setYield (unchanged) | 20.78 (19.15–21.03) | 20.78 (19.18–22.39) | 0.0% |
| forEach, 9 headers, lengths summed | 1591.08 (1578.79–1665.93) | 1435.74 (1402.37–1512.25) | -9.8% |
| forEach into an object | 2652.34 (2631.38–2784.69) | 1677.18 (1644.02–1730.8) | -36.8% |

The two regressions are names that are not ASCII (see change 2): they cannot match a header.

**End to end** (12 rounds of 5 s each; median (min–max)):

| handler, client | metric | base | new | delta |
|---|---|---|---|---|
| `mix`, same request | req/s | 485754 (436382–498652) | 512569 (489675–534409) | +5.5% |
| `mix`, same request | server CPU ns/req | 2043.1 (1988.1–2266.5) | 1947.1 (1851.9–2021) | -4.7% |
| `each`, same request | req/s | 210775 (187731–213160) | 269849 (257845–275244) | +28.0% |
| `each`, same request | server CPU ns/req | 4718.4 (4644.4–5271.7) | 3679.6 (3583.5–3829.9) | -22.0% |
| `mixc`, every request different | req/s | 449308 (410478–458698) | 481401 (449632–497481) | +7.1% |
| `mixc`, every request different | server CPU ns/req | 2205.4 (2158.2–2404) | 2054.2 (1987.3–2187) | -6.9% |

`mixc` is `mix` reading `cookie` instead of `content-type` plus `getQuery('b')`; its client sends
2048 different URLs, queries and cookies in turn. `each` is clear of the spread; for `mix` and
`mixc` the ranges overlap by about 30 ns at their ends, the medians differ by 100–150 ns.

Portability: no intrinsics (the word-at-a-time check is `memcpy` and a mask). The source compiles
without errors or new warnings (`-Wall -Wextra`, syntax only) against the Node 22, 24 and 26
headers; only the Node 26 addon was run. Node 22 (V8 12) has no `String::ValueView` and keeps the
old argument path there. (As combined: built and run on Node 22, 24 and 26, with gcc and clang.)

## Tried and rejected

- **A content-keyed cache of the strings handed out** (thread-local table, first 128 direct-mapped
  slots, then 32 sets of 4 with the compare keys of a set in one cache line and a branch-free
  lookup; strong `Persistent` handles; a text admitted on its second miss in a row; up to 112
  bytes; used by every accessor). In the micro loop it looked good against changes 1+2:
  getHeader('host') 71.98 (69.3–106.64) → 61.33 (58.67–81.32), getHeader('user-agent') 91.98 →
  65.33, getUrl 47.98 → 40, getQuery() 54.65 → 44, forEach into an object 2574 → 1634.
  End to end it did not hold: with every request identical (`mix`) 2145.8 (2063.7–2226.3) → 2072.3
  (2008.8–2252.3) CPU ns/req, inside the spread; with every request different (`mixc`) it was
  slower in four runs out of four, 2213.9 → 2329.8 (+5.2%), 2242.1 → 2337.9 (+4.3%), 2235 →
  2416.7 (+8.1%), 2169.2 → 2375.2 (+9.5%), 10 rounds each. Cycle counters around the lookup inside
  the server showed 72–85 cycles for a hit and 169 for a miss plus creation: between two requests
  the table and the handles fall out of the L1 cache, which the micro loop never shows. The first
  version also thrashed on cookies that differ only in the middle (0.9 replacements per request,
  the key being length plus first and last 8 bytes).
  Restricted to methods and header names it gave `each` -17.8% against changes 1+2 (4465.6
  (4384.4–4843.1) → 3668.6 (3559.9–3989.4)), but nothing for methods (getMethod 47.99 → 46.4,
  getCaseSensitiveMethod 41.59 → 44) and +6.3% for a `forEach` that does not use the names as keys.
  Changes 3 and 4 get the same effects with one argument and an `Eternal` table. Cache against
  `kInternalized` names on `each`: 3674.6 (3623.2–3783.8) against 3900.1 (3839–4155.2) CPU ns/req,
  6% for about 120 lines, thread-local handles and an isolate teardown hook: not taken.
- **Internalized strings for methods**: getMethod 46.43 (45.56–47.96) → 53.55 (52.64–62.32),
  getCaseSensitiveMethod 43.72 → 47.15 against the cache variant; with `NewFromUtf8` and
  `kInternalized` on the base 97.19 (95.53–104.29) → 119.96 (111.4–121.67), +23%. The string table
  lookup costs more than making a 3-byte string. Change 4 does it without V8.
- **Internalized string for the whole query** (`getQuery()`): 122.9 (120.12–126.28) → 101.05
  (92–111.75), the same as the plain one-byte path in that run (getUrl 123.97 → 99.92), and it
  would fill the string table with values that never recur. Not used.
- **`setYield`: `IsTrue()` / `IsFalse()` before `BooleanValue()`**: 20 (20–24.8) → 22 (21.6–25.02),
  +10%, 7 rounds. Reverted.
- **V8 fast API calls (`v8::CFunction`)**: not applicable, not built. A fast call can return only
  `void`, `bool`, integers, floats or a pointer and may not allocate on the V8 heap; every
  accessor here returns a string, except `setYield`, which returns `this`. `setYield` at 20 ns is
  already the floor of a call from optimized JS into C++.
- **One entry into JS for all headers of `forEach`** (a JS helper that loops over an array of
  pairs): not built. It would put a helper frame into the stack trace of every error thrown in
  the callback, and the present behaviour on a throwing callback (the remaining headers are still
  delivered, the exception of an earlier call is dropped when a later call succeeds) would have to
  be rebuilt in JS exactly.
- **Unwrapping and argument checks**: nothing found to remove. `getInternalPointer` compiles to
  V8's inline fast path (instance type check and a load); the accessors open no `HandleScope` of
  their own; the deleted-request check is one compare.
- **Wall-clock timing**: dropped as a method after the same binary measured 2x apart between runs
  on a reserved core; all micro numbers are thread CPU time.

## As combined

All five changes are in the combined code (`combined-addon.md`), with one addition for Node 22:

- **`withKey` on V8 12.** Node 22 has no `String::ValueView`. There a one-byte name of up to 128
  characters is copied to a stack buffer (`WriteOneByte`) and, when it is ASCII, looked up from there;
  any other name goes to `NativeString` as before. The idea is from the earlier combined run. Node 22,
  9 rounds, ns, base / `NativeString` path / stack copy: `getHeader('host')` 99.0 / 94.4 / 75.2,
  `getHeader('x-missing')` 68.5 / 63.6 / 49.4, `getQuery('b')` 134.6 / 123.4 / 104.5. A name that is not
  ASCII pays the copy and then `NativeString`: `getHeader('x-é')` 67.2 / 63.4 / 84.4; such a name
  cannot match a header.
- On V8 13 and 14 the view stays: the stack copy measured slower there (`getHeader('host')` Node 26 68.2
  with the view against 72.2, Node 24 68.0 against 72.0).
- Method strings: the `Eternal` table with its short loop stays. The earlier run's `switch` with
  internalized strings measured slower in every row (Node 26, 9 rounds, `getMethod`): GET 27.4 against
  35.3, OPTIONS 32.3 against 36.9, PROPFIND 47.6 against 50.7 ns.

Base against the combined code: thread CPU ns per call, 9 rounds interleaved, median "base → combined (Δ)"
(min–max of every cell in `combined-addon.md`). End to end: server CPU time and user-space instructions
per request, 7 rounds interleaved, 16 connections × 16 pipelined requests. Node 26.15 / 24.23 / 22.23;
gcc 14.2 and clang 18.1, `-O3 -flto -march=x86-64-v3`.

| | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
|---|---|---|---|---|
| `getUrl` | 56.74 → 43.18 (−24 %) | 53.13 → 40.27 (−24 %) | 56.38 → 44.61 (−21 %) | 55.16 → 47.38 (−14 %) |
| `getQuery()` | 55.48 → 43.32 (−22 %) | 52.85 → 41.89 (−21 %) | 59.58 → 45.87 (−23 %) | 58.33 → 47.18 (−19 %) |
| `getQuery('b')` | 139.3 → 98.70 (−29 %) | 119.9 → 84.71 (−29 %) | 136.4 → 91.87 (−33 %) | 134.6 → 103.8 (−23 %) |
| `getParameter(0)` | 63.96 → 45.86 (−28 %) | 58.16 → 42.03 (−28 %) | 60.81 → 49.89 (−18 %) | 59.53 → 53.62 (−9.9 %) |
| `getParameter('id')` | 121.8 → 82.58 (−32 %) | 105.5 → 73.24 (−31 %) | 116.3 → 79.03 (−32 %) | 120.0 → 89.60 (−25 %) |
| `getMethod` | 53.82 → 27.23 (−49 %) | 48.89 → 28.20 (−42 %) | 56.90 → 28.90 (−49 %) | 57.01 → 25.98 (−54 %) |
| `getCaseSensitiveMethod` | 52.30 → 25.55 (−51 %) | 47.67 → 24.21 (−49 %) | 52.98 → 26.74 (−50 %) | 49.91 → 24.10 (−52 %) |
| `getHeader('host')` | 93.56 → 69.06 (−26 %) | 85.61 → 67.09 (−22 %) | 95.17 → 67.83 (−29 %) | 102.8 → 75.80 (−26 %) |
| `getHeader('user-agent')` | 129.8 → 86.66 (−33 %) | 117.4 → 87.35 (−26 %) | 116.1 → 84.18 (−28 %) | 121.7 → 96.75 (−21 %) |
| `getHeader('accept-encoding')` | 120.4 → 71.36 (−41 %) | 109.5 → 70.58 (−36 %) | 104.4 → 71.44 (−32 %) | 111.1 → 79.52 (−28 %) |
| `getHeader('x-missing')` | 73.23 → 44.08 (−40 %) | 68.97 → 39.31 (−43 %) | 67.24 → 42.99 (−36 %) | 67.57 → 49.14 (−27 %) |
| `getHeader('x-é') (fallback)` | 63.13 → 71.25 (+13 %) | 58.68 → 67.46 (+15 %) | 64.91 → 70.32 (+8.3 %) | 67.86 → 87.71 (+29 %) |
| forEach, lengths summed | 1590.8 → 1442.2 (−9.3 %) | 1585.4 → 1423.0 (−10 %) | 1853.1 → 1567.5 (−15 %) | 1816.9 → 1623.5 (−11 %) |
| `forEach into an object` | 2639.2 → 1685.4 (−36 %) | 2628.1 → 1676.7 (−36 %) | 2951.9 → 1805.5 (−39 %) | 3051.4 → 1810.6 (−41 %) |
| `setYield (floor)` | 18.26 → 15.61 (−15 %) | 16.54 → 16.56 (+0.1 %) | 17.30 → 17.39 (+0.5 %) | 17.98 → 16.63 (−7.5 %) |

End to end, `headers`: `req.forEach` copies the 12 headers of a browser-like request into an object;
`mixed`: `getMethod`, `getUrl`, `getQuery('b')`, `getParameter(0)` and three `getHeader` per request:

| | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
|---|---|---|---|---|
| headers-pipelined, req/s | 190.6k → 261.1k (+37 %) | 199.0k → 273.1k (+37 %) | 168.7k → 236.2k (+40 %) | 165.3k → 235.8k (+43 %) |
| headers-pipelined, server CPU ns/req | 5214 → 3829 (−27 %) | 5025 → 3686 (−27 %) | 5892 → 4205 (−29 %) | 6050 → 4261 (−30 %) |
| headers-pipelined, instructions/req | 28627 → 21213 (−26 %) | 28170 → 20927 (−26 %) | 30017 → 22412 (−25 %) | 29957 → 22353 (−25 %) |
| mixed-pipelined, req/s | 309.1k → 356.5k (+15 %) | 349.4k → 384.2k (+10 %) | 294.0k → 329.8k (+12 %) | 294.3k → 327.2k (+11 %) |
| mixed-pipelined, server CPU ns/req | 3207 → 2786 (−13 %) | 2855 → 2585 (−9.5 %) | 3401 → 3032 (−11 %) | 3398 → 3077 (−9.4 %) |
| mixed-pipelined, instructions/req | 14404 → 12200 (−15 %) | 13728 → 11646 (−15 %) | 14495 → 12686 (−13 %) | 14493 → 12998 (−10 %) |

The `x-é` row is the only one that is slower: names that are not ASCII, which cannot match a header.

