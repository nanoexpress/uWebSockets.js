# HTTP/1.1 request parser (`uWebSockets/src/HttpParser.h`, `BloomFilter.h`)

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 18C/36T, 2.3 GHz nominal), Linux 6.12, g++ 14.2, Node 26.15. Shared box with a
  load average of 55–60 during every run: wall-clock times drift by 2× within seconds, so every comparison is
  interleaved A,B,A,B in short slices on one reserved core, and next to nanoseconds the tables give **user-mode CPU
  cycles** and instructions per request from `perf_event_open` (cycles are immune to frequency drift; they still
  move with the sibling hyper-thread, hence the min–max columns).
- **Micro-benchmark** (`bench.cpp`, built with `g++ -O3 -march=x86-64-v3 -std=c++20`): the base parser
  (pristine copy of the sources) and the current parser are compiled into one binary, each into its own namespace
  (`-DuWS=uWS_base` / `-DuWS=uWS_new`). One iteration = `memcpy` of the pristine request into a buffer with 64
  bytes of padding (the parser lower-cases header names in place, so the bytes must be fresh), then
  `HttpParser::consumePostPadded` with handlers that do what `HttpContext` does and consume the result:

  ```cpp
  uint64_t sink = 0; int user;
  auto r = parser->consumePostPadded(data, len, &user, nullptr, [&](void *u, uWS::HttpRequest *req) -> void * {
      sink += req->getHeader("connection").length();               // HttpContext does this for every request
      sink += req->getUrl().length() + req->getCaseSensitiveMethod().length();
      if (lookups) for (auto n : {"content-type", "authorization", "user-agent", "x-request-id", "accept-encoding"})
          sink += req->getHeader(n).length();                      // a typical application
      return u;
  }, [&](void *u, std::string_view d, uint64_t rem) -> void * { sink += d.length() + rem; return u; });
  return sink + r.first + (r.second == &user);                     // sinks of A and B are compared at the end
  ```

  Rounds: A slice, B slice, repeated; each slice a few milliseconds (calibrated iteration count), after a warm-up of
  both sides. Reported: median [min–max] over the rounds, and "paired" = median of the per-round B/A ratios.
  Run pinned to one reserved core: `taskset -c <cpu> ./bench <rounds> <seconds per slice>`.
- Inputs: `browser` = Chrome-like GET, 17 headers, 1003 bytes (sec-ch-ua, user-agent, accept, cookie, …);
  `api` = `GET /api/users/123` with Host, User-Agent, Accept (91 bytes); `tiny` = `GET /` + Host (41 bytes, what
  `http_load_test` sends); `post` = JSON POST, 8 headers, `Content-Length: 61`; `chunked` = POST with two chunks and
  the terminating chunk; `pipelined 16×` = 16 requests in one read; `split@N` = the request delivered in two reads
  cut at byte N (fallback-buffer path).
- **End to end** (`abgen.c`, `server.js`): two Node servers (`uWS.App().any('/*', (res) => res.end('Hello world!'))`),
  one with the base addon and one with the current addon, both pinned to the reserved server core; one epoll load
  generator on the reserved client core keeps 32 connections to each and alternates the load A,B,A,B in 0.4 s
  windows (drained in between). Per window: requests/s and server CPU per request (utime+stime of the server process
  from `/proc/<pid>/stat`). Base-versus-base runs of this setup differ by up to ±5 % in the median — that is the
  resolution of the end-to-end numbers.
- **Differential fuzz** (`fuzz.cpp`): generates byte streams of 1–8 requests (60 % well-formed: random methods,
  targets, 0–96 headers from a pool of 50 names in mixed case, optional whitespace, Host anywhere, Content-Length
  bodies, chunked bodies with extensions and trailers; 40 % hostile: missing/duplicate/invalid Host, bloom-colliding
  names, both Content-Length and Transfer-Encoding, bad numbers, bare CR / LF, wrong versions, > 100 headers,
  > 4096 bytes of headers, 1–3 random byte mutations, pure garbage), feeds the same stream to both parsers in the
  same random read sizes (whole, a few cuts, ≤ 64-byte pieces, 1–3-byte pieces), each read in an exactly sized
  `malloc(len + 32)` block whose padding holds different garbage on each side. After every call it compares the
  complete trace (method, target, url, query, every header key/value in order, `getHeader` of 16 fixed names and of
  every present name plus two mutations of it, every body chunk and its "remaining" value, the returned pair) and
  the parser-modified input bytes. Handlers randomly return another user pointer (upgrade/close path).

## 1. No zeroing of the 100-entry header table per read (kept)

**What changed** — `HttpParser.h`, `struct HttpRequest`: the `headers[UWS_HTTP_MAX_HEADERS_COUNT]` array moved into
an anonymous union and `HttpRequest` got an empty user-provided constructor.

**How it works** — `consumePostPadded` builds a fresh `HttpRequest req;` on the stack for every socket read. The
table holds 100 × 2 `std::string_view`, and `std::string_view`'s default constructor zeroes itself, so every read
began with a 3200-byte `rep stos` (visible in the disassembly of the base, gone now). Nothing reads that zeroed
state: `getHeaders` writes `headers[0]`, every header it accepts and the terminating empty key before it reports
success, and every reader (`getHeader`, `areIdentical`, the iterator, the bloom-filter loop) stops at that
terminator and only runs after a successful parse. A union member is not default-constructed, so the table is simply
left uninitialized; the other members (`bf`, `currentParameters`, `currentParameterOffsets`) are initialized as before.

**Why it is faster** — 3200 bytes of stores (50 cache lines of stack) per read disappear. On Haswell `rep stos`
of that size costs roughly 100–150 cycles including its start-up; it was the largest single item in the profile of
a small request (28 % of samples for `tiny`). The saving is per *read*, so pipelined requests gain little.

**Micro** (101 rounds, 4 ms slices, cycles per request, user mode):

| input | base median [min–max] | new median [min–max] | delta (median) | paired |
| --- | --- | --- | --- | --- |
| tiny, 1 header | 407 [391–819] | 273 [266–625] | −32.9 % | −32.3 % |
| api, 3 headers | 645 [535–1143] | 534 [408–948] | −17.3 % | −20.7 % |
| post JSON, Content-Length | 1202 [1114–1968] | 1053 [980–2003] | −12.4 % | −12.1 % |
| chunked post | 1008 [988–1918] | 881 [866–1262] | −12.6 % | −12.7 % |
| browser, 17 headers | 1839 [1687–3310] | 1721 [1565–3069] | −6.5 % | −6.9 % |
| api split@40 (two reads) | 812 [798–1585] | 591 [570–1191] | −27.2 % | −27.3 % |
| browser split@300 | 2382 [2358–3862] | 2266 [2149–2981] | −4.9 % | −5.3 % |
| pipelined 16× api | 337 [333–541] | 328 [322–542] | −2.7 % | −2.7 % |
| pipelined 16× tiny | 198 [195–445] | 189 [185–417] | −4.8 % | −4.9 % |

