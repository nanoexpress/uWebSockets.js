# Combined C++ core: parser, router, query, response writer, WebSocket frames

The five C++ optimizations next to this file — `cpp-http-parser.md` (11), `cpp-router.md` (12),
`cpp-query-params.md` (13), `cpp-response-writer.md` (14) and `native-websocket.md` (15) — were developed
separately against the same base (`uWebSockets` at `e5853dc`). This tree has all five, plus two fixes found
before combining. Every change is in the submodule `uWebSockets/`: `src/*.h` and one unit test. The addon
(`src/`) and `src/bun.js` are unchanged. Each write-up ends with an "As combined" section. It lists what differs
from its text and gives its own combined tables. This file has the whole picture.

Machine: Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12, shared and loaded. Compilers:
gcc 14.2 and clang 18.1.6 (`zig c++`, the release compiler). Node 26.15 for end-to-end. Every comparison runs
base and combined interleaved inside one run on two reserved physical cores and reports the median [min–max] over the rounds.

## Part 1: the router unit test and `<cstdint>`

On the untouched base, `make -C uWebSockets/tests` (what `runtests cpp` runs) aborted in `testEarly()` at
`HttpRouter.cpp:526`:

```
HttpRouter: HttpRouter.cpp:526: void testEarly(): Assertion `r.remove("*", "/*", r.LOW_PRIORITY)' failed.
```

The diagnosis holds. The test adds its any-method handler with `r.add({"*"}, "/*", …)`, which takes the default
`MEDIUM_PRIORITY`. `remove()` looks the handler up with `findHandler`, which only matches exactly the given
priority, so the removal with `LOW_PRIORITY` found nothing. The addon registers `"*"` routes with `LOW_PRIORITY`
(`HttpContext.h:453`). The test now does the same: `r.LOW_PRIORITY` is added as the last argument of that one
`add` in `testEarly()`, and nothing else in the test changed.

After the fix, the code after line 526 runs for the first time: the rest of `testEarly()` and `testPerformance()`.
Line 526 is the removal of the any node. After it, the early tree is the last method node and must still run
once. All of it passes with the base router and with the combined one. **No defect was found in the `use()` code**
(early handlers, `earlyNode`, culling of the any node), so the router was not changed for part 1. Checked with
gcc + ASan as the Makefile builds it, clang 18 + libc++ in hardening debug mode (the Makefile's
`-D_LIBCPP_HARDENING_MODE`), and a static aarch64 build under `qemu-aarch64`.

`src/HttpRouter.h` used `uint32_t` without including `<cstdint>`. The include is added.

The abort had hidden a second, machine-level problem: `zlib.h` is not installed here. `runtests cpp` now passes
`HttpRouter`, `BloomFilter`, `ExtensionsNegotiator` and `HttpParser`, then stops when `HttpResponse.cpp` is
compiled (`PerMessageDeflate.h:66: fatal error: zlib.h: No such file or directory`). For a complete run, the
same `make` was given `zlib.h`/`zconf.h` from Node's headers and the system `libz.so.1` (only `-I`/`-L` added).
With that, every test passes (`ALL PASS`, 8 569 lines), on base + part 1 and on the combined tree alike. The two
logs differ only in timings.

| C++ unit tests | untouched base | base + part 1 | combined |
| --- | --- | --- | --- |
| `runtests cpp` | aborts at `HttpRouter.cpp:526` (8 495 lines) | stops at `zlib.h` (machine) | stops at `zlib.h` (machine) |
| same `make` with `zlib.h` supplied | — | ALL PASS, 8 569 lines | ALL PASS, 8 569 lines |

## What is in the tree

| file | from | changed while combining |
| --- | --- | --- |
| `src/HttpParser.h` | 11, and 13 (`getParameter` by name) | Merged by hand; the switch is renamed `UWS_NO_SIMD`. No vector load reaches more than 7 bytes behind the `\r` fence. The portable path gets a trailing-zero count in the word scans and a 256-byte table in `isInvalidHost`, both from the earlier SIMD-free run (see arm64 below) |
| `src/BloomFilter.h` | 11 | — |
| `src/HttpRouter.h` | 12 | `#include <cstdint>` (part 1) |
| `src/QueryParser.h` | 13 | the four vector gates also test `!defined(UWS_NO_SIMD)` |
| `src/HttpResponse.h` | 14, pass 1 | Digits come from the existing `utils::u64toa`, because pass 4 is out. `writeUnsigned64` is removed (no caller left). No `memcpy` from the null `data()` of an empty view (UBSan) |
| `src/AsyncSocket.h` | 14, pass 1 (`tryCorkReserve`) | pass 3 (`sendmsg`) out |
| `src/AsyncSocketData.h` | 14, pass 5 | — |
| `src/WebSocketProtocol.h` | 15, optimizations 1, 2, 4 | the two AVX2 gates also test `!defined(UWS_NO_SIMD)` |
| `tests/HttpRouter.cpp` | part 1 | `r.LOW_PRIORITY` in `testEarly()` |
| `src/HttpContext.h` | — | unchanged (area 14's change there is pass 2, which is out) |

**One switch.** `-DUWS_NO_SIMD` turns off every SSE2/AVX2 path: the parser, the query parser and the WebSocket
UTF-8 validator. It leaves the code that non-x86 targets compile anyway, because the vector gates also require
`__SSE2__`/`__AVX2__`. So x86-64 with `-DUWS_NO_SIMD` is the stand-in for arm64 in every table below.

**Bounded vector loads.** No vector load or store in the parser reaches more than 7 bytes behind the `\r` fence
at `data[length]`. That is what the base's 8-byte word scans already needed, and what the `HttpParser.cpp` unit
test gives (8 bytes of padding). The 16-byte loops run while at least 8 bytes are left in front of the fence, and
the 32-byte value loop while at least 24 are left. Area 11's own version relied on the 32 bytes of
`MINIMUM_HTTP_POST_PADDING`.

## Micro-benchmarks, base against combined

Each area's benchmark was rebuilt for the combined tree, with the base and combined headers in one binary
(namespaces renamed) and 11–15 interleaved rounds. Compilers: gcc 14.2 `-O3 -march=x86-64-v3` and clang 18.1
`-O3 -mcpu=x86_64_v3`. The table gives the range of the per-scenario changes of the median. Every row is in the
"As combined" section of its write-up.

| benchmark | unit | scenarios | gcc | clang | exceptions |
| --- | --- | --- | --- | --- | --- |
| HTTP parser | cycles/request | 14 | −26.5…−43.4 % | −40.7…−55.8 % | — |
| HTTP parser, `UWS_NO_SIMD` | ns/request | 14 | −26.0…−40.9 % | −31.8…−48.6 % | — |
| router lookups | cycles/lookup | 11 | −2.7…−81.3 % | −19.8…−89.4 % | gcc: 4-route app hits +7.3 % (`GET /` +21 %) |
| router registration | ms/route set | 7 | −3.1…+14.2 % | −1.9…+17.1 % | flat 5 000 routes: 141 → 165 ms (clang), 132 → 151 ms (gcc) |
| `getQuery(key)` | ns/request | 12 | −19.3…−89.4 % | −11.1…−85.6 % | — |
| `getQuery(key)`, `UWS_NO_SIMD` | ns/request | 12 | −14.1…−51.8 % | −12.3…−38.6 % | — |
| `getParameter(name)`, 1–8 names | ns/lookup | 4 | −14.8…−48.9 % | −41.3…−55.9 % | without vector code, gcc 8 names +0.2 % |
| `getParameter(name)`, 12 names | ns/lookup | 1 | +2.7 % | +13.1 % | `find` as before, plus the size test |
| response writer (mock socket) | ns/response | 7 | −18.0…−60.1 % | −21.9…−61.5 % | — |
| backpressure buffer | µs/buffer | 6 | −3.7…−63.8 % | −7.7…−53.3 % | — |
| UTF-8 validator (AVX2) | ns/call | 11 | −28.7…−92.8 % | −24.2…−93.7 % | — |
| UTF-8 validator, `UWS_NO_SIMD` | ns/call | 11 | −17.5…+1.9 % | −10.4…+1.0 % | the base's function, unchanged: code placement only |
| WebSocket frame parser | ns/message | 15 | −8.9…−86.5 % | −14.9…−86.3 % | ±1 %: 1 KB binary, 4 MB, and with clang whole 64 KB frames |
| WebSocket frame parser, `UWS_NO_SIMD` | ns/message | 15 | −23.5…+0.3 % | −60.9…+0.8 % | within ±2 %: text rows (the validator dominates), 1 KB binary, 4 MB, clang whole 64 KB frames |

Instructions per request in the parser (gcc / clang): browser 5 333 → 3 219 / 5 905 → 3 213, tiny 1 034 → 800 /
1 350 → 815.

Two areas depended on a compiler.

- **Router.** With gcc, the 4-route app's hits are +0.4 %, +2.4 % and +7.3 % in three runs. All of it is `GET /`
  (+15 cycles); the other three routes are −6…−10 %. With clang that app is −27 % and every route −35…−38 %. The
  router was kept, because clang is the release compiler and, with gcc, every other scenario is faster. The bimodal clang
  rows (sibs8/16/32, large500-404/static) were measured again with 9 rounds: −51.7…−89.6 %, with narrow ranges.
- **WebSocket, whole 64 KB frames.** Clang already vectorizes the base's unmasking loop (`unmaskImprecise8`:
  256-bit `vpxor` in clang's code, a scalar loop in gcc's; 9 672 ns against 11 409), so optimization 4 gains
  nothing there with clang. Split frames gain more with clang than with gcc (−49…−60 % against −18…−27 %).

