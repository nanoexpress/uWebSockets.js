# Node addon: the combined V8-binding optimizations (Node 22, 24, 26)

Four separately developed changes to the addon's V8 bindings, merged and checked together on every Node
version the addon ships for, built with gcc 14.2 and clang 18.1:

| area | write-up | files | in the combined code |
| --- | --- | --- | --- |
| 08 request accessors | `addon-request-accessors.md` | `src/HttpRequestWrapper.h` | all five changes; Node 22 gets a key path of its own |
| 09 response marshalling | `addon-response-marshalling.md` | `src/Utilities.h`, `src/HttpResponseWrapper.h` | Kept 1, 2, 3, 5 and `cork`; encoder also on Node 24, x86-64 only; no two-byte block, no NEON |
| 10 dispatch | `addon-dispatch.md` | `src/AppWrapper.h`, `src/Utilities.h`, `src/addon.cpp` | all three changes, on all versions |
| 15 WebSocket, `ws.send` part | `native-websocket.md` (area 15's tree), section 3 | `src/WebSocketWrapper.h` | short ASCII strings from the stack; no Latin-1 widening |

From an earlier combination run, the stack copy of a short key was taken for Node 22. Its other
binding parts are either already here in another form or measured slower: the method strings made
once (area 08 has them), the one-byte result strings (area 08 has them), and the `switch` lookup of
internalized method strings (slower). Its submodule and `src/bun.js` parts are outside this task.
The submodule `uWebSockets/` and `src/bun.js` are unchanged.

Base: commit `c5b949eb`, submodule `e5853dc`. Engines: Node 22.23.5 (V8 12.4.254.21), 24.23.0 (V8 13.6.233.17),
26.15.0 (V8 14.6.202.34). Release flags of `build.c` (`-O3 -flto -march=x86-64-v3`); gcc 14.2, and clang 18.1
as zig 0.13's `zig c++` with the system's libstdc++ (see "Building with clang" below).

## Results in short

Per call (thread CPU time, 9 rounds), every accessor and response method with ASCII arguments is faster than
the base on every version and with both compilers, or the same within the spread where the code did not
change for that version (`NativeString` on Node 22, `setYield`, `ws.send` of a 20-byte buffer: −3 % to
+9 %, ranges overlapping). The exceptions are listed below. End to end, 16 connections × 16 pipelined
requests, median of 7 interleaved rounds, base → combined:

| server CPU ns / instructions per request | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
| --- | --- | --- | --- | --- |
| hello world | 1540 → 1435 (−6.8 %) / −7.0 % | 1377 → 1317 (−4.4 %) / −6.8 % | 1840 → 1635 (−11 %) / −5.8 % | 1745 → 1629 (−6.6 %) / −6.2 % |
| route behind 1 `use()` | 1790 → 1718 (−4.0 %) / −4.7 % | 1593 → 1538 (−3.5 %) / −4.1 % | 1927 → 1842 (−4.4 %) / −6.0 % | 1945 → 1831 (−5.9 %) / −6.0 % |
| route behind 3 `use()` | 2305 → 2194 (−4.8 %) / −4.5 % | 2074 → 2023 (−2.5 %) / −3.4 % | 2514 → 2355 (−6.3 %) / −5.8 % | 2482 → 2331 (−6.1 %) / −5.9 % |
| all headers into an object | 5214 → 3829 (−27 %) / −26 % | 5025 → 3686 (−27 %) / −26 % | 5892 → 4205 (−29 %) / −25 % | 6050 → 4261 (−30 %) / −25 % |
| mixed accessors | 3207 → 2786 (−13 %) / −15 % | 2855 → 2585 (−9.5 %) / −15 % | 3401 → 3032 (−11 %) / −13 % | 3398 → 3077 (−9.4 %) / −10 % |
| non-ASCII JSON response | 7173 → 5335 (−26 %) / −40 % | 6992 → 5206 (−26 %) / −39 % | 8600 → 8024 (−6.7 %) / −11 % | 8260 → 8014 (−3.0 %) / −1.1 % |
| WebSocket, short string reply | 1460 → 1398 (−4.2 %) / −13 % | 1327 → 1254 (−5.5 %) / −13 % | 1559 → 1566 (+0.4 %) / −2.5 % | 1574 → 1533 (−2.6 %) / −2.4 % |

Instruction counts repeat to a few per mille between rounds; their ranges never overlap. CPU time is
noisier (min–max in the full tables below):
- **Clear of the spread**: all headers into an object and mixed accessors everywhere, and the JSON response
  on Node 26.
- **Overlapping in most columns**: hello world, the `use()` routes and WebSocket. All their medians move the
  same way as the instruction counts, but by less than the spread of a single run.
- **Without pipelining**: a request costs 8–9 µs, mostly in the kernel, so CPU time is noise in every
  scenario. The instruction counts still drop by 2.3–39 %.

What is slower than the base:

- **Node 24, dense Latin-1**: the encoder of area 09 against V8 13's own `WriteUtf8`, which writes a one-byte
  string at about 0.8 ns per character whatever it contains. `writeStatus(latdense1k)` (`'café '` × 200, every
  fifth character accented) 764 → 1437 ns (+88 %), `ws.send` of the same 200/1000 characters +62 %/+93 %.
  Real Latin-1 text has fewer accented characters and gains: French prose −66 %, `latmix1k` −40 %. The
  break-even is near 15 % non-ASCII characters. On Node 26 the same strings are unchanged (+1.6 %, +3.5 %,
  inside the spread); on Node 22 there is no encoder.
- **Node 22, `ws.send` of a Latin-1 string with accents**: the string is copied out to test whether it
  is ASCII, and then given to `NativeString` as before: +15 %/+19 % (200/1000 characters, dense), French
  prose +24 %/+4.8 %. V8 12 has no `String::ValueView`, so there is no way to look before copying.
- **A non-ASCII name for `getHeader`/`getQuery`/`getParameter`**: such a name pays the fast path's test and
  then the old path, +8 % to +29 % (`getHeader('x-é')`). A header name cannot be non-ASCII (the parser
  rejects it), and uWS answers 400 to raw non-ASCII bytes in the URL, so such a lookup misses anyway.

## Fast paths per version

| fast path | Node 22 (V8 12.4) | Node 24 (V8 13.6) | Node 26 (V8 14.6) | why |
| --- | --- | --- | --- | --- |
| `NativeString` encoder (area 09 Kept 1, 5) | off | **on** (x86-64) | **on** (x86-64) | needs `String::ValueView` (V8 13+); faster than V8 13's and V8 14's `WriteUtf8` except V8 13 on dense Latin-1 (above); arm64: off, no vector code that can be run here |
| encoder's two-byte 16-unit block (area 09 Kept 4.1) | – | off | off | slower than the per-character path after Kept 5 on every two-byte input, both compilers |
| inline `get/setInternalPointer`, cached pool pointer (Kept 2) | on | on | on | plain C++ |
| `ArrayBuffer_NewCopy` without zero fill (Kept 3) | `Data()`, no `shared_ptr` | + `kUninitialized` | + `kUninitialized` | `BackingStoreInitializationMode` exists from V8 13 |
| `cork` with one `GetCurrentContext` (Kept 4.2) | on | on | on | plain V8 API |
| one-byte result strings for ASCII (area 08, 1) | on | on | on | `NewFromOneByte` in all three |
| name read in place, `withKey` (area 08, 2) | stack copy, ≤ 128 chars | `ValueView` | `ValueView` | V8 12 has no view: `WriteOneByte` to the stack is 13–22 % faster than `NativeString` there; on 13/14 the view is faster than the copy (`getHeader('host')` 68.0 vs 72.0 ns on 24, 68.2 vs 72.2 on 26) |
| internalized header names in `forEach` (area 08, 3) | on | on | on | |
| method strings made once (area 08, 4) | on | on | on | `Eternal` table and a short loop; the `switch` with internalized strings was slower on every method |
| `getParameter(index)` without a conversion call (area 08, 5) | on | on | on | |
| pointer set on the template, not the clone (area 10, 1) | **on** | **on** | on | `Object::Clone` copies internal fields: proven on all three V8 versions (below) |
| receiver and cork counter at hand (area 10, 2) | on | on | on | |
| `use()` outcome without calls into V8 (area 10, 3) | on | on | on | |
| `ws.send` of a short ASCII string from the stack (area 15) | on | on | on | `WriteOneByte(V2)` and an 8-byte OR test |
| `ws.send` of a short two-byte string from the stack (area 15) | on | off | off | only where `NativeString` has no encoder; the encoder is faster at 200 characters on 24 and 26 and at 20 on 26 (on 24 a 20-character string costs what it did in the base) |
| `ws.send` Latin-1 widening (area 15) | off | off | off | slower than V8 12/13's `WriteUtf8`; on V8 14 faster than the encoder only on dense Latin-1, three times slower on text (see the `ws.send` section) |

## Correctness

**Existing suites**, before the first edit and after the last, gcc and clang builds:

| | Node 26 | Node 24 | Node 22 |
| --- | --- | --- | --- |
| base, gcc and clang | PASS 130 lines, "All ESM tests passed" | same | same |
| combined, gcc and clang | PASS 130 lines, "All ESM tests passed" | same | same |
| combined, gcc ASan + UBSan | PASS 130 lines, "All ESM tests passed", no sanitizer report | – | – |

**Differential check, base against combined on the wire.** A server with the addon under test and a raw TCP
client in one process. Every case is a new connection, and every case follows from `(seed, case)` alone.
Both sides draw from the same seed. The check compares the SHA-1 of all bytes the client receives, per
case, with the `Date` header masked.

- HTTP, 20 000 cases per run. The client side:
  - random methods (including lower-case and unknown ones);
  - paths under 1-parameter, 2-parameter and wildcard routes;
  - `use()` chains: 1 handler; 3 handlers, one of them returning a value; a handler that yields with
    `onAborted`; one that keeps the request and answers from `setImmediate`; an async one, whose request
    is closed;
  - async routes answering in a microtask with `cork`;
  - percent-encoded paths and queries that decode to invalid UTF-8;
  - 0–20 headers with raw bytes above 127 (valid and invalid UTF-8), empty values, values of up to 2.5 kB,
    names of up to 200 characters, and 5 % of requests over uWS's 4 kB limit.

  The handler calls every accessor:
  - `getMethod`, `getCaseSensitiveMethod`, `getUrl`, `getQuery()`, `forEach`;
  - `getHeader`, `getQuery(key)` and `getParameter(name)` with every header name, every query key and
    random values;
  - `getParameter` with 0–3, 2^32−1, −1, 1.5, NaN, 2^32, names and random values.

  It then answers with random `writeStatus`, `writeHeader`, `write`, `end`/`tryEnd`/`write`+`end`, inside
  or outside `cork`, plus `getRemoteAddress(AsText)`. Every result and every exception message goes into
  the body as JSON. Per run that is 447 400 calls each of `getHeader`, `getQuery(key)` and
  `getParameter(name)`, 221 844 of `getParameter(index)`, 15 846 each of the other accessors, 12 597
  `writeStatus`, 39 439 `writeHeader`, 9 778 `write`, 15 846 ends, and **414 064 491 bytes received**.
- WebSocket, 10 000 cases per run. Each message is answered with:
  - 1–12 `ws.send` of random values, binary and text;
  - `app.publish` to the socket's own topic;
  - `sendFirstFragment`/`sendFragment`/`sendLastFragment` sequences;
  - a third of them inside `ws.cork`;
  - then `ws.end`.

  Per run: 52 110 random sends, 6 724 publishes, 6 638 fragment sequences, **371 399 249 bytes received**.
- Values everywhere:
  - ASCII, ASCII with controls, sparse and dense Latin-1, all 256 one-byte codes, Cyrillic, CJK, emoji,
    any width with surrogate pairs;
  - lone and reversed surrogates, a pair cut at the end;
  - the code points 0, 0x7F, 0x80, 0xFF, 0x100, 0x7FF, 0x800, 0xD7FF, 0xE000, 0xFFFD–0xFFFF, U+10000,
    U+10FFFF;
  - one wide character at a random place in ASCII;
  - lengths 0–70 000, with every vector and buffer edge (15–17, 31–33, 63–65, 127–129, 1365–1367,
    2047–2049, 4095–4097);
  - flat, sliced, concatenated (two parts and deep ropes), external (`createExternalizableString`) and
    internalized strings;
  - `ArrayBuffer`, `Uint8Array`/`Uint16Array`/`Int32Array`/`Float64Array`/`DataView` at offsets 0–16,
    `Buffer` from the pool, `SharedArrayBuffer`;
  - numbers, `undefined`, `null`, booleans, objects, arrays and functions where strings are expected.
- Runs: on Node 22, 24 and 26, combined gcc and combined clang against base gcc. **All 12 comparisons:
  identical in every case.** Under ASan + UBSan (gcc, Node 26) the combined addon is also identical to the
  base, on all 30 000 cases. UBSan reports one thing, in the base and in the combined build alike, in the
  unchanged submodule: `memcpy(dst, nullptr, 0)` in `WebSocketProtocol.h:260` when `ws.send` gets an empty
  buffer.

**`Object::Clone` copies internal fields** (area 10's open question). The 2 000 000-step check of
`addon-dispatch.md` was built as an addon for each version: 0 mismatches on V8 12.4.254.21, 13.6.233.17 and
14.6.202.34.

## arm64

`src/addon.cpp` of the final code, cross-compiled with `zig c++ -target aarch64-linux-gnu -O3 -std=c++20 -c`
(clang 18.1) and the release defines, against the Node 22, 24 and 26 headers: exit 0, 0 errors, 0 warnings
each. On arm64 the encoder is not compiled (`NATIVE_STRING_ENCODER` needs x86-64), so `NativeString` is the
base's code there. `ws.send` takes the stack path with portable code (`memcpy` and a 64-bit OR). Area 09's
NEON branch compiled too (Node 26 headers), but it is left out because it cannot be run here (no arm64
machine or emulator). It also needs the portable fallback for 32-bit ARM, which nothing here could test.

## `ws.send` (area 15, section 3)

Taken: short strings go out of a 4 KB buffer on the stack instead of `NativeString`'s pool:

- one-byte strings that turn out to be ASCII (copied with `WriteOneByte(V2)`, tested 8 bytes at a time);
- where `NativeString` has no encoder (Node 22, arm64), also two-byte strings of up to 1365 units
  (`WriteUtf8(V2)`).

Left out: widening the Latin-1 bytes in place. It was measured on Node 26 only, against V8 14's slow
`WriteUtf8V2`. On Node 22 and 24, V8's `WriteUtf8` is faster than the widening loop for every Latin-1 string.
On Node 26 the widening beats the encoder only on dense Latin-1 (1193 against 1585 ns for 1000 characters,
every fifth accented). On text the encoder is three times faster (French prose, 1000 characters: 407
against 1200 ns). Thread CPU ns per call, 9 rounds:

| `ws.send(…)` | Node 22: base / area 15 / combined | Node 24: base / area 15 / combined | Node 26: base / area 15 / combined |
| --- | --- | --- | --- |
| Latin-1 accents, 1000 chars | 825.4 / 1296.2 / 957.8 | 812.1 / 1300.0 / 1536.0 | 1499.0 / 1192.9 / 1584.9 |
| French prose, 1000 chars | 966.0 / 1143.4 / 1039.8 | 993.3 / 1147.9 / 415.7 | 1431.8 / 1199.5 / 407.4 |
| French prose, 200 chars | 213.8 / 276.6 / 263.7 | 235.8 / 271.6 / 132.4 | 318.1 / 244.8 / 130.5 |
| Cyrillic, 20 chars | 109.6 / 94.9 / 94.5 | 112.0 / 94.4 / 109.3 | 137.3 / 120.8 / 104.2 |
| Cyrillic, 200 chars | 489.3 / 479.5 / 455.2 | 488.2 / 459.3 / 437.4 | 715.3 / 690.5 / 421.6 |

The columns come from different runs (base and area 15 from the decision runs, combined from the final
runs). The base column of each run is given in the full tables. Short Cyrillic strings on Node 24 were
faster through area 15's stack path (94 ns) than through the encoder (109 ns, the base's cost). From
200 characters on, the encoder is faster. The simpler rule (encoder whenever it exists) was kept.

## Building with clang

The clang builds measured here were made with zig 0.13's clang 18.1, by a local script that mirrors the
flags of `build.c`:

- with the system's libstdc++ headers (`-nostdinc++ -I /usr/include/c++/14 …`, as `-I` because zig puts its
  libc headers first among `-isystem` ones) and a static `libstdc++.a`. zig's own libc++ breaks Node's C++
  API (`ArrayBuffer::New` takes a libstdc++ `std::shared_ptr`);