Wall clock in the same run (ns per request, median): tiny 283.6 → 236.6 (−16.6 %, paired −21.5 %), api 488.7 →
390.5 (−20.1 %), post 817.1 → 766.1 (−6.2 %), browser 1749 → 1635 (−6.5 %); the min–max of the nanosecond columns
spans 2–5× because of the machine, which is why the cycle counts are the primary evidence. Instructions per request
barely move (841 → 836 for tiny): `rep stos` is one instruction.

**End to end** (Node, 32 connections, 30 windows of 0.4 s per side, two runs each): tiny request, no pipelining:
29580 → 31075 req/s (paired +4.5 %) and 26467 → 25084 req/s (paired −3.4 %); browser request, pipeline 16: 141038 →
149851 req/s (paired +4.4 %) and 242091 → 247845 (paired −0.2 %). **Within noise**: the saving is ≈ 50 ns of a
≈ 10 µs request (kernel TCP dominates), below the ±5 % resolution of the setup.

**Correctness** — `runtests all` identical to the baseline (node PASS 130 lines, bun PASS 82 lines, cpp FAIL exit 2,
8495 lines, same last line). Differential fuzz base vs new: 6 seeds × 150 000 streams (61 M parser calls, 2.8 GB,
1.2 M delivered requests) identical; under ASan + UBSan 2 seeds × 30 000 streams (4 M calls) identical, no reports.

## 2. SSE2 scanning of field names, field values and the request target (kept)

**What changed** — `HttpParser.h`: `consumeFieldName`, `tryConsumeFieldValue`, the target scan in
`consumeRequestLine` and the header loop of `getHeaders` got a 16-bytes-at-a-time path under
`#ifdef UWS_HTTP_USE_SSE2` (defined when the compiler defines `__SSE2__`, i.e. every x86-64 build with GCC/Clang;
`-DUWS_NO_SIMD` switches it off, the one switch for all vector code of the combined tree). arm64, MSVC and
everything else compile the portable code: byte loops and 8-byte SWAR, which in the combined tree find the stop byte
with a count of trailing zeros and check the Host value with a table (see "As combined"). No NEON variant was
written.

**How it works**

- *Field value* (`tryConsumeFieldValue`): `pminub(chunk, 31) == chunk` marks bytes ≤ 31, `pmovmskb` + `tzcnt`
  give the position of the first one directly. Before: 8 bytes per step (`hasLess`), then a byte loop over the
  word that contained the hit.
- *Request target*: same idea for "outside 33…126" (`chunk - 33`, unsigned compare with 93).
- *Field name* (`consumeFieldName`): one chunk yields three masks — letters (`(chunk | 32) - 'a' ≤ 25`), letters or
  `-`, and upper-case letters (a letter whose bit 5 is clear). The first byte that is neither letter nor hyphen ends
  the fast scan; if it is the colon the name is done, anything else (digits, `_`, `.`, … or an invalid byte) goes
  to the unchanged generic byte loop, which decides exactly as before. Lower-casing is done from the
  upper-case mask (in this step byte by byte; step 5 replaced that by one masked store).
- *Value end searched from the start of the line* (`getHeaders`): no byte of a valid field name and no colon is a
  control character, so "first byte ≤ 31 at or after the line start" is the same address as "first byte ≤ 31 at or
  after the value start". The search therefore starts at the line start, before the name is scanned, and its
  result is used only after the name passed its checks (errors and "need more data" are decided in the old order,
  on the same bytes). After a TAB the search continues behind it as before.

  No load (and no store, see step 5) reaches further than 7 bytes behind the `\r` fence the parser plants at
  `data[length]`: the 16-byte loops run while at least 8 bytes are left in front of the fence and leave the rest to
  the 8-byte code, which always read up to 7 bytes behind it. (As first written, a load could start anywhere up to
  the fence, i.e. reach 15 — with step 5 31 — bytes into the 32 bytes of `MINIMUM_HTTP_POST_PADDING`. The
  `HttpParser.cpp` unit test supplies only 8 bytes of padding; it never ran before, because the C++ suite stopped
  at the router test, and under ASan it caught that over-read in the combined tree.)

**Why it is faster**

- Fewer instructions: 5356 → 4267 per browser request (−20 %).
- Fewer branch mispredictions: the byte loops exit after a data-dependent number of rounds (name length, runs of
  upper/lower case, value length modulo 8). A benchmark that repeats one request hides this completely — Haswell's
  predictor learns the whole request by heart (0.04 misses per request). With 512 different requests visited in turn
  the base takes 29 misses per browser-like request and 22 per API request (≈ 15–20 cycles each); now 21 and 17.
- Shorter dependency chain: a vector scan turns "where does it stop" into data (`tzcnt` → pointer) instead of
  predicted branches, about 15 cycles from load to pointer, and the next scan cannot start earlier. Scanning the
  name and then the value puts two of those in series per header (measured: no cycle gain at all despite −23 %
  instructions). Searching the value end from the line start makes the two scans independent, so the CPU overlaps
  them and the chain per header is one scan long. That change alone took the fixed browser request from +1 % to −12 %.

**Micro**, this step alone: A = sources after step 1, B = current (101 rounds, 4 ms slices, cycles per request):

| input | before median [min–max] | after median [min–max] | delta | paired | instructions | branch misses |
| --- | --- | --- | --- | --- | --- | --- |
| mix browser ×512 | 1897 [1879–2141] | 1597 [1580–1775] | −15.8 % | −15.8 % | 3825 → 3149 | 28.9 → 21.4 |
| mix api ×512 | 1133 [1111–1227] | 969 [957–1046] | −14.4 % | −13.9 % | 1919 → 1674 | 22.3 → 16.8 |
| mix browser, split in two reads | 2537 [2506–3473] | 2066 [2030–3370] | −18.6 % | −18.7 % | 4891 → 3955 | 40.7 → 26.9 |
| browser, 17 headers (same request) | 1580 [1569–2539] | 1389 [1380–1904] | −12.1 % | −12.1 % | 5356 → 4267 | 0.04 → 0.01 |
| browser split@300 | 2098 [2075–3049] | 1807 [1795–2356] | −13.9 % | −13.7 % | 6997 → 5443 | 0.05 → 0.02 |
| post JSON | 980 [968–1836] | 912 [900–1839] | −6.9 % | −7.0 % | 3224 → 2808 | 0.02 → 0.01 |
| api, 3 headers | 392 [386–820] | 383 [379–612] | −2.4 % | −2.5 % | 1342 → 1213 | 0 |
| api split@40 | 572 [562–697] | 561 [553–865] | −2.0 % | −1.8 % | 1815 → 1622 | 0 |
| pipelined 16× api | 332 [328–623] | 334 [330–667] | +0.5 % | +0.9 % | 1175 → 1046 | 0.13 |
| chunked post | 842 [829–2059] | 860 [843–1920] | **+2.1 %** | +1.9 % | 2675 → 2476 | 0.01 |
| tiny, 1 header | 277 [272–439] | 288 [283–566] | **+4.0 %** | +4.0 % | 840 → 821 | 0 |
| pipelined 16× tiny | 195 [191–363] | 204 [201–284] | **+4.6 %** | +4.5 % | 676 → 657 | 0.13 |