## End to end, base against combined

The Node 26 addon, built with the release flags of `build.c` (`-O3 -flto`), once with gcc 14 and once with clang 18
(see "Measurement notes"). Base is the untouched submodule. Each scenario ran 9 rounds, base and combined
alternating with the order flipped every round (base and combined of a scenario always in the same run), with
server and client each pinned to a reserved physical core. Each run had 0.5 s of warm-up and
2 s measured. Server CPU is the run time of all server threads (`schedstat`) over the window, divided by the
requests (WebSocket: messages, so the "req/s" columns are messages/s there).

The servers:

- **hello**: `app.get('/*', (res) => res.end('Hello World!'))`.
- **routes**: 500 routes, 40 resources × 10 patterns plus 100 flat pages. Requests come from a shuffled list:
  hits cover all 500 routes; near misses are 240 URLs (wrong method, `/api/v2/…`, `…/resource27s`, `/page-12.htm`,
  …).
- **query**: `/api/:org/:repo/items/:id`, which reads three parameters by name and four query keys in JavaScript,
  one of them missing, from a 10-pair query.
- **json**: `writeStatus` + 7 `writeHeader` + a 120-byte JSON body.
- **ws**: echo, `ws.send(m, isBinary)`.

The clients are epoll programs in C. They hold 16 connections and send the next batch on a connection when the
whole previous one is answered.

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
| 500 routes, hits, × 16 pipelined | gcc | 478 611 [445 063–484 436] | 587 525 [465 603–624 446] | +22.8 % | 2 086 [2 056–2 245] | 1 698 [1 601–2 098] | −18.6 % |
|  | clang | 529 970 [455 663–551 529] | 672 999 [573 816–708 124] | +27.0 % | 1 883 [1 806–2 193] | 1 484 [1 413–1 742] | −21.2 % |
| 500 routes, near misses (404), × 16 pipelined | gcc | 799 535 [782 305–821 089] | 1 283 975 [1 222 236–1 308 134] | +60.6 % | 1 249 [1 213–1 278] | 778 [764–817] | −37.7 % |
|  | clang | 919 029 [889 575–929 792] | 1 479 366 [1 414 232–1 506 068] | +61.0 % | 1 085 [1 075–1 124] | 675 [664–706] | −37.8 % |
| 3 params + 4 query keys read in JS, × 16 pipelined | gcc | 326 655 [291 074–341 061] | 380 526 [320 404–400 144] | +16.5 % | 3 057 [2 931–3 435] | 2 623 [2 491–3 118] | −14.2 % |
|  | clang | 368 406 [359 639–378 108] | 450 499 [420 386–463 469] | +22.3 % | 2 708 [2 639–2 777] | 2 212 [2 157–2 377] | −18.3 % |
| JSON, 7 headers, × 16 pipelined | gcc | 314 168 [300 255–318 825] | 378 461 [348 554–384 632] | +20.5 % | 3 174 [3 136–3 326] | 2 641 [2 599–2 854] | −16.8 % |
|  | clang | 389 054 [365 983–395 231] | 429 295 [411 727–447 916] | +10.3 % | 2 556 [2 517–2 707] | 2 321 [2 232–2 420] | −9.2 % |
| JSON, 7 headers, no pipelining | gcc | 93 287 [80 428–96 871] | 100 073 [91 229–104 128] | +7.3 % | 10 716 [10 317–12 427] | 9 984 [9 582–10 959] | −6.8 % |
|  | clang | 100 369 [96 690–105 944] | 104 919 [104 015–112 116] | +4.5 % | 9 922 [9 414–10 299] | 9 322 [8 882–9 606] | −6.0 % |
| WS echo 1 KB ASCII text, 16 conns × 64 | gcc | 512 351 [479 003–529 243] | 529 782 [509 850–550 011] | +3.4 % | 1 933 [1 889–2 087] | 1 887 [1 817–1 960] | −2.4 % |
|  | clang | 535 710 [497 779–579 030] | 549 787 [515 903–572 411] | +2.6 % | 1 862 [1 726–1 995] | 1 818 [1 746–1 937] | −2.4 % |
| WS echo 1 KB Cyrillic text, 16 conns × 64 | gcc | 312 158 [291 388–317 660] | 486 394 [449 307–517 918] | +55.8 % | 3 203 [3 128–3 431] | 2 053 [1 926–2 225] | −35.9 % |
|  | clang | 333 021 [308 571–342 585] | 525 755 [496 982–547 803] | +57.9 % | 2 998 [2 918–3 236] | 1 901 [1 823–2 007] | −36.6 % |
| WS echo 64 KB binary, 16 conns × 4 | gcc | 27 436 [26 887–28 047] | 29 364 [27 518–29 945] | +7.0 % | 36 439 [35 643–37 184] | 34 043 [33 385–35 876] | −6.6 % |
|  | clang | 29 486 [25 033–29 793] | 29 249 [27 624–29 901] | −0.8 % | 33 898 [33 535–39 846] | 34 152 [33 422–36 184] | +0.7 % |