- for glibc 2.39, which gcc 14's `libstdc++.a` needs (`__isoc23_*`);
- one file per `zig cc -c` call, because zig compiles only the first of several files given with `-c`.

`build.c` (the CI build, which uses the system clang) is unchanged.

## What was left out, and why

- Area 09's NEON branch and the portable 64-bit-word fallback: they cannot be run here. arm64 keeps V8's
  path, which is the base's.
- Area 09's two-byte 16-unit block (Kept 4, part 1): slower than without it on every two-byte input
  after Kept 5, on both compilers. Without it, area 09's accepted slowdown on two-byte strings whose only
  non-ASCII characters are emoji or CJK is gone. Node 26, base → combined: `two1k` −92 %, `emoji1k`
  −79 %/−78 %, `cjk1k` −77 %/−76 % (gcc/clang); area 09 had measured the block's cost at +8 % on `two1k`.
- Area 15's Latin-1 widening (above).
- The earlier run's method lookup (`switch` + internalized strings): slower than area 08's table in every
  row (Node 26, `getMethod`: GET 35.3 vs 27.4, OPTIONS 36.9 vs 32.3, PROPFIND 50.7 vs 47.6 ns).
- The earlier run's stack copy of keys on V8 13/14: the view is faster there.
- Area 15's submodule changes (sections 1, 2 and 4 of its write-up) and the earlier run's submodule and
  `src/bun.js` parts: outside the bindings, not part of this task.