The last three rows are a real, small loss (8–11 cycles per request): a request with one short header that is
repeated verbatim is predicted perfectly by the old byte loops, and there the ≈ 15-cycle latency of a vector scan is
not paid back. Against the untouched base these inputs are still ahead because of step 1 (and step 3 below).
`mix` = 512 generated requests (browser-like: 9–18 headers, varying target, cookie, user-agent, optional headers;
API: 2–8 headers, half of them with lower-case names), one after the other.

**End to end** (Node, base addon vs current addon = steps 1+2; 30 windows of 0.4 s per side, two runs):

| scenario | metric | base median [min–max] | new median [min–max] | delta | paired |
| --- | --- | --- | --- | --- | --- |
| 64 different browser requests per write, 16 conns | batches/s (×64 = req/s) | 3681 [3245–4316] | 3958 [3346–4369] | +7.5 % | +9.2 % |
| | user CPU per batch, µs | 103.3 [81.0–119.6] | 93.1 [85.4–109.4] | −9.8 % | −11.2 % |
| same, second run | batches/s | 9082 [6499–9310] | 9713 [7850–9954] | +7.0 % | +6.4 % |
| | user CPU per batch, µs | 96.3 [88.9–107.3] | 89.0 [81.3–104.7] | −7.5 % | −7.9 % |
| browser request, no pipelining, 32 conns | req/s | 94882 [55719–103514] | 104523 [57555–107707] | +10.2 % | +4.6 % |
| same, second run | req/s | 105788 [47250–108723] | 105376 [67565–108726] | −0.4 % | +0.7 % |

Pipelined: +6…9 % requests/s and −8…11 % user CPU in both runs, just outside the ±5 % resolution. Without
pipelining the effect is **within noise** (the kernel dominates).

**Correctness** — `runtests all` identical to the baseline. Differential fuzz of the final state against the base:
SSE2 build 11 seeds, 1.45 M streams (98 M parser calls, 4.5 GB, 1.9 M delivered requests), identical; ASan + UBSan
5 seeds × 30 000 streams (10 M calls), identical and no reports (every read sits in an exact `malloc(len + 32)`, so
a load past the padding would be caught); `-DUWS_NO_SIMD` build 60 000 streams identical.

## 3. One pass over the header table for the parser's own lookups, cheaper Host check and name compare (kept)

**What changed** — `HttpParser.h`:

- `fenceAndConsumePostPadded`: the loop that adds every header name to the bloom filter now also picks up the
  values of `host`, `content-length` and `transfer-encoding` (a `switch` on the name length 4 / 14 / 17, then a
  `memcmp` with a constant length). The five `getHeader` calls that followed (`host` three times,
  `transfer-encoding`, `content-length`) are gone, and the filter is asked `mightHave` only for a `host` header
  instead of for every header.
- `isInvalidHost(host, end)`: SSE2 version (16 bytes per step: `≤ 32`, `,`, `@`, `/`, `?`, `#` compared in parallel,
  the last chunk masked to the length), taken while at least 8 bytes are left before the fence `end`; the rest, and
  non-SSE2 builds, go through a branch-free loop over a 256-byte table of the invalid bytes.
- `HttpRequest::getHeader` and `areIdentical`: `strncmp` → `memcmp`.

**How it works / why it is equivalent**

- `getHeader(name)` returns the value of the *first* header with that name; the loop keeps the first
  `content-length` and the first `transfer-encoding` it sees, which is the same value, and "present" is still
  `data() != nullptr` (a parsed value always points into the buffer).
- Duplicate Host: the old condition was `bf.mightHave(key) && key == "host" && getHeader("host").data()`, evaluated
  before the key is added. The third term is always true when the first two are (the lookup finds at least the
  header at hand), so the condition is `key == "host" && bf.mightHave("host")` — including its quirk that a false
  positive of the filter caused by *other* names before the Host header also rejects the request. The new code
  evaluates exactly that, on the same filter state (the filter itself and its hash are untouched). At most one
  `host` header survives the loop, so its value is what `getHeader("host")` returned afterwards.
- All rejections in this block return the same `{HTTP_ERROR_400_BAD_REQUEST, FULLPTR}` without side effects, so
  their relative order does not matter.
- `strncmp` versus `memcmp`: they differ only if the stored name contains a NUL within the compared length; stored
  names consist of token characters only (the parser rejects everything else), so both say "equal" for exactly the
  same inputs — also when the *requested* name contains a NUL (covered by the fuzz trace).
- The Host value lies inside the post-padded receive buffer, so the last 16-byte load may read past the value
  (at most 7 bytes behind the fence, as in step 2).

**Why it is faster**

- Per request it removes five filter probes plus up to three linear scans, and per header one `mightHave` (four
  bit tests behind short-circuit branches): 207 instructions of 821 for the one-header request.
- `strncmp` is a library call that has to look for a terminator; `memcmp` with equal lengths is a plain compare
  (and inlined for the constant-length cases).
- The Host byte loop ran 6 compares per byte and left through a branch that depends on the host length: with
  mixed traffic that is a guaranteed misprediction per request. Misses per request, mix api: 17.2 → 9.2.

**Micro**, this step alone: A = sources after step 2, B = current (101 rounds, 4 ms slices, cycles per request):

| input | before median [min–max] | after median [min–max] | delta | paired | instructions | branch misses |
| --- | --- | --- | --- | --- | --- | --- |
| tiny, 1 header | 291 [286–436] | 227 [224–393] | −22.1 % | −21.8 % | 821 → 614 | 0 |
| pipelined 16× tiny | 203 [201–251] | 142 [141–221] | −30.1 % | −30.1 % | 657 → 446 | 0.13 → 0.06 |
| api, 3 headers | 389 [379–792] | 321 [313–654] | −17.4 % | −17.5 % | 1213 → 962 | 0 |
| pipelined 16× api | 332 [327–477] | 255 [253–411] | −23.1 % | −22.9 % | 1046 → 790 | 0.13 → 0.07 |
| post JSON, Content-Length | 909 [899–1838] | 708 [702–1460] | −22.0 % | −21.9 % | 2808 → 2216 | 0.01 |
| chunked post | 867 [862–1473] | 727 [725–1292] | −16.1 % | −16.1 % | 2476 → 2119 | 0.01 |
| browser, 17 headers | 1374 [1361–2290] | 1161 [1151–2147] | −15.5 % | −15.4 % | 4267 → 3668 | 0.03 → 0.02 |
| mix browser ×512 | 1648 [1625–2656] | 1240 [1220–2084] | −24.8 % | −24.8 % | 3149 → 2612 | 22.7 → 14.0 |
| mix api ×512 | 978 [962–1364] | 682 [669–952] | −30.2 % | −30.1 % | 1674 → 1300 | 17.2 → 9.2 |
| mix browser, split in two reads | 2116 [2081–3432] | 1668 [1640–2853] | −21.2 % | −21.1 % | 3956 → 3416 | 28.9 → 19.8 |
| browser split@300 | 1797 [1787–2419] | 1551 [1540–2624] | −13.7 % | −13.7 % | 5434 → 4833 | 0.04 |
| api split@40 | 545 [541–599] | 454 [450–783] | −16.8 % | −16.6 % | 1622 → 1370 | 0.01 |

Contribution of the three parts, measured one after the other on the same inputs (41 rounds each, cycles, against
step 2): pickup loop alone −6…−12 %; plus SSE2 Host check −13…−27 % (mix api −27.5 %, pipelined tiny −27 %);
plus `memcmp` −15…−30 % (post JSON −13 % → −22 %).