How to read it:

- **Ranges apart.** Browser ×16, tiny ×16, route near misses, JSON ×16, WS Cyrillic, and with clang also route
  hits and the query server. These are real gains.
- **Overlapping ranges, median clearly ahead.** Route hits and the query server with gcc (one slow round each),
  and WS 64 KB with gcc.
- **Noise.** The four rows without pipelining or batching (tiny, browser, JSON: the kernel dominates such a
  request), WS ASCII, and WS 64 KB with clang. The ranges overlap, so no gain is shown there and none was claimed;
  nothing got slower.

## Correctness

### Differential checks, base against combined

Each check is the differential of its write-up, rebuilt for the combined tree. The untouched base headers and the
combined ones run in one binary (namespaces renamed) on the same seeded inputs, and every observable is compared
after every step. The task asked for three builds: vector code on, vector code off, and ASan + UBSan. All three
ran for every area with vector code. Clang builds ran too, and aarch64 under qemu for the parser, router and
WebSocket.

| area | what is compared | builds | volume | mismatches |
| --- | --- | --- | --- | --- |
| parser, query, parameters | Valid, malformed and smuggling-shaped requests, pipelined and split into random reads, with garbage in the padding behind each read. Per read: consumed bytes and returned pointer. Per request: method, URL, query, every header, `getHeader` hits and near misses, `getQuery()`, 0–4 `getQuery(key)` and the buffer after in-place decoding, `getParameter` by 0–6 names (maps of 0–13 names) and by 18 indices. Per body chunk: data and remaining | gcc AVX2 (400 k), gcc `UWS_NO_SIMD` (400 k), gcc SSE2 only (200 k), clang AVX2 (200 k), gcc ASan + UBSan with and without vector code (100 k each), clang aarch64 under qemu (100 k), gcc AVX2 and `UWS_NO_SIMD` with 32 bytes of padding (100 k each) | 1.7 M streams, 4.50 GB, 601.5 M parser calls, 1 909 637 requests | 0 |
| router | Random route sets with `use()` early handlers, all priorities, adds, re-adds and removals between routing phases. Traces of handler calls, parameters, user data and return values | gcc (400 k sets), gcc with the index threshold lowered to 2 (100 k), clang (200 k), gcc ASan + UBSan (40 k), clang aarch64 under qemu (20 k) | 760 k route sets, 176 M routed URLs | 0 |
| response writer, mock socket | Seeded scripts over the public response API (status, headers incl. numeric and empty, chunked `write`, `tryEnd` with partial totals, `end`/`endWithoutBody` with and without close, `writeContinue`, `beginWrite`, nested `cork`, pipelining, bodies 0–300 kB, send buffer all/none/random, drain). Compared: bytes accepted and their split into `us_socket_write` calls, return values, timeout/shutdown/close, response state, buffered amount, `pendingRemoval`, cork state | gcc (1 200 scripts), clang (600), gcc `UWS_NO_SIMD` (600), gcc ASan + UBSan (180), 2 000 steps each | 5.16 M steps, 35.6 GB written | 0 |
| response writer, real sockets | Base and combined Node addons, the same random pipelines (1–40 requests incl. chunked, async with and without cork, 1 MB bodies, `tryEnd`, `Connection: close`, HTTP/1.0, malformed) split into random reads | gcc release addons | 1 200 connections, about 114 MB of responses per side | 4, all TCP-reset timing (below) |
| WebSocket | Valid, malformed and truncated frames, fragmented messages with control frames between, close frames, reads of 1 B–512 KB, compression bit, small `maxPayloadLength`; every event and the parser state after every read. Plus the validator alone on generated strings (ASCII, Cyrillic, CJK, emoji, boundary code points, raw bytes) | gcc AVX2 (200 k), gcc `UWS_NO_SIMD` (100 k), clang AVX2 (100 k), gcc ASan + UBSan with (20 k) and without vector code (12 k), clang aarch64 under qemu (12 k) | 444 k streams, 37.1 GB, 5.23 M messages, 8.88 M UTF-8 strings | 0 |