- Not attempted: a vector Latin-1 → UTF-8 expansion, which would remove the Node 24 dense Latin-1 cost.
  It is a new optimization, not part of combining these four.

## Full tables

### Per call

Thread CPU ns per call, 9 rounds, base and combined interleaved (the order alternates every round), median
(min–max). Each case is a loop inside the handler of one live request or WebSocket message, sized to 30 ms
and timed over 3 loops after a warm-up loop, consuming the results. Every variant and round runs in a fresh
process, pinned to a reserved core.

- `req`: `GET /api/users/123/posts?a=1&b=hello&c=3` with 9 browser-like headers, route
  `/api/users/:id/posts`.
- `res`: `writeStatus(arg)` (a no-op in uWS after the first call: only the argument conversion is measured).
  `s100`/`s1k`/`s10k` ASCII JSON; `latmix1k` JSON with `Zürich café` in every record; `fr1k` French prose,
  one-byte; `latdense1k` `'café '` × 200; `two1k` ASCII JSON with `Привет😀` × 3 at the end; `cyr1k`,
  `cjk1k`, `emoji1k` JSON with Cyrillic / CJK / emoji names; `prose1k` Russian prose; `u8_1k` a
  `Uint8Array`.
- `ws`: `ws.send(arg)` on a socket over `maxBackpressure`, so `send` returns right after reading its
  argument.

Node 26, gcc:

| case | base | combined | Δ |
|---|---|---|---|
| getUrl | 56.74 (54.46–63.04) | 43.18 (42.57–46.70) | -23.9% |
| getQuery() | 55.48 (53.42–59.87) | 43.32 (42.62–44.83) | -21.9% |
| getQuery('b') | 139.3 (131.4–156.6) | 98.70 (92.08–100.3) | -29.1% |
| getParameter(0) | 63.96 (60.75–76.89) | 45.86 (45.25–48.21) | -28.3% |
| getParameter('id') | 121.8 (115.6–145.1) | 82.58 (79.11–91.61) | -32.2% |
| getMethod | 53.82 (51.15–61.49) | 27.23 (26.43–28.41) | -49.4% |
| getCaseSensitiveMethod | 52.30 (49.92–55.73) | 25.55 (25.18–27.28) | -51.1% |
| getHeader('host') | 93.56 (90.28–150.8) | 69.06 (67.79–71.69) | -26.2% |
| getHeader('user-agent') | 129.8 (125.3–144.7) | 86.66 (85.72–90.05) | -33.2% |
| getHeader('accept-encoding') | 120.4 (115.6–126.7) | 71.36 (69.58–77.70) | -40.8% |
| getHeader('x-missing') | 73.23 (71.77–79.99) | 44.08 (42.06–58.76) | -39.8% |
| getHeader('x-é') (fallback) | 63.13 (61.03–66.50) | 71.25 (70.58–101.0) | 12.9% |
| forEach, lengths summed | 1590.8 (1523.7–1649.8) | 1442.2 (1376.9–1462.4) | -9.3% |
| forEach into an object | 2639.2 (2584.0–2835.9) | 1685.4 (1625.8–1964.0) | -36.1% |
| setYield (floor) | 18.26 (17.56–19.17) | 15.61 (14.92–15.95) | -14.5% |