**End to end** (Node, base addon vs current addon = steps 1–3; 30 windows of 0.4 s per side, two runs each):

| scenario | metric | base median [min–max] | new median [min–max] | delta | paired |
| --- | --- | --- | --- | --- | --- |
| 64 different browser requests per write | batches/s | 3113 [2277–4385] | 4413 [2736–4971] | +41.8 % | +34.0 % |
| | user+sys CPU per batch, µs | 146.0 [125.6–204.7] | 106.1 [91.9–164.2] | −27.3 % | −26.5 % |
| same, second run | batches/s | 3650 [2244–3829] | 4155 [3053–4542] | +13.8 % | +14.2 % |
| | user+sys CPU per batch, µs | 120.9 [107.0–166.3] | 105.3 [94.8–131.8] | −12.9 % | −13.5 % |
| 64 different API requests per write | batches/s | 9591 [7860–10562] | 11619 [7479–12383] | +21.2 % | +20.0 % |
| | user+sys CPU per batch, µs | 103.4 [94.3–123.8] | 85.8 [80.4–110.6] | −17.0 % | −17.8 % |
| same, second run | batches/s | 4958 [3838–5487] | 5724 [3662–6995] | +15.5 % | +9.8 % |
| | user+sys CPU per batch, µs | 94.9 [82.1–131.7] | 84.9 [75.5–128.2] | −10.5 % | −8.2 % |
| tiny request, pipeline 16, 32 conns | req/s | 596059 [478614–626498] | 628196 [332214–667715] | +5.4 % | +5.4 % |
| same, second run | req/s | 204275 [149651–317600] | 211050 [143403–257094] | +3.3 % | +1.9 % |
| browser request, no pipelining | req/s | 43214 [27959–46221] | 42722 [35154–54809] | −1.1 % | −0.1 % |