All ASan + UBSan runs ended without reports, except one. The first response-writer run found the null `memcpy`
source that the combined `HttpResponse.h` now avoids. The base never did that `memcpy`, because
`AsyncSocket::write` skips empty pieces.

In each of the 4 real-socket differences, the shorter stream is an exact prefix of the longer one. They are
connections where the server closes with unread request bytes, so the client's buffered bytes are lost to the
reset. The same seeds differ the same way between two copies of the base server.

The checks catch bugs. A parser built with a different header limit gave 53 mismatches in 3 000 streams. A router
with a wrong constant in its SWAR slash search gave 2 528 of 3 000 sets. Two response writers with a removed
backpressure test or an `erase` one byte short were each caught in 20 of 20 scripts.

### Test suites

| suite | baseline (untouched) | combined (after the last change) |
| --- | --- | --- |
| `runtests node` (Node 26) | PASS, 130 lines | PASS, 130 lines, identical |
| `runtests node22` | PASS, 130 lines | PASS, 130 lines, identical |
| `runtests node24` | PASS, 130 lines | PASS, 130 lines, identical |
| `runtests node`, addon built with clang 18 | — | PASS, 130 lines, identical |
| C++ unit tests | abort at `HttpRouter.cpp:526` | `runtests cpp` stops at `zlib.h` (machine); with `zlib.h` supplied ALL PASS (see part 1) |