(9 rounds, node 26, suite req, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| writeStatus(status) | 59.31 (55.88–62.84) | 47.00 (46.65–49.73) | -20.7% |
| writeStatus(s100) | 76.97 (75.17–81.87) | 50.28 (48.21–51.51) | -34.7% |
| writeStatus(s1k) | 101.7 (96.57–103.6) | 73.90 (71.18–80.46) | -27.3% |
| writeStatus(s10k) | 377.1 (362.5–414.6) | 301.8 (269.4–390.3) | -20.0% |
| writeStatus(latmix1k) | 1429.7 (1368.1–1456.4) | 541.7 (513.9–723.7) | -62.1% |
| writeStatus(fr1k) | 1397.8 (1381.8–1460.4) | 324.5 (312.7–333.2) | -76.8% |
| writeStatus(latdense1k) | 1479.8 (1463.0–1524.4) | 1503.4 (1428.2–1572.2) | 1.6% |
| writeStatus(two1k) | 2710.0 (2593.5–2714.8) | 204.2 (201.5–250.7) | -92.5% |
| writeStatus(cyr1k) | 2958.2 (2813.3–3195.3) | 826.5 (814.4–1051.1) | -72.1% |
| writeStatus(cjk1k) | 3377.3 (3218.1–3404.3) | 774.9 (743.4–785.7) | -77.1% |
| writeStatus(emoji1k) | 2719.4 (2653.8–2797.9) | 571.1 (549.0–579.0) | -79.0% |
| writeStatus(prose1k) | 3006.7 (2898.5–3065.5) | 1655.1 (1587.1–1727.0) | -45.0% |
| writeStatus(u8_1k) | 44.81 (43.71–46.19) | 44.24 (42.38–45.62) | -1.3% |
| getRemoteAddress | 391.3 (367.5–418.4) | 337.0 (319.6–346.3) | -13.9% |
| cork(f) | 104.7 (100.5–112.6) | 98.54 (94.69–111.8) | -5.9% |

(9 rounds, node 26, suite res, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| ws.send(ascii 20) | 93.21 (90.14–95.65) | 57.42 (54.75–60.97) | -38.4% |
| ws.send(ascii 200) | 95.44 (93.15–97.12) | 66.08 (63.22–69.53) | -30.8% |
| ws.send(ascii 1000) | 126.4 (117.5–132.0) | 86.84 (83.38–89.86) | -31.3% |
| ws.send(ascii 4000) | 219.8 (208.8–301.2) | 184.4 (177.1–189.5) | -16.1% |
| ws.send(latin1 accents 200) | 371.0 (364.7–395.6) | 393.9 (377.3–402.4) | 6.2% |
| ws.send(latin1 accents 1000) | 1549.7 (1482.9–1614.9) | 1584.9 (1513.4–1587.9) | 2.3% |
| ws.send(french 200) | 318.8 (306.5–333.9) | 130.5 (122.9–151.2) | -59.1% |
| ws.send(french 1000) | 1482.3 (1419.4–1551.9) | 407.4 (393.3–422.8) | -72.5% |
| ws.send(cyrillic 20) | 135.2 (128.5–140.5) | 104.2 (102.6–107.9) | -22.9% |
| ws.send(cyrillic 200) | 711.1 (684.9–719.3) | 421.6 (414.7–434.6) | -40.7% |
| ws.send(emoji 200) | 698.0 (693.9–752.1) | 400.7 (383.8–423.2) | -42.6% |
| ws.send(ArrayBuffer 20) | 48.14 (46.27–49.06) | 48.51 (45.88–49.53) | 0.8% |
| ws.send(Uint8Array 20) | 58.85 (56.70–60.07) | 58.85 (56.29–59.41) | -0.0% |

(9 rounds, node 26, suite ws, scale 1, thread CPU ns per call)

Node 26, clang:

| case | base | combined | Δ |
|---|---|---|---|
| getUrl | 53.13 (51.10–56.28) | 40.27 (38.94–42.81) | -24.2% |
| getQuery() | 52.85 (50.89–55.87) | 41.89 (40.75–43.68) | -20.7% |
| getQuery('b') | 119.9 (115.1–124.6) | 84.71 (83.40–88.49) | -29.4% |
| getParameter(0) | 58.16 (54.12–58.91) | 42.03 (41.61–44.33) | -27.7% |
| getParameter('id') | 105.5 (103.2–114.0) | 73.24 (69.50–76.88) | -30.6% |
| getMethod | 48.89 (48.30–53.16) | 28.20 (27.15–28.91) | -42.3% |
| getCaseSensitiveMethod | 47.67 (46.97–68.11) | 24.21 (23.53–25.76) | -49.2% |
| getHeader('host') | 85.61 (83.37–118.9) | 67.09 (63.91–107.2) | -21.6% |
| getHeader('user-agent') | 117.4 (110.2–121.3) | 87.35 (85.09–120.5) | -25.6% |
| getHeader('accept-encoding') | 109.5 (106.6–115.0) | 70.58 (70.24–108.4) | -35.5% |
| getHeader('x-missing') | 68.97 (64.54–70.63) | 39.31 (38.76–58.69) | -43.0% |
| getHeader('x-é') (fallback) | 58.68 (57.03–60.83) | 67.46 (66.65–97.51) | 15.0% |
| forEach, lengths summed | 1585.4 (1515.9–1662.7) | 1423.0 (1367.4–2022.9) | -10.2% |
| forEach into an object | 2628.1 (2573.6–2673.5) | 1676.7 (1641.7–2165.3) | -36.2% |
| setYield (floor) | 16.54 (15.84–18.05) | 16.56 (15.86–17.21) | 0.1% |

(9 rounds, node 26, suite req, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| writeStatus(status) | 54.02 (53.30–56.42) | 44.18 (40.75–45.80) | -18.2% |
| writeStatus(s100) | 73.85 (70.60–122.0) | 45.16 (42.98–47.81) | -38.9% |
| writeStatus(s1k) | 108.1 (103.5–129.0) | 72.38 (70.22–79.89) | -33.0% |
| writeStatus(s10k) | 375.9 (358.2–380.1) | 281.8 (255.5–316.4) | -25.0% |
| writeStatus(latmix1k) | 1434.7 (1371.5–1451.7) | 541.8 (519.7–657.7) | -62.2% |
| writeStatus(fr1k) | 1394.6 (1379.7–1460.3) | 291.7 (291.0–308.6) | -79.1% |
| writeStatus(latdense1k) | 1534.8 (1470.7–1540.8) | 1588.8 (1515.5–1593.2) | 3.5% |
| writeStatus(two1k) | 2637.6 (2579.2–2746.8) | 212.6 (205.8–220.5) | -91.9% |
| writeStatus(cyr1k) | 2862.3 (2791.7–2958.9) | 1050.0 (1017.0–1094.3) | -63.3% |
| writeStatus(cjk1k) | 3375.5 (3239.8–3807.8) | 811.2 (798.4–872.2) | -76.0% |
| writeStatus(emoji1k) | 2701.0 (2645.9–2769.0) | 587.8 (562.1–610.7) | -78.2% |
| writeStatus(prose1k) | 3008.2 (2923.4–3090.4) | 2201.0 (2108.6–2705.8) | -26.8% |
| writeStatus(u8_1k) | 38.67 (36.82–40.27) | 38.26 (36.85–42.61) | -1.1% |
| getRemoteAddress | 392.9 (370.0–530.5) | 331.5 (318.0–354.2) | -15.6% |
| cork(f) | 98.20 (94.65–105.6) | 93.04 (91.36–97.87) | -5.3% |

(9 rounds, node 26, suite res, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| ws.send(ascii 20) | 82.06 (81.19–84.88) | 48.03 (46.99–50.91) | -41.5% |
| ws.send(ascii 200) | 82.49 (80.17–86.36) | 55.16 (54.24–59.79) | -33.1% |
| ws.send(ascii 1000) | 110.7 (106.6–184.1) | 74.45 (69.14–81.10) | -32.8% |
| ws.send(ascii 4000) | 209.3 (193.2–211.4) | 140.9 (132.5–179.6) | -32.7% |
| ws.send(latin1 accents 200) | 382.8 (365.6–387.1) | 376.3 (370.7–395.9) | -1.7% |
| ws.send(latin1 accents 1000) | 1545.2 (1478.3–1607.8) | 1600.6 (1588.4–1664.7) | 3.6% |
| ws.send(french 200) | 297.9 (291.5–314.5) | 118.5 (115.0–120.8) | -60.2% |
| ws.send(french 1000) | 1469.1 (1413.6–1482.8) | 380.3 (364.6–404.5) | -74.1% |
| ws.send(cyrillic 20) | 126.0 (120.5–134.7) | 100.6 (94.92–102.1) | -20.2% |
| ws.send(cyrillic 200) | 700.7 (674.3–708.0) | 536.6 (515.3–549.0) | -23.4% |
| ws.send(emoji 200) | 698.5 (684.5–719.7) | 406.1 (387.9–410.8) | -41.9% |
| ws.send(ArrayBuffer 20) | 41.46 (39.48–43.67) | 42.61 (41.03–44.52) | 2.8% |
| ws.send(Uint8Array 20) | 50.68 (49.90–53.37) | 53.07 (50.84–54.52) | 4.7% |

(9 rounds, node 26, suite ws, scale 1, thread CPU ns per call)

Node 24, gcc:

| case | base | combined | Δ |
|---|---|---|---|
| getUrl | 56.38 (53.70–57.34) | 44.61 (44.18–47.75) | -20.9% |
| getQuery() | 59.58 (56.81–63.04) | 45.87 (45.45–47.04) | -23.0% |
| getQuery('b') | 136.4 (128.6–163.9) | 91.87 (90.28–162.1) | -32.6% |
| getParameter(0) | 60.81 (58.52–63.01) | 49.89 (48.99–53.86) | -17.9% |
| getParameter('id') | 116.3 (114.1–142.3) | 79.03 (78.76–83.10) | -32.1% |
| getMethod | 56.90 (54.65–57.88) | 28.90 (28.71–30.76) | -49.2% |
| getCaseSensitiveMethod | 52.98 (50.32–85.58) | 26.74 (25.42–28.09) | -49.5% |
| getHeader('host') | 95.17 (92.37–117.8) | 67.83 (64.07–93.85) | -28.7% |
| getHeader('user-agent') | 116.1 (110.6–132.9) | 84.18 (83.06–139.9) | -27.5% |
| getHeader('accept-encoding') | 104.4 (100.9–128.0) | 71.44 (66.44–72.78) | -31.6% |
| getHeader('x-missing') | 67.24 (65.35–81.04) | 42.99 (42.86–44.08) | -36.1% |
| getHeader('x-é') (fallback) | 64.91 (61.37–85.88) | 70.32 (68.10–82.25) | 8.3% |
| forEach, lengths summed | 1853.1 (1810.4–1883.5) | 1567.5 (1513.7–1635.6) | -15.4% |
| forEach into an object | 2951.9 (2824.1–3044.6) | 1805.5 (1761.9–1854.3) | -38.8% |
| setYield (floor) | 17.30 (16.60–17.78) | 17.39 (16.47–18.58) | 0.5% |

(9 rounds, node 24, suite req, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| writeStatus(status) | 60.04 (55.76–62.03) | 47.79 (45.74–49.35) | -20.4% |
| writeStatus(s100) | 63.19 (60.97–69.46) | 48.59 (46.92–53.12) | -23.1% |
| writeStatus(s1k) | 126.0 (109.6–148.1) | 74.03 (69.60–86.52) | -41.3% |
| writeStatus(s10k) | 575.0 (571.8–670.7) | 297.9 (277.7–363.9) | -48.2% |
| writeStatus(latmix1k) | 926.1 (882.0–1371.8) | 555.1 (520.5–586.3) | -40.1% |
| writeStatus(fr1k) | 930.5 (918.3–967.7) | 312.7 (304.9–330.2) | -66.4% |
| writeStatus(latdense1k) | 764.1 (757.2–802.2) | 1437.1 (1429.3–1503.8) | 88.1% |
| writeStatus(two1k) | 1216.4 (1163.8–1267.9) | 204.9 (194.3–249.6) | -83.2% |
| writeStatus(cyr1k) | 1507.3 (1443.6–1516.8) | 852.7 (814.1–890.2) | -43.4% |
| writeStatus(cjk1k) | 1760.1 (1691.1–1781.9) | 777.2 (741.5–791.6) | -55.8% |
| writeStatus(emoji1k) | 1412.2 (1347.9–1416.4) | 574.3 (548.7–579.0) | -59.3% |
| writeStatus(prose1k) | 1783.8 (1774.0–2826.9) | 1609.6 (1584.3–1693.1) | -9.8% |
| writeStatus(u8_1k) | 47.65 (45.86–70.42) | 46.07 (43.89–56.55) | -3.3% |
| getRemoteAddress | 396.5 (371.1–407.7) | 323.7 (312.9–341.4) | -18.4% |
| cork(f) | 118.4 (111.8–132.2) | 112.9 (107.6–117.8) | -4.6% |

(9 rounds, node 24, suite res, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| ws.send(ascii 20) | 76.58 (75.75–81.35) | 62.39 (61.75–63.69) | -18.5% |
| ws.send(ascii 200) | 96.08 (91.86–117.1) | 67.86 (64.33–73.34) | -29.4% |
| ws.send(ascii 1000) | 146.9 (138.3–155.0) | 93.77 (87.45–104.8) | -36.2% |
| ws.send(ascii 4000) | 288.1 (263.0–337.4) | 202.0 (193.4–206.2) | -29.9% |
| ws.send(latin1 accents 200) | 237.7 (227.1–247.0) | 384.3 (372.5–398.6) | 61.6% |
| ws.send(latin1 accents 1000) | 797.5 (775.0–810.5) | 1536.0 (1517.0–1644.8) | 92.6% |
| ws.send(french 200) | 238.2 (225.0–253.1) | 132.4 (126.6–157.2) | -44.4% |
| ws.send(french 1000) | 960.2 (947.3–996.4) | 415.7 (398.0–423.9) | -56.7% |
| ws.send(cyrillic 20) | 111.6 (107.1–115.6) | 109.3 (104.9–110.6) | -2.1% |
| ws.send(cyrillic 200) | 487.8 (468.3–529.5) | 437.4 (418.6–454.7) | -10.3% |
| ws.send(emoji 200) | 471.6 (456.5–510.0) | 404.2 (386.9–419.0) | -14.3% |
| ws.send(ArrayBuffer 20) | 47.71 (45.35–58.20) | 51.98 (48.34–60.29) | 8.9% |
| ws.send(Uint8Array 20) | 65.07 (59.79–72.36) | 63.03 (58.75–66.77) | -3.1% |

(9 rounds, node 24, suite ws, scale 1, thread CPU ns per call)

Node 22, gcc:

| case | base | combined | Δ |
|---|---|---|---|
| getUrl | 55.16 (51.20–106.2) | 47.38 (45.85–50.79) | -14.1% |
| getQuery() | 58.33 (56.58–93.22) | 47.18 (46.52–49.91) | -19.1% |
| getQuery('b') | 134.6 (128.2–151.2) | 103.8 (102.3–109.2) | -22.9% |
| getParameter(0) | 59.53 (57.24–71.86) | 53.62 (50.22–55.84) | -9.9% |
| getParameter('id') | 120.0 (114.3–123.9) | 89.60 (88.65–92.21) | -25.3% |
| getMethod | 57.01 (53.62–59.76) | 25.98 (25.86–29.43) | -54.4% |
| getCaseSensitiveMethod | 49.91 (48.41–54.53) | 24.10 (23.83–32.24) | -51.7% |
| getHeader('host') | 102.8 (97.29–108.4) | 75.80 (74.34–141.4) | -26.2% |
| getHeader('user-agent') | 121.7 (117.1–176.7) | 96.75 (92.75–120.2) | -20.5% |
| getHeader('accept-encoding') | 111.1 (105.8–156.0) | 79.52 (77.95–149.3) | -28.4% |
| getHeader('x-missing') | 67.57 (66.88–72.69) | 49.14 (47.36–96.03) | -27.3% |
| getHeader('x-é') (fallback) | 67.86 (65.92–69.90) | 87.71 (82.98–106.2) | 29.3% |
| forEach, lengths summed | 1816.9 (1730.1–1837.0) | 1623.5 (1535.3–2617.8) | -10.6% |
| forEach into an object | 3051.4 (2945.3–4994.5) | 1810.6 (1783.2–1954.0) | -40.7% |
| setYield (floor) | 17.98 (17.10–34.19) | 16.63 (15.87–17.02) | -7.5% |

(9 rounds, node 22, suite req, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| writeStatus(status) | 57.42 (55.44–77.11) | 51.27 (48.95–52.41) | -10.7% |
| writeStatus(s100) | 67.14 (63.61–110.5) | 60.20 (56.20–63.07) | -10.3% |
| writeStatus(s1k) | 117.3 (115.0–196.8) | 118.1 (113.4–124.1) | 0.7% |
| writeStatus(s10k) | 583.0 (569.5–660.0) | 569.8 (567.2–646.8) | -2.3% |
| writeStatus(latmix1k) | 913.2 (899.3–939.6) | 897.2 (875.0–924.9) | -1.8% |
| writeStatus(fr1k) | 936.2 (903.2–972.0) | 925.9 (911.3–1120.1) | -1.1% |
| writeStatus(latdense1k) | 869.6 (800.2–921.3) | 872.8 (843.8–900.2) | 0.4% |
| writeStatus(two1k) | 1367.5 (1311.5–1434.3) | 1305.5 (1299.2–1358.9) | -4.5% |
| writeStatus(cyr1k) | 1411.0 (1348.3–1424.4) | 1343.8 (1338.8–1529.0) | -4.8% |
| writeStatus(cjk1k) | 1497.4 (1465.2–1602.4) | 1501.7 (1458.6–1528.4) | 0.3% |
| writeStatus(emoji1k) | 1332.9 (1321.2–1508.7) | 1344.7 (1327.6–1415.3) | 0.9% |
| writeStatus(prose1k) | 1868.7 (1798.2–1941.5) | 1843.6 (1785.5–1923.0) | -1.3% |
| writeStatus(u8_1k) | 56.77 (51.51–61.47) | 48.37 (46.12–54.48) | -14.8% |
| getRemoteAddress | 347.8 (341.3–365.5) | 315.2 (290.5–327.0) | -9.4% |
| cork(f) | 122.1 (118.7–144.2) | 112.1 (107.4–122.7) | -8.2% |

(9 rounds, node 22, suite res, scale 1, thread CPU ns per call)

| case | base | combined | Δ |
|---|---|---|---|
| ws.send(ascii 20) | 76.18 (73.07–105.0) | 63.76 (61.01–64.84) | -16.3% |
| ws.send(ascii 200) | 94.27 (88.68–173.3) | 70.89 (67.71–74.12) | -24.8% |
| ws.send(ascii 1000) | 148.2 (138.7–194.0) | 94.25 (89.66–101.3) | -36.4% |
| ws.send(ascii 4000) | 268.3 (251.0–290.2) | 190.6 (186.5–206.8) | -28.9% |
| ws.send(latin1 accents 200) | 249.8 (235.4–294.3) | 286.7 (280.8–336.1) | 14.8% |
| ws.send(latin1 accents 1000) | 806.5 (774.1–906.7) | 957.8 (845.5–1049.6) | 18.8% |
| ws.send(french 200) | 212.5 (203.0–241.2) | 263.7 (242.1–278.4) | 24.1% |
| ws.send(french 1000) | 992.6 (932.3–999.1) | 1039.8 (1023.7–1077.9) | 4.8% |
| ws.send(cyrillic 20) | 110.4 (106.4–113.2) | 94.53 (90.66–98.41) | -14.4% |
| ws.send(cyrillic 200) | 479.1 (469.7–694.8) | 455.2 (451.6–476.7) | -5.0% |
| ws.send(emoji 200) | 473.7 (453.4–482.1) | 438.6 (434.6–461.4) | -7.4% |
| ws.send(ArrayBuffer 20) | 50.15 (47.09–58.05) | 48.71 (47.28–49.53) | -2.9% |
| ws.send(Uint8Array 20) | 65.32 (64.00–70.97) | 64.87 (62.52–66.71) | -0.7% |

(9 rounds, node 22, suite ws, scale 1, thread CPU ns per call)

### End to end

Per run, a fresh server is pinned to one reserved core and a load generator (C, epoll, closed loop) to the
other. Each run has 0.7 s of warm-up and 1.5 s measured. Server CPU is user + system time of all its
threads (`/proc`). Instructions are the user-space instructions of all its threads (`perf_event_open`).
There are 7 rounds, with base and combined interleaved. Scenarios:

- `hello`: `res.end('Hello World!')`.
- `use1` / `use3`: `GET /api/users/123` behind 1 / 3 `use()` handlers that set a property on `res`.
- `headers`: `req.forEach` copies 12 headers into an object.
- `mixed`: `getMethod`, `getUrl`, `getQuery('b')`, `getParameter(0)` and three `getHeader`.
- `json`: `JSON.stringify` of 8 records with French, German, Portuguese, Russian, Chinese, Danish and Greek
  text, as the response.
- `ws`: every message gets `ws.send('{"type":"ack","seq":12345,"ok":true}')`.

Connections: 32 connections without pipelining, or 16 × 16 pipelined (`-pipelined`, and `ws` with 16
frames in flight per connection).

Node 26, gcc:

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| hello | req/s | 117.5k (113.5k–126.5k) | 116.8k (110.4k–118.1k) | -0.6% |
| hello | server CPU ns/req | 8512 (7959–8814) | 8621 (8485–8998) | 1.3% |
| hello | instructions/req | 6961 (6958–7032) | 6622 (6618–6652) | -4.9% |
| hello-pipelined | req/s | 649.6k (628.1k–660.5k) | 692.1k (662.0k–710.1k) | 6.6% |
| hello-pipelined | server CPU ns/req | 1540 (1514–1588) | 1435 (1401–1511) | -6.8% |
| hello-pipelined | instructions/req | 6172 (6171–6176) | 5737 (5737–5742) | -7.0% |
| use1 | req/s | 114.4k (110.4k–119.1k) | 107.8k (103.9k–112.7k) | -5.8% |
| use1 | server CPU ns/req | 8765 (8340–8951) | 9217 (8811–9605) | 5.2% |
| use1 | instructions/req | 8395 (8389–8435) | 8128 (8126–8131) | -3.2% |
| use3 | req/s | 105.8k (95.4k–108.3k) | 104.6k (99.1k–106.3k) | -1.1% |
| use3 | server CPU ns/req | 9513 (9174–10200) | 9586 (9347–10094) | 0.8% |
| use3 | instructions/req | 11437 (11433–11440) | 11055 (11053–11073) | -3.3% |
| headers | req/s | 73.6k (71.0k–76.1k) | 78.1k (74.8k–90.3k) | 6.0% |
| headers | server CPU ns/req | 13579 (13143–14044) | 12722 (11078–13376) | -6.3% |
| headers | instructions/req | 29457 (29403–29540) | 22152 (22084–22196) | -24.8% |
| mixed | req/s | 88.2k (79.1k–91.3k) | 88.8k (83.1k–93.0k) | 0.7% |
| mixed | server CPU ns/req | 11257 (10951–12646) | 11256 (10682–12031) | -0.0% |
| mixed | instructions/req | 15239 (15235–15247) | 13126 (13121–13137) | -13.9% |
| json | req/s | 56.7k (52.7k–59.9k) | 60.6k (57.3k–62.3k) | 6.9% |
| json | server CPU ns/req | 17514 (16585–18991) | 16385 (16102–17335) | -6.4% |
| json | instructions/req | 47397 (47310–47466) | 28975 (28804–29021) | -38.9% |
| ws | req/s | 676.9k (576.2k–688.5k) | 710.4k (651.2k–769.5k) | 5.0% |
| ws | server CPU ns/req | 1460 (1423–1712) | 1398 (1291–1509) | -4.2% |
| ws | instructions/req | 5282 (5282–5287) | 4624 (4623–4625) | -12.5% |

(7 rounds interleaved, node v26.15.0, warm-up 0.7 s, measured 1.5 s per run)

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| use1-pipelined | req/s | 559.5k (514.7k–575.8k) | 576.1k (556.7k–596.2k) | 3.0% |
| use1-pipelined | server CPU ns/req | 1790 (1748–1943) | 1718 (1677–1784) | -4.0% |
| use1-pipelined | instructions/req | 7556 (7555–7557) | 7198 (7198–7203) | -4.7% |
| use3-pipelined | req/s | 436.8k (425.5k–444.4k) | 455.9k (421.3k–467.7k) | 4.4% |
| use3-pipelined | server CPU ns/req | 2305 (2235–2319) | 2194 (2138–2358) | -4.8% |
| use3-pipelined | instructions/req | 10599 (10598–10603) | 10123 (10122–10124) | -4.5% |
| headers-pipelined | req/s | 190.6k (183.9k–193.1k) | 261.1k (244.0k–268.7k) | 37.0% |
| headers-pipelined | server CPU ns/req | 5214 (5106–5400) | 3829 (3721–4071) | -26.6% |
| headers-pipelined | instructions/req | 28627 (28537–28658) | 21213 (21123–21280) | -25.9% |
| mixed-pipelined | req/s | 309.1k (303.3k–318.4k) | 356.5k (347.2k–364.6k) | 15.4% |
| mixed-pipelined | server CPU ns/req | 3207 (3141–3275) | 2786 (2743–2880) | -13.1% |
| mixed-pipelined | instructions/req | 14404 (14402–14406) | 12200 (12195–12203) | -15.3% |
| json-pipelined | req/s | 137.9k (131.8k–142.5k) | 186.2k (177.7k–189.2k) | 35.0% |
| json-pipelined | server CPU ns/req | 7173 (7062–7486) | 5335 (5292–5640) | -25.6% |
| json-pipelined | instructions/req | 46034 (46032–46525) | 27616 (27590–27775) | -40.0% |

(7 rounds interleaved, node v26.15.0, warm-up 0.7 s, measured 1.5 s per run)

Node 26, clang:

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| hello | req/s | 125.6k (120.2k–133.2k) | 125.5k (113.3k–131.5k) | -0.0% |
| hello | server CPU ns/req | 7962 (7556–8317) | 7949 (7555–8802) | -0.2% |
| hello | instructions/req | 6120 (6118–6156) | 5836 (5833–5854) | -4.6% |
| hello-pipelined | req/s | 721.8k (676.2k–750.6k) | 764.1k (738.7k–789.0k) | 5.9% |
| hello-pipelined | server CPU ns/req | 1377 (1323–1439) | 1317 (1267–1363) | -4.4% |
| hello-pipelined | instructions/req | 5549 (5549–5551) | 5172 (5172–5177) | -6.8% |
| use1 | req/s | 119.1k (108.5k–123.2k) | 118.0k (111.1k–123.4k) | -1.0% |
| use1 | server CPU ns/req | 8395 (8119–9220) | 8451 (8106–9065) | 0.7% |
| use1 | instructions/req | 7568 (7564–7573) | 7372 (7368–7383) | -2.6% |
| use3 | req/s | 109.7k (100.1k–117.8k) | 107.3k (100.5k–116.9k) | -2.1% |
| use3 | server CPU ns/req | 9117 (8492–9926) | 9315 (8614–9749) | 2.2% |
| use3 | instructions/req | 10624 (10621–10633) | 10376 (10374–10384) | -2.3% |
| headers | req/s | 75.0k (71.0k–77.3k) | 88.8k (80.3k–91.6k) | 18.3% |
| headers | server CPU ns/req | 13328 (12928–14086) | 11192 (10921–12375) | -16.0% |
| headers | instructions/req | 28771 (28701–28845) | 21655 (21585–21677) | -24.7% |
| mixed | req/s | 90.3k (87.4k–97.2k) | 95.0k (87.2k–98.7k) | 5.2% |
| mixed | server CPU ns/req | 10999 (10219–11512) | 10598 (10133–11474) | -3.6% |
| mixed | instructions/req | 14360 (14353–14367) | 12356 (12355–12358) | -14.0% |
| json | req/s | 58.7k (52.7k–63.2k) | 62.2k (59.3k–68.7k) | 6.0% |
| json | server CPU ns/req | 17036 (15827–18989) | 15983 (14548–16605) | -6.2% |
| json | instructions/req | 46165 (45957–46463) | 28413 (28218–28624) | -38.5% |
| ws | req/s | 746.9k (731.7k–757.7k) | 797.4k (735.0k–848.7k) | 6.8% |
| ws | server CPU ns/req | 1327 (1320–1358) | 1254 (1170–1288) | -5.5% |
| ws | instructions/req | 5065 (5064–5072) | 4405 (4401–4425) | -13.0% |

(7 rounds interleaved, node v26.15.0, warm-up 0.7 s, measured 1.5 s per run)

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| use1-pipelined | req/s | 623.6k (586.2k–633.7k) | 648.8k (638.4k–652.5k) | 4.0% |
| use1-pipelined | server CPU ns/req | 1593 (1578–1683) | 1538 (1521–1577) | -3.5% |
| use1-pipelined | instructions/req | 6947 (6947–6959) | 6661 (6660–6662) | -4.1% |
| use3-pipelined | req/s | 479.0k (463.6k–488.5k) | 494.3k (426.6k–509.2k) | 3.2% |
| use3-pipelined | server CPU ns/req | 2074 (2020–2157) | 2023 (1964–2313) | -2.5% |
| use3-pipelined | instructions/req | 10005 (10004–10011) | 9665 (9664–9676) | -3.4% |
| headers-pipelined | req/s | 199.0k (194.9k–201.6k) | 273.1k (260.9k–275.8k) | 37.2% |
| headers-pipelined | server CPU ns/req | 5025 (4961–5132) | 3686 (3622–3807) | -26.6% |
| headers-pipelined | instructions/req | 28170 (28102–28223) | 20927 (20872–21037) | -25.7% |
| mixed-pipelined | req/s | 349.4k (341.2k–360.6k) | 384.2k (375.2k–394.2k) | 10.0% |
| mixed-pipelined | server CPU ns/req | 2855 (2754–2928) | 2585 (2520–2665) | -9.5% |
| mixed-pipelined | instructions/req | 13728 (13727–13738) | 11646 (11642–11650) | -15.2% |
| json-pipelined | req/s | 142.1k (140.8k–145.4k) | 190.8k (184.6k–197.4k) | 34.3% |
| json-pipelined | server CPU ns/req | 6992 (6831–7045) | 5206 (5066–5418) | -25.5% |
| json-pipelined | instructions/req | 45462 (45268–45787) | 27550 (27436–27896) | -39.4% |

(7 rounds interleaved, node v26.15.0, warm-up 0.7 s, measured 1.5 s per run)

Node 24, gcc:

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| hello | req/s | 109.8k (95.9k–111.0k) | 113.1k (103.2k–116.7k) | 3.0% |
| hello | server CPU ns/req | 9066 (8951–10498) | 8842 (8566–9693) | -2.5% |
| hello | instructions/req | 7492 (7489–7524) | 7207 (7204–7220) | -3.8% |
| hello-pipelined | req/s | 526.3k (505.8k–566.3k) | 611.7k (578.8k–631.4k) | 16.2% |
| hello-pipelined | server CPU ns/req | 1840 (1751–1951) | 1635 (1584–1716) | -11.1% |
| hello-pipelined | instructions/req | 6658 (6656–6658) | 6275 (6275–6278) | -5.8% |
| use1-pipelined | req/s | 519.0k (490.6k–541.0k) | 543.0k (521.9k–570.3k) | 4.6% |
| use1-pipelined | server CPU ns/req | 1927 (1848–2038) | 1842 (1754–1903) | -4.4% |
| use1-pipelined | instructions/req | 7792 (7790–7794) | 7325 (7325–7328) | -6.0% |
| use3-pipelined | req/s | 397.8k (379.2k–418.3k) | 421.8k (389.0k–433.5k) | 6.0% |
| use3-pipelined | server CPU ns/req | 2514 (2375–2637) | 2355 (2307–2588) | -6.3% |
| use3-pipelined | instructions/req | 11038 (11035–11046) | 10393 (10391–10394) | -5.8% |
| headers-pipelined | req/s | 168.7k (157.7k–171.9k) | 236.2k (233.7k–242.6k) | 40.0% |
| headers-pipelined | server CPU ns/req | 5892 (5818–6342) | 4205 (4095–4250) | -28.6% |
| headers-pipelined | instructions/req | 30017 (29796–30261) | 22412 (22161–22582) | -25.3% |
| mixed-pipelined | req/s | 294.0k (254.2k–299.9k) | 329.8k (304.6k–335.8k) | 12.2% |
| mixed-pipelined | server CPU ns/req | 3401 (3312–3908) | 3032 (2978–3283) | -10.8% |
| mixed-pipelined | instructions/req | 14495 (14486–14504) | 12686 (12685–12690) | -12.5% |
| json-pipelined | req/s | 116.1k (107.4k–117.2k) | 124.4k (110.6k–126.8k) | 7.1% |
| json-pipelined | server CPU ns/req | 8600 (8472–9245) | 8024 (7886–8981) | -6.7% |
| json-pipelined | instructions/req | 48977 (48941–49045) | 43858 (43767–43882) | -10.5% |
| ws | req/s | 637.0k (593.0k–648.0k) | 634.4k (598.4k–660.3k) | -0.4% |
| ws | server CPU ns/req | 1559 (1543–1698) | 1566 (1515–1671) | 0.4% |
| ws | instructions/req | 5222 (5222–5224) | 5091 (5090–5092) | -2.5% |

(7 rounds interleaved, node v24.23.0, warm-up 0.7 s, measured 1.5 s per run)

Node 22, gcc:

| scenario | metric | base | combined | Δ |
|---|---|---|---|---|
| hello | req/s | 111.2k (97.2k–113.1k) | 114.0k (111.1k–117.4k) | 2.5% |
| hello | server CPU ns/req | 8990 (8838–10360) | 8774 (8490–9005) | -2.4% |
| hello | instructions/req | 7529 (7524–7578) | 7232 (7227–7346) | -3.9% |
| hello-pipelined | req/s | 571.5k (514.5k–583.1k) | 613.8k (555.9k–635.6k) | 7.4% |
| hello-pipelined | server CPU ns/req | 1745 (1713–1801) | 1629 (1563–1799) | -6.6% |
| hello-pipelined | instructions/req | 6704 (6703–6704) | 6287 (6287–6287) | -6.2% |
| use1-pipelined | req/s | 513.8k (497.8k–528.0k) | 546.3k (513.3k–565.8k) | 6.3% |
| use1-pipelined | server CPU ns/req | 1945 (1907–2009) | 1831 (1767–1935) | -5.9% |
| use1-pipelined | instructions/req | 7876 (7876–7877) | 7406 (7406–7407) | -6.0% |
| use3-pipelined | req/s | 400.2k (392.6k–411.4k) | 429.0k (416.4k–433.0k) | 7.2% |
| use3-pipelined | server CPU ns/req | 2482 (2415–2547) | 2331 (2303–2393) | -6.1% |
| use3-pipelined | instructions/req | 11223 (11222–11223) | 10559 (10559–10560) | -5.9% |
| headers-pipelined | req/s | 165.3k (130.3k–169.9k) | 235.8k (221.5k–239.3k) | 42.7% |
| headers-pipelined | server CPU ns/req | 6050 (5885–7419) | 4261 (4162–4544) | -29.6% |
| headers-pipelined | instructions/req | 29957 (29760–30240) | 22353 (22153–22640) | -25.4% |
| mixed-pipelined | req/s | 294.3k (285.5k–307.0k) | 327.2k (310.0k–335.7k) | 11.2% |
| mixed-pipelined | server CPU ns/req | 3398 (3257–3460) | 3077 (2959–3218) | -9.4% |
| mixed-pipelined | instructions/req | 14493 (14493–14495) | 12998 (12987–13041) | -10.3% |
| json-pipelined | req/s | 121.7k (118.6k–121.9k) | 124.8k (121.7k–126.2k) | 2.6% |
| json-pipelined | server CPU ns/req | 8260 (8163–8428) | 8014 (7924–8218) | -3.0% |
| json-pipelined | instructions/req | 49248 (49125–49274) | 48706 (48706–48709) | -1.1% |
| ws | req/s | 631.6k (585.3k–663.8k) | 656.7k (634.6k–679.1k) | 4.0% |
| ws | server CPU ns/req | 1574 (1506–1709) | 1533 (1482–1576) | -2.6% |
| ws | instructions/req | 5067 (5066–5068) | 4947 (4945–4948) | -2.4% |

(7 rounds interleaved, node v22.23.5, warm-up 0.7 s, measured 1.5 s per run)