Pipelined mixed traffic: +10…34 % requests/s, −8…27 % CPU per request, well outside the ±5 % resolution (the two
runs differ because the machine's load changed between them; within a run the sides alternate every 0.4 s).
Tiny pipelined requests: +2…5 %, at the edge of the resolution. Without pipelining: **within noise**.

**Correctness** — `runtests all` identical to the baseline. Differential fuzz of this state against the base:
SSE2 build 10 seeds, 1.3 M streams (89 M parser calls, 1.8 M delivered requests), identical; ASan + UBSan 3 seeds ×
30 000 streams, identical, no reports; `-DUWS_NO_SIMD` build 100 000 streams identical. From this step on the
trace also looks up names that contain a NUL byte.

## 4. A cheaper filter for `getHeader`; the bloom filter only where it decides something (kept)

**What changed**

- `BloomFilter.h`: new `struct HeaderLookupFilter` (the old `BloomFilter` is untouched).
- `HttpParser.h`: `HttpRequest::bf` is now a `HeaderLookupFilter` (`getHeader` reads the same: `if
  (bf.mightHave(name)) scan`). In `fenceAndConsumePostPadded` the header loop fills a local `HeaderLookupFilter`
  (stored into the request after the loop) and a local `BloomFilter` that receives only the names *in front of the
  first Host header*.

**How it works**

- The old filter did two jobs. (a) It decided whether a Host header counts as repeated — with the quirk that a
  false positive from other names in front of it also counts. That needs the exact old filter, but only over the
  names in front of the first Host header: a second Host header always hits (the first one is in the filter), so it
  is rejected without asking. Most clients send Host first, so the old filter usually receives nothing.
  (b) It let `getHeader` skip the scan for absent names. For that any filter without false negatives gives the
  same results, so this job moved to a cheaper one.
- `HeaderLookupFilter` keeps three 64-bit words and sets one bit in each per name, at `length + first`,
  `last + 2·middle` and `first + 2·last + length` (mod 64; first/middle/last byte of the name). A lookup computes
  the same three bits and scans only if all are set. An empty name (never stored) is answered "absent" directly;
  the old code reached the same result through a scan that cannot match.

**Why it is faster** — adding a name to the old filter costs four byte loads, a multiplication and four
bit-indexed read-modify-writes of the `std::bitset` in memory (about 30 instructions per header, and every
header's update depends on the previous one through memory). The new filter needs three byte loads, a few
additions and three shift+OR on words the compiler keeps in registers for the whole loop (about 10 instructions).
Lookups get cheaper too (no multiplication).

False positives decide how often a lookup of an absent name still scans. Simulated over the benchmark corpora, 80
real header names looked up, those present excluded:

| filter | browser mix (9–18 headers) | API mix (2–8) | 30 headers | 50 headers |
| --- | --- | --- | --- | --- |
| old bloom filter (256 bits, 4 hashes) | 0.0 % | 0.7 % | 7.7 % | 15.3 % |
| new: 3 words, sums of length/first/middle/last | 0.2 % | 0.0 % | 11.9 % | 27.3 % |
| rejected: 1 word, bits for length, first, last | 10.3 % | 2.7 % | 64.7 % | — |

The 30/50-header rows draw the headers *and* the looked-up names from the same 80 names (the worst case for any
filter); they are in the benchmark below, with up to 30 lookups per request, and are still faster than before.

**Micro**, this step alone: A = sources after step 3, B = current (101 rounds, 3 ms slices, cycles per request;
"n lookups" = `getHeader` calls per request including the one `HttpContext` always makes, about a third of the
names present):

| input | before median [min–max] | after median [min–max] | delta | paired | instructions |
| --- | --- | --- | --- | --- | --- |
| browser, 17 headers, 6 lookups | 1192 [1186–1314] | 1017 [1009–1270] | −14.7 % | −14.8 % | 3687 → 3299 |
| browser, 18 lookups | 1564 [1550–3197] | 1323 [1309–2744] | −15.4 % | −15.4 % | 5000 → 4409 |
| post JSON | 728 [722–1017] | 642 [636–1375] | −11.7 % | −11.9 % | 2235 → 2046 |
| pipelined 16× api | 264 [259–517] | 236 [233–489] | −10.7 % | −10.1 % | 809 → 748 |
| api, 3 headers | 322 [320–491] | 298 [297–330] | −7.4 % | −7.4 % | 981 → 918 |
| mix browser ×512, 1 lookup | 1188 [1153–1972] | 1088 [1068–1814] | −8.4 % | −8.3 % | 2490 → 2269 |
| mix browser ×512, 6 lookups | 1297 [1260–2210] | 1201 [1163–1986] | −7.4 % | −8.2 % | 2633 → 2401 |
| mix browser ×512, 30 lookups | 2101 [2032–3419] | 1842 [1777–3018] | −12.4 % | −12.2 % | 4258 → 3671 |
| mix api ×512, 6 lookups | 717 [695–1240] | 678 [654–1157] | −5.5 % | −6.1 % | 1319 → 1228 |
| mix api ×512, 18 lookups | 990 [962–1759] | 893 [867–1562] | −9.8 % | −9.9 % | 1989 → 1720 |
| 30 headers, 6 lookups | 3950 [3850–6475] | 3793 [3692–5448] | −4.0 % | −4.3 % | 6167 → 5552 |
| 30 headers, 30 lookups | 6396 [6054–8822] | 6046 [5703–7947] | −5.5 % | −6.7 % | 8926 → 8056 |
| 50 headers, 30 lookups | 10081 [9625–14099] | 9761 [9281–14104] | −3.2 % | −3.3 % | 14727 → 14010 |
| chunked post | 732 [716–1475] | 707 [683–1314] | −3.4 % | −3.6 % | 2140 → 2027 |
| pipelined 16× tiny | 149 [145–294] | 144 [142–233] | −3.4 % | −2.9 % | 463 → 456 |
| tiny, 1 header | 200 [199–399] | 199 [197–392] | −0.9 % | −0.9 % (noise) | 631 → 621 |

This run was noisier than the others (see the max columns); the paired column is the one to read.

**End to end** (Node, base addon vs current addon = steps 1–4; 30 windows of 0.4 s per side, two runs each):

| scenario | metric | base median [min–max] | new median [min–max] | delta | paired |
| --- | --- | --- | --- | --- | --- |
| 64 different browser requests per write | batches/s | 8948 [8131–9093] | 11224 [7726–11408] | +25.4 % | +25.6 % |
| | user+sys CPU per batch, µs | 111.9 [106.8–125.1] | 90.0 [85.7–122.1] | −19.5 % | −19.5 % |
| same, second run | batches/s | 9315 [6664–9484] | 11211 [8736–11495] | +20.4 % | +20.6 % |
| | user+sys CPU per batch, µs | 108.6 [102.7–149.4] | 88.8 [86.8–116.9] | −18.2 % | −17.1 % |
| browser request, pipeline 16, 32 conns | req/s | 465835 [301751–478649] | 533527 [285805–541594] | +14.5 % | +14.2 % |
| | user+sys CPU ns/req | 2154 [2035–3214] | 1907 [1806–2958] | −11.5 % | −12.4 % |
| same, second run | req/s | 475891 [323726–486199] | 519493 [392844–530558] | +9.2 % | +9.6 % |
| tiny request, pipeline 16 | req/s | 685240 [371330–695311] | 685501 [322461–701530] | +0.0 % | −0.0 % |
| same, second run | req/s | 688800 [552181–700867] | 698231 [618765–708871] | +1.4 % | +1.4 % |

Header-heavy pipelined traffic: +10…26 % requests/s. The one-header request: **within noise** end to end (the
parser is ≈ 50 ns of ≈ 1.45 µs CPU per request there).

**Correctness** — `runtests all` identical to the baseline. Differential fuzz against the base: SSE2 build 7 seeds,
930 000 streams (63 M parser calls), identical; ASan + UBSan 3 seeds × 30 000, identical, no reports;
`-DUWS_NO_SIMD` build 100 000 streams identical. The trace looks up every present name (a false negative of
the new filter would show as a missing header), two mutations of it, NUL-containing variants and 16 fixed names.

## 5. Fewer data-dependent branches: 32-byte value scan under AVX2, one masked store for lower-casing (kept)

**What changed** — `HttpParser.h`:

- `tryConsumeFieldValue`: under `UWS_HTTP_USE_AVX2` (defined when the compiler defines `__AVX2__`, which the x64
  release build does through `-march=x86-64-v3`) the scan takes 32 bytes per round instead of 16. Builds without
  AVX2 keep the SSE2 loop of step 2, non-x86 builds the portable code.
- `consumeFieldName` (SSE2 path): the upper-case letters of a chunk are lower-cased with one 16-byte store instead
  of one store per upper-case byte.

**How it works**

- Value scan: same test as before (`min(chunk, 31) == chunk` → `movemask` → `tzcnt`), on a `__m256i`, while at least
  24 bytes are left in front of the `\r` fence at `data[length]`, so a load ends at most 7 bytes behind it (see
  step 2); the 16-byte loop and the 8-byte code take the rest.
- Lower-casing: `alpha & 0x20` is the bit to set for every letter; it is masked to the bytes of the name with a
  sliding window over a 32-byte constant (16 × `0xFF`, 16 × `0x00`, loaded at offset `16 - length`) and OR-ed into
  the chunk, which is written back whole. Bytes behind the name are rewritten with their own value. The store is
  skipped when the name part of the chunk has no upper-case letter, so nothing is written for lower-case names.

**Why it is faster**

- The exit of the value loop was the largest remaining source of mispredictions with mixed traffic (46 % of the
  sampled misses on the browser corpus): the number of 16-byte rounds depends on the value length, and many header
  values are 17–32 bytes long. With 32 bytes per round most values end in the first round, so the branch is almost
  always "exit". Misses per request: mix browser 13.8 → 12.5, 30 headers 60.9 → 37.4. Half the rounds also means
  fewer instructions (browser 3299 → 2996).
- The per-byte lower-casing ran a loop whose trip count is the number of upper-case letters in the name
  (`Host` 1, `User-Agent` 2, `X-Forwarded-For` 3, `DNT` 3 …): one more misprediction per header on mixed traffic.
  One store has no trip count. (The "three stores without a branch" formulation of step 2 was compiled into
  branches by GCC and measured equal to the plain loop.)

**Micro**, this step alone: A = sources after step 4, B = current (101 rounds, 3 ms slices, cycles per request):

| input | before median [min–max] | after median [min–max] | delta | paired | instructions | branch misses |
| --- | --- | --- | --- | --- | --- | --- |
| browser, 17 headers | 1016 [1008–1410] | 939 [931–1226] | −7.5 % | −7.7 % | 3299 → 2996 | 0 |
| post JSON | 643 [641–769] | 607 [604–829] | −5.6 % | −5.6 % | 2046 → 1922 | 0 |
| chunked post | 680 [676–758] | 660 [659–691] | −2.9 % | −2.9 % | 2027 → 1966 | 0 |
| mix browser ×512, 6 lookups | 1164 [1148–1961] | 1106 [1094–1839] | −5.0 % | −5.2 % | 2401 → 2215 | 13.8 → 12.5 |
| mix browser ×512, 1 lookup | 1067 [1057–1804] | 1003 [992–1699] | −6.0 % | −6.0 % | 2269 → 2083 | 11.9 → 10.6 |
| mix browser, split in two reads | 1576 [1561–2644] | 1497 [1488–2486] | −5.0 % | −4.8 % | 3221 → 3001 | 19.3 → 16.8 |
| mix api ×512 | 634 [631–1016] | 618 [615–1000] | −2.4 % | −2.4 % | 1228 → 1178 | 8.6 → 7.7 |
| 30 headers, 1 lookup | 3336 [3312–4839] | 2668 [2652–3979] | −20.0 % | −19.9 % | 5270 → 4774 | 60.9 → 37.4 |
| 30 headers, 30 lookups | 5684 [5652–7884] | 5027 [4994–6984] | −11.6 % | −11.6 % | 8055 → 7560 | 115.1 → 91.5 |
| 50 headers, 6 lookups | 5861 [5820–7782] | 4784 [4747–6499] | −18.4 % | −18.5 % | 9018 → 8190 | 114.5 → 75.0 |
| browser split@300 | 1371 [1366–2225] | 1319 [1309–1903] | −3.8 % | −3.8 % | 4487 → 4123 | 0 |
| pipelined 16× api | 234 [233–409] | 230 [229–387] | −1.6 % | −1.6 % | 748 → 726 | 0.06 |
| tiny, 1 header | 203 [200–329] | 202 [201–352] | −0.7 % | −0.7 % (noise) | 621 → 616 | 0 |
| api, 3 headers | 293 [292–605] | 292 [290–597] | −0.3 % | −0.3 % (noise) | 918 → 896 | 0 |
| pipelined 16× tiny | 142 [141–218] | 141 [141–265] | −0.1 % | −0.1 % (noise) | 456 → 451 | 0.06 |
| api split@40 | 422 [421–1011] | 420 [419–1036] | −0.5 % | −0.5 % (noise) | 1329 → 1317 | 0 |

The masked store alone (before the 32-byte scan, 101 rounds against step 4): browser −3.6 %, post −2.5 %, mix
browser −0.7…−3.1 %, 30 headers −16.6 % (misses 60.8 → 42.8), tiny +1.0 %, api −1.2 %.

**End to end** (Node, base addon vs current addon = steps 1–5; 30 windows of 0.4 s per side):

| scenario | metric | base median [min–max] | new median [min–max] | delta | paired |
| --- | --- | --- | --- | --- | --- |
| 64 different browser requests per write, 16 conns | batches/s | 9268 [8776–9409] | 11079 [7034–11226] | +19.5 % | +19.3 % |
| | user CPU per batch, µs | 95.6 [85.3–105.0] | 76.1 [65.1–83.7] | −20.4 % | −19.5 % |
| | user+sys CPU per batch, µs | 106.9 [105.3–113.5] | 90.1 [86.8–95.4] | −15.8 % | −15.9 % |
| 64 different API requests per write, 16 conns | batches/s | 11663 [9021–11861] | 12974 [8349–13109] | +11.2 % | +10.8 % |
| | user+sys CPU per batch, µs | 85.0 [82.3–96.1] | 77.2 [74.7–101.5] | −9.2 % | −8.6 % |
| browser request, pipeline 16, 32 conns | req/s | 488751 [462736–493408] | 544969 [492819–552852] | +11.5 % | +11.3 % |
| | user+sys CPU ns/req | 2043 [1980–2153] | 1831 [1778–2021] | −10.4 % | −10.3 % |
| tiny request, no pipelining, 64 conns | req/s | 113805 [109780–115418] | 124399 [120634–125603] | +9.3 % | +9.0 % |
| | user+sys CPU ns/req | 8791 [8441–9078] | 8031 [7778–8279] | −8.6 % | −8.5 % |
| tiny request, pipeline 16, 32 conns, run 1 | req/s | 309559 [259373–363080] | 301471 [215049–316624] | −2.6 % | −2.5 % |
| same, run 2 | req/s | 315905 [212836–325198] | 334114 [280960–348038] | +5.8 % | +6.9 % |
| same, run 3 | req/s | 318322 [272333–695247] | 331621 [314740–730107] | +4.2 % | +4.9 % |

These are cumulative numbers (base vs steps 1–5); they are in the same range as after step 4, so the end-to-end
contribution of step 5 by itself is **within noise** (the micro-benchmark shows −2…−8 % of the parser, the parser
is a fraction of the request). Tiny pipelined: **within noise** (three runs: −2.6 %, +5.8 %, +4.2 %). The +9 % of
the non-pipelined tiny request is larger than the parser can explain alone (≈ 180 cycles saved of ≈ 8.8 µs); take
it as "not slower".

**Correctness** — `runtests all` identical to the baseline (node PASS 130 lines, bun PASS 82 lines, cpp FAIL exit 2,
8495 lines, same last line). Differential fuzz of the final sources against the untouched base, all identical:
AVX2 build (`-march=x86-64-v3`) 6 seeds × 150 000 streams (60.8 M parser calls, 2.8 GB); SSE2-only build
(`-mno-avx2`) 3 × 150 000 (31.2 M calls); `-DUWS_NO_SIMD` 2 × 150 000 (20.2 M calls); ASan + UBSan, no
reports: `-mavx2` 3 × 40 000 (8.2 M calls), SSE2 2 × 40 000, no SIMD 1 × 40 000.

## All steps together

Untouched base vs final sources, micro-benchmark, 51 rounds, 3 ms slices, cycles per request:

| input | base median [min–max] | final median [min–max] | delta | instructions | branch misses |
| --- | --- | --- | --- | --- | --- |
| tiny, 1 header | 384 [360–421] | 205 [194–235] | −46.5 % | 848 → 616 | 0 |
| api, 3 headers | 519 [514–1016] | 294 [292–588] | −43.4 % | 1359 → 896 | 0 |
| browser, 17 headers | 1694 [1675–1791] | 945 [937–1076] | −44.2 % | 5389 → 2996 | 0.05 → 0.01 |
| post JSON, Content-Length | 1096 [1092–1132] | 631 [627–642] | −42.4 % | 3226 → 1922 | 0.01 |
| chunked post | 984 [973–994] | 675 [669–718] | −31.4 % | 2682 → 1966 | 0.01 |
| pipelined 16× api | 341 [338–672] | 231 [230–441] | −32.2 % | 1174 → 726 | 0.07 → 0.06 |
| pipelined 16× tiny | 221 [197–404] | 157 [141–267] | −28.7 % | 679 → 451 | 0.19 → 0.06 |
| mix browser ×512, 6 lookups | 2069 [2000–2483] | 1142 [1116–1254] | −44.8 % | 3832 → 2215 | 29.0 → 12.8 |
| mix browser ×512, 30 lookups | 2813 [2771–4555] | 1774 [1731–2893] | −36.9 % | 5475 → 3485 | 37.3 → 21.7 |
| mix api ×512 | 1261 [1247–1315] | 628 [624–663] | −50.2 % | 1925 → 1178 | 22.5 → 7.9 |
| mix browser, split in two reads | 2816 [2768–3410] | 1525 [1511–1863] | −45.8 % | 4902 → 3001 | 43.1 → 18.1 |
| 30 headers, 6 lookups | 7151 [7094–10723] | 3021 [2991–5110] | −57.8 % | 8850 → 5056 | 181.4 → 47.8 |
| 50 headers, 30 lookups | 15401 [15128–15627] | 8429 [8241–8951] | −45.3 % | 19414 → 13182 | 364.1 → 145.3 |
| browser split@300 | 2269 [2258–2309] | 1280 [1275–1487] | −43.6 % | 6998 → 4123 | 0.04 → 0.01 |
| api split@40 | 786 [774–1598] | 437 [436–852] | −44.3 % | 1818 → 1317 | 0.01 |

## Tried and rejected

No pass was dropped; these candidates inside the passes were measured and not kept (cycles per request, micro,
interleaved, 41–101 rounds unless noted):

- **Scalar request-target scan next to SSE2 names/values** (pass 2, "variant B"): takes back the loss on the
  one-header request (tiny +2.1 % instead of +4.0 % against step 1) but the mixed corpora gain only −10…−11 %
  instead of −14…−16 %. Rejected for the SSE2 target scan.
- **Finding the end of the request line first, then validating inside it** (pass 2): no cycle gain on any input.
- **SSE2 name scan followed by the value scan in series** (pass 2, first form): −23 % instructions, +1 % cycles on
  the browser request — the two ≈ 15-cycle scans chain. Replaced by searching the value end from the line start.
- **NEON variants**: not written. In the combined tree arm64 can be compiled (zig) and executed (qemu user
  emulation), but not timed; arm64 gets the portable word-at-a-time code, chosen by measuring it on x86-64 with the
  vector code switched off (see "As combined").
- **Branch-free `BloomFilter` on raw 64-bit words, same hash** (pass 3): slower than the `std::bitset` code it
  replaced on the mixed corpora (the four dependent memory updates remain); reverted.
- **Inline search for `?` instead of `memchr` in the request line** (pass 3): −1…−4 %, inside the spread of the
  run; dropped.
- **Lazy filter: build it only at the K-th `getHeader` call, scan directly before** (pass 4, K = 1, 2, 3, 8):
  faster for requests with fewer lookups than K, +5…+21 % beyond K (each unfiltered lookup of an absent name scans
  the whole table). Rejected: the cost would depend on how many headers the application reads.
- **One-word filter with bits for length, first and last byte** (pass 4): 10 % false positives on the browser
  corpus and 65 % at 30 headers (table in section 4), slower than the old filter with many lookups.
- **Partitioned filter with a multiplicative hash** (pass 4): −1…−7 %, less than the three-word sum filter
  (−3…−15 %) because of the multiplication in the per-header chain.
- **Unconditional 32-byte (2 × SSE2) value pre-scan** (pass 5): no gain over the 16-byte loop on any input.
- **AVX2 with 64 bytes per round for values** (pass 5; two loads, masks combined into 64 bits): best on mixed
  traffic (mix −6.6…−9.7 %, 30 headers −31 %, misses 60.8 → 22.7) but +1.4…+5.4 % on the one-header request and
  +2.0…+3.3 % on the API request in two runs (longer chain from load to pointer, and it needs the `end` pointer to
  stay inside the padding). The 32-byte loop has no losing input, so it was kept instead.
- **AVX2 for field names (32 bytes, 32-byte masked store)** (pass 5): mixed traffic −4.0…−7.1 %, but every
  repeated request got slower: browser +4.4 %, api +11.9 %, pipelined api +13.3 %, chunked +6.6 % (not investigated
  further; a likely cause is the 32-byte store being followed by overlapping loads of the next scans, which
  cannot be store-forwarded).
- **Three unconditional single-byte stores for lower-casing** (pass 5): GCC turned them into branches; equal to
  the plain loop. Replaced by the masked 16-byte store.

## As combined

The combined C++ tree (`combined-cpp.md` next to this file) has this parser together with the router, query,
response-writer and WebSocket changes of the other write-ups. What differs from the text above:

- `HttpParser.h` also carries `getParameter(name)` of `cpp-query-params.md` (merged by hand; the two changes do
  not touch the same lines).
- The switch is `UWS_NO_SIMD` (written here first as `UWS_HTTP_NO_SIMD`); the same macro turns off the vector code
  of `QueryParser.h` and `WebSocketProtocol.h`.
- No vector load or store reaches more than 7 bytes behind the `\r` fence (steps 2, 3 and 5 above): the 16-byte
  loops run while at least 8 bytes are left in front of the fence, the 32-byte value loop while at least 24.
- The portable code (non-x86 targets, and x86 with `UWS_NO_SIMD`) takes two things from an earlier, SIMD-free
  optimization of this parser: the word scans of the request target and of field values find the stop byte with a
  count of trailing zeros of the `hasLess`/`hasMore` mask instead of a byte loop over the word (little-endian GCC
  and Clang; other targets keep the byte loop), and `isInvalidHost` checks the bytes it does not cover with
  16-byte chunks (all of them without SSE2) through a 256-byte table, without branches. Measured on x86-64 with
  `-DUWS_NO_SIMD` as the stand-in for arm64, cycles per request, 15 interleaved rounds; "plain" is the combined
  parser before these two changes (the word loops of the base):

| input | gcc base | gcc plain | gcc combined | clang base | clang plain | clang combined |
| --- | --- | --- | --- | --- | --- | --- |
| tiny, 1 header | 447 | 284 (−36.4 %) | 280 (−37.4 %) | 522 | 319 (−38.8 %) | 269 (−48.4 %) |
| api, 3 headers | 593 | 377 (−36.4 %) | 379 (−36.2 %) | 676 | 432 (−36.2 %) | 366 (−45.9 %) |
| browser, 17 headers | 1766 | 1233 (−30.1 %) | 1216 (−31.1 %) | 1870 | 1417 (−24.2 %) | 1263 (−32.5 %) |
| browser, 17 headers, 6 lookups | 1957 | 1363 (−30.4 %) | 1358 (−30.6 %) | 2084 | 1567 (−24.8 %) | 1397 (−33.0 %) |
| post JSON, Content-Length | 1094 | 721 (−34.1 %) | 702 (−35.9 %) | 1177 | 803 (−31.8 %) | 719 (−38.9 %) |
| chunked post | 912 | 661 (−27.5 %) | 638 (−30.1 %) | 1014 | 732 (−27.8 %) | 713 (−29.7 %) |
| pipelined 16× api | 333 | 263 (−21.1 %) | 256 (−23.2 %) | 426 | 303 (−29.0 %) | 238 (−44.1 %) |
| pipelined 16× tiny | 213 | 176 (−17.1 %) | 159 (−25.1 %) | 298 | 205 (−31.2 %) | 157 (−47.3 %) |
| mix browser ×512 | 1481 | 1086 (−26.7 %) | 1022 (−31.0 %) | 1593 | 1141 (−28.4 %) | 1013 (−36.4 %) |
| mix browser ×512, 6 lookups | 1722 | 1218 (−29.3 %) | 1110 (−35.6 %) | 1845 | 1276 (−30.9 %) | 1124 (−39.1 %) |
| mix api ×512 | 759 | 543 (−28.4 %) | 520 (−31.6 %) | 834 | 576 (−30.9 %) | 528 (−36.7 %) |
| mix browser, split in two reads | 1975 | 1492 (−24.5 %) | 1386 (−29.8 %) | 2140 | 1624 (−24.1 %) | 1447 (−32.4 %) |
| browser split@300 | 2369 | 1778 (−25.0 %) | 1770 (−25.3 %) | 2600 | 2224 (−14.5 %) | 1956 (−24.8 %) |
| api split@40 | 897 | 600 (−33.1 %) | 544 (−39.4 %) | 1033 | 708 (−31.5 %) | 623 (−39.7 %) |

  One cell is worse than "plain" (gcc, api, +0.5 %). The trailing-zero count alone and the table alone were
  measured as well (15 rounds each): on every input and with both compilers the combination was the fastest of the
  variants or within 2.4 % of the fastest. With the vector code on, the two changes only reach the last bytes of a
  scan: gcc −2.8…+3.6 %, clang −4.5…+0.6 % (15 rounds), mostly inside the spread.

**Micro**, untouched base against the combined tree, this write-up's benchmark (`bench.cpp` scenarios, 64 bytes of
padding) rebuilt with both compilers: gcc 14.2 `-O3 -march=x86-64-v3`, clang 18.1 (`zig c++`) `-O3
-mcpu=x86_64_v3`. 15 interleaved rounds, user-mode cycles per request, median [min–max]:

| input | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| tiny, 1 header | 456 [456–566] | 263 [263–269] | −42.3 % | 616 [615–720] | 272 [271–419] | −55.8 % |
| api, 3 headers | 594 [593–1074] | 352 [350–765] | −40.7 % | 755 [755–785] | 355 [355–359] | −53.0 % |
| browser, 17 headers | 1728 [1726–1738] | 978 [977–1000] | −43.4 % | 1980 [1976–3624] | 1001 [1001–1679] | −49.4 % |
| browser, 17 headers, 6 lookups | 1915 [1913–1958] | 1132 [1130–1434] | −40.8 % | 2183 [2179–2398] | 1164 [1163–1284] | −46.7 % |
| post JSON, Content-Length | 1085 [1084–1093] | 630 [629–640] | −41.9 % | 1274 [1273–1290] | 640 [639–658] | −49.8 % |
| chunked post | 885 [885–886] | 610 [609–611] | −31.1 % | 1124 [1124–1251] | 667 [666–750] | −40.7 % |
| pipelined 16× api | 345 [343–348] | 239 [239–241] | −30.7 % | 435 [434–436] | 223 [222–224] | −48.8 % |
| pipelined 16× tiny | 219 [219–220] | 161 [161–163] | −26.5 % | 300 [299–310] | 151 [149–170] | −49.8 % |
| mix browser ×512 | 1464 [1460–1497] | 873 [868–932] | −40.4 % | 1691 [1686–1703] | 851 [847–869] | −49.7 % |
| mix browser ×512, 6 lookups | 1690 [1685–1695] | 985 [981–1006] | −41.7 % | 1936 [1933–1976] | 963 [959–982] | −50.3 % |
| mix api ×512 | 749 [748–757] | 439 [437–446] | −41.4 % | 916 [914–1087] | 452 [450–456] | −50.6 % |
| mix browser, split in two reads | 1981 [1976–2316] | 1195 [1189–1218] | −39.7 % | 2304 [2299–2898] | 1318 [1311–1567] | −42.8 % |
| browser split@300 | 2376 [2369–2405] | 1418 [1416–1866] | −40.3 % | 2792 [2780–2865] | 1514 [1512–1554] | −45.8 % |
| api split@40 | 923 [920–965] | 545 [544–560] | −40.9 % | 1213 [1209–1304] | 562 [553–598] | −53.7 % |

Instructions per request (gcc / clang): browser 5333 → 3219 / 5905 → 3213, tiny 1034 → 800 / 1350 → 815.
With `-DUWS_NO_SIMD` the combined parser is −26…−41 % (gcc) and −32…−49 % (clang) against the base (same
benchmark, 15 rounds).

**End to end**, Node 26 addon, untouched base against the combined tree (all five areas, so the response writer
and router contribute too), both built by the release script (`-O3 -flto`), once with gcc and once with clang.
Servers `app.get('/*', (res) => res.end('Hello World!'))`, an epoll client with 16 connections that sends the next
batch when all responses are back; 9 rounds, base and combined alternating inside one run on two reserved cores, 0.5 s
warm-up + 2 s per run; server CPU = all threads' `schedstat` per response:

| scenario | compiler | req/s base | req/s combined | Δ | server CPU ns/req base | combined | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| tiny GET, 16 conns | gcc | 115 698 [108 610–118 877] | 119 602 [111 257–126 534] | +3.4 % | 8 639 [8 390–9 203] | 8 358 [7 899–8 831] | −3.3 % |
|  | clang | 126 043 [115 442–131 615] | 134 639 [115 667–139 082] | +6.8 % | 7 931 [7 594–8 660] | 7 425 [7 186–8 616] | −6.4 % |
| browser GET (17 headers), 16 conns | gcc | 107 589 [98 604–113 778] | 113 079 [107 590–119 798] | +5.1 % | 9 265 [8 783–10 099] | 8 832 [8 343–9 265] | −4.7 % |
|  | clang | 116 101 [110 451–120 023] | 127 649 [117 851–133 984] | +9.9 % | 8 599 [8 329–9 051] | 7 831 [7 462–8 484] | −8.9 % |
| browser GET, 16 conns × 16 pipelined | gcc | 460 061 [444 321–480 205] | 551 700 [538 073–567 921] | +19.9 % | 2 173 [2 082–2 246] | 1 812 [1 760–1 858] | −16.6 % |
|  | clang | 516 172 [488 703–527 921] | 635 224 [609 878–642 021] | +23.1 % | 1 931 [1 894–2 046] | 1 566 [1 558–1 637] | −18.9 % |
| tiny GET, 16 conns × 16 pipelined | gcc | 685 252 [676 568–698 247] | 757 755 [732 164–793 117] | +10.6 % | 1 453 [1 432–1 478] | 1 315 [1 260–1 365] | −9.5 % |
|  | clang | 790 924 [761 082–834 551] | 910 540 [836 156–933 829] | +15.1 % | 1 264 [1 198–1 313] | 1 098 [1 071–1 192] | −13.1 % |

Without pipelining the ranges overlap (the kernel dominates such a request): read those two rows as "not slower".
Pipelined, the ranges are apart.

**Correctness** — the differential fuzz of this write-up, rebuilt for the combined tree and extended to the query
and parameter accessors (every request also traces `getQuery()`, 0–4 `getQuery(key)` lookups on random and hostile
queries including the buffer they decode in place, and `getParameter` by 0–6 names over maps of 0–13 names and by
18 indices), base against combined, 8 bytes of padding (what the `HttpParser.cpp` unit test gives) unless noted:

| build | streams | bytes | parser calls | requests delivered | mismatches |
| --- | --- | --- | --- | --- | --- |
| gcc, AVX2 (`-march=x86-64-v3`) | 400 000 | 1.06 GB | 141.7 M | 448 413 | 0 |
| gcc, `-DUWS_NO_SIMD` | 400 000 | 1.06 GB | 141.4 M | 449 256 | 0 |
| gcc, SSE2 only (`-march=x86-64`) | 200 000 | 0.53 GB | 70.8 M | 224 623 | 0 |
| clang 18, AVX2 | 200 000 | 0.53 GB | 70.4 M | 224 587 | 0 |
| gcc, AVX2, ASan + UBSan | 100 000 | 0.26 GB | 35.9 M | 112 182 | 0, no reports |
| gcc, `-DUWS_NO_SIMD`, ASan + UBSan | 100 000 | 0.26 GB | 35.4 M | 112 372 | 0, no reports |
| clang 18, aarch64 (static, run under `qemu-aarch64`) | 100 000 | 0.27 GB | 35.5 M | 113 007 | 0 |
| gcc, AVX2, 32 bytes of padding | 100 000 | 0.26 GB | 35.1 M | 112 866 | 0 |
| gcc, `-DUWS_NO_SIMD`, 32 bytes of padding | 100 000 | 0.27 GB | 35.3 M | 112 331 | 0 |

`runtests node`, `node22`, `node24`: PASS, 130 lines each, the same as the baseline; the C++ unit tests (with the
router test fixed) pass, including `HttpParser.cpp` under ASan.