Bun (`runtests bun`) was not run; the task asked for Node and C++.

## arm64

- **Compile.** One translation unit instantiates every changed header: `App` and `SSLApp` with `use`, a route
  with parameters, query and headers, a POST with `onData`/`tryEnd`, and WebSocket `send`. It compiles with
  `-Wall -Wextra` for all of these:
  - gcc `-march=x86-64-v3`, with and without `-DUWS_NO_SIMD`
  - gcc `-march=x86-64` (SSE2 only)
  - clang 18 `x86_64_v3`, with and without `-DUWS_NO_SIMD`
  - clang 18 `-target aarch64-linux-musl` and `-target aarch64-macos`
  - clang 18 `-target x86_64-windows-gnu`, with and without `-DUWS_NO_SIMD`

  It needs `-DUWS_NO_ZLIB`, because `zlib.h` is missing here. The only warning in every build is the existing
  `-Wsign-compare` in the unchanged `HttpCache.h:152`. The MSVC target of Windows was not compiled.
- **Executed under emulation.** `qemu-aarch64` 10.0.13 comes from the Debian `qemu-user` package
  (1:10.0.13+ds-0+deb13u1, deb.debian.org), unpacked with `dpkg-deb -x` into scratch. The unit tests that need no
  socket layer were built as static aarch64 binaries (clang 18, musl, `-O1`; `HttpRouter` with libc++ hardening
  debug): Query, ChunkedEncoding, TopicTree, HttpRouter, BloomFilter, ExtensionsNegotiator and HttpParser. All
  pass. HttpResponse and WebSocketDropped need uSockets and zlib built for aarch64 and were not run. The parser,
  router and WebSocket differentials ran under qemu with 0 mismatches (table above).
- **Speed.** Not measured on arm64; an emulator is not a timing tool. The stand-in is x86-64 with
  `-DUWS_NO_SIMD`, which compiles the same code as arm64 except the target-specific instructions. Against the
  base, the parser is −26…−41 % (gcc) and −32…−49 % (clang). The query lookups are −12…−52 %. The WebSocket frame
  parser is −61…+0.8 %. The validator is the base's function, and its rows move −18…+2 % with code placement.
  The router has no vector code, so its table above applies as it is: gcc's +7.3 % on the 4-route app, clang
  −20…−89 %. Beyond ±2 %, the only slower rows are `getParameter` by name with more than 8 names (+3 % gcc,
  +12 % clang) and that gcc router row. Linux arm64 release builds use clang (`build.c`), and macOS uses Apple
  clang.
- **Portable code from the earlier SIMD-free run.** On a target without SSE2, the parser scans 8 bytes at a time
  with the base's `hasLess`/`hasMore` words. Two pieces of the earlier run made that faster, and both are in:
  - the first stop byte is found with a count of trailing zeros of the mask, not a byte loop over the word
    (little-endian GCC/Clang only, others keep the byte loop);
  - `isInvalidHost` checks the bytes that no vector covers through a 256-byte table, without branches.

  On the stand-in, together they beat the plain portable code in 13 of 14 inputs with gcc (api +0.5 %) and in
  all 14 with clang, by up to 23 %. The 3-way table is in `cpp-http-parser.md`, "As combined". The rest of the
  earlier parser (one pass for Host/Content-Length/Transfer-Encoding, `memcmp` names) is already in area 11.
  The earlier router has no vector code to replace, and area 12's SWAR slash search is portable already.
- **The earlier run's query lookup was measured and not taken.** It uses `memchr` per statement and a plain loop
  to the first char to decode; it has no word-at-a-time code. The combined tree's code is area 13's, one path for
  both builds. On the stand-in (15 interleaved rounds, ns per request, Δ against the base) the earlier lookup is
  faster on long queries and long values, and slower on short queries and on decoding. Both beat the base
  everywhere except the earlier code's gcc `utf8_enc` (+4.8 %):

| query | gcc base | gcc earlier run | gcc combined | clang base | clang earlier run | clang combined |
| --- | --- | --- | --- | --- | --- | --- |
| tiny2_hit | 40.77 | 32.41 (−20.5 %) | 26.57 (−34.8 %) | 34.55 | 26.44 (−23.5 %) | 25.05 (−27.5 %) |
| short3_hit | 43.16 | 32.33 (−25.1 %) | 26.66 (−38.2 %) | 36.23 | 26.85 (−25.9 %) | 27.38 (−24.4 %) |
| short3_all3 | 134.1 | 79.95 (−40.4 %) | 65.32 (−51.3 %) | 98.49 | 68.12 (−30.8 %) | 70.14 (−28.8 %) |
| p10_last | 147.7 | 96.61 (−34.6 %) | 99.75 (−32.4 %) | 144.0 | 114.0 (−20.8 %) | 123.2 (−14.4 %) |
| p10_3keys | 281.1 | 172.2 (−38.8 %) | 182.6 (−35.1 %) | 265.4 | 197.3 (−25.7 %) | 214.8 (−19.1 %) |
| p10_absent | 107.4 | 78.69 (−26.7 %) | 92.19 (−14.1 %) | 111.9 | 84.78 (−24.2 %) | 85.74 (−23.4 %) |
| p30_last | 326.2 | 235.9 (−27.7 %) | 292.1 (−10.4 %) | 335.7 | 265.4 (−21.0 %) | 279.2 (−16.8 %) |
| p30_absent | 309.4 | 226.5 (−26.8 %) | 265.1 (−14.3 %) | 322.9 | 247.9 (−23.2 %) | 252.2 (−21.9 %) |
| p30_prefixhit | 243.1 | 189.2 (−22.2 %) | 199.1 (−18.1 %) | 247.3 | 224.7 (−9.1 %) | 241.4 (−2.4 %) |
| enc_hit | 76.81 | 62.52 (−18.6 %) | 51.71 (−32.7 %) | 76.89 | 64.47 (−16.2 %) | 72.45 (−5.8 %) |
| longval_hit | 422.2 | 190.1 (−55.0 %) | 202.1 (−52.1 %) | 423.5 | 155.4 (−63.3 %) | 267.3 (−36.9 %) |
| utf8_enc | 55.64 | 58.31 (+4.8 %) | 38.94 (−30.0 %) | 56.19 | 55.50 (−1.2 %) | 43.69 (−22.2 %) |

  The biggest gap is a 300-byte value with clang (155 against 267 ns). There, the earlier code finds the value's
  end with `memchr` and then tests 3 conditions per byte, against 4 in area 13's scalar loop. With vector code on,
  area 13 is 61 ns on that row. Taking the earlier lookup for arm64 only would mean two lookup implementations, and
  it would lose on short queries, which are the common case. A scalar value scan with `memchr` first would add a
  call to every short value on x86 too. Neither was done; the choice is listed under "Left out".
- **NEON.** Not written. With qemu it could have been run for correctness, but not timed. The portable word code
  already gives the gains above, and vector code whose speed cannot be measured would be speculative.

## Left out, and why

| what | from | why |
| --- | --- | --- |
| re-cork after a cork-buffer overflow (`HttpContext.h`) | 14, pass 2 | Decided before this work: it changes what `write()`/`tryEnd()` return in a rare case and arms a timeout. No variant without an observable change was attempted |
| `sendmsg` on the raw descriptor | 14, pass 3 | Decided before this work: it bypasses the uSockets API |
| numbers formatted in place | 14, pass 4 | Decided before this work: no end-to-end gain. The combined writer uses the existing `utils::u64toa` |
| `WebSocketWrapper.h` | 15, optimization 3 | A change of the addon (`src/`), outside the submodule |
| NEON variants of the 16-byte scans | — | speed not measurable here (above) |
| the earlier run's `getDecodedQueryValue` | earlier run | Mixed result on the stand-in (above). One implementation kept |

## Known costs and risks

- **Router with gcc.** A small app's `GET /` is +21 % cycles, and the 4-route app's hits +0.4…+7.3 %. This is
  specific to gcc (`cpp-router.md` describes its inlining sensitivity); with clang, the release compiler, the same
  route is −35 %.
- **Route registration is slower**, once at startup. With clang, adding 500 flat routes is +12.6 % and 5 000
  is +17.1 % (141 → 165 ms). Adding 500 or 5 000 REST routes is +8.5 % and +8.3 %. Add-and-remove cycles are
  −1.9…+12.6 %.
- **`getParameter(name)` with more than 8 named parameters** is +3 % (gcc) and +12…+13 %, 7 ns per lookup
  (clang). Such routes still use `find`, plus one size test. The code clang generates around it was not
  investigated.
- **Clang gains nothing on whole 64 KB WebSocket frames** (e2e −0.8 %, inside the spread).
- **Post padding.** The vector loads stay within the 8 bytes behind the fence that the base's word scans already
  read, so the padding requirement is unchanged.

## Not verified

- Speed on arm64 (see above).
- Windows with the MSVC target that `build.c` uses: no SDK here. Clang's `x86_64-windows-gnu` target compiles.
- Big-endian targets: the trailing-zero scans are limited to little-endian; big-endian keeps the byte loop, which
  was not compiled.
- Bun.
- The C++ tests that need zlib (`HttpResponse`, `WebSocketDropped`) ran with zlib headers taken from Node, not a
  system zlib1g-dev.
- `make -C uWebSockets/tests` as it is fails on this machine (no `zlib.h`).

## Measurement notes

- clang 18 here is `zig c++`. For the clang measurements the addon was compiled with the libstdc++ headers and a
  static libstdc++, as `clang++-18` of `build.c` does on Linux: Zig's own libc++ does not match the
  `std::shared_ptr` of Node's V8 API, and such an addon does not load.
- Every micro-benchmark sample records the time (`clock_gettime`) and the user-mode cycles and instructions
  (`perf_event_open`). Every sample is a fresh copy of the input when the code under test writes to it
  (the query decoding, the parser's lowercasing).
