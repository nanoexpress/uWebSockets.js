# Bun adapter: the seven optimizations combined (`src/bun.js`)

The seven areas of `bun-*.md` in this folder, merged into one `src/bun.js`. Where two of them solved the
same thing differently, both were measured in the combined file and one was kept. Two further changes
remove the prices that the route compiler had named. Three parity changes make the adapter answer
as the addon does:

- HEAD runs no GET handler (already part of the route compiler's change);
- `getHeader()` with a key that is not lower case returns `''`;
- `getParameter()` converts a fractional index the way the addon does.

Combined against the untouched base, with one realistic application (35 routes, two `use()`, JSON bodies,
a 404 share): **−9.0 % server CPU per request** per round (lower in 8 of 8 rounds) and **+8.6 % req/s**. Each
area's own server is in the table below.

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12, Bun 1.4.5. The addon: Node 26.15 with
  `dist/uws_linux_x64_147.node` of this commit. The machine is shared: every timing run went through `benchslot`
  (two reserved physical cores).
- **base** = `src/bun.js` of HEAD, untouched. **combined** = `src/bun.js` of this tree.
- **End to end** (`perf.js` + `lg`, sources in the appendix):
  - Per run, a fresh `bun perf.js serve <bun.js> <scenario> <port>` is pinned to `$BENCH_SERVER_CPU`.
  - `lg` is a C epoll client pinned to `$BENCH_CLIENT_CPU`:
    - HTTP: 32 keep-alive connections with one request in flight each; the requests of the scenario in rotation;
      an answer is counted at `HTTP/1.1 `.
    - WebSocket: 16 connections with 16 frames of 64 bytes in flight each; an echo is counted by its size.
  - Each run: 1.5 s warm-up, then a 3 s window. Server CPU = Δ(utime+stime) of `/proc/<pid>/stat` over the window,
    divided by the answers.
  - 8 rounds per scenario, base and combined alternating ABBA…, up to four scenarios per `benchslot` call.
  - Tables: median (min–max) of the 8 runs of each side. "Per round" is combined/base − 1 of the two runs of the
    same round: its median, its range, and in how many rounds the combined file used less CPU.
- **Function level** (`micro.js`): both files are loaded with `new Function` into one process on the reserved core.
  - Each call is the app's own entry point (`app._fetch(request)`, or the route function of `app._routes()`),
    including Bun's `new Response`.
  - 1024 prepared requests in rotation; 3 warm-up rounds, then 11 rounds that alternate the order; ns per request.

## End to end (server CPU per request is the number that counts; req/s moves with the neighbours)

| scenario | area | what it runs | req/s base | req/s combined | req/s per round | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `app` | all | the realistic application below, 20 requests in rotation | 33 103 (32 588–34 283) | 36 689 (34 671–37 980) | +8.6 % | 30 209 (28 956–30 584) | 27 054 (26 329–28 746) | −9.0 % (−13.3 % … −3.4 %), lower in 8 of 8 |
| `u01` | 01 | `/user/:id` (`getParameter`, `getMethod`), `/api/:ver/items/:item` (by name, `getUrl`), `any('/*')` (`getUrl`, `getMethod`, `getQuery`); six paths, GET/PUT/DELETE | 63 796 (62 425–64 903) | 65 060 (61 804–67 898) | +2.1 % | 15 650 (15 356–16 019) | 15 371 (14 728–16 180) | −1.9 % (−4.3 % … +3.8 %), lower in 6 of 8 |
| `r02-ok` | 02 | `/user/:id` next to `/user/me`, handlers that read nothing; `GET /user/123`, `/user/4567`, `/user/abc` | 68 778 (67 224–70 549) | 84 908 (79 520–85 872) | +23.0 % | 14 550 (14 174–14 875) | 11 758 (11 625–12 534) | −18.8 % (−21.7 % … −11.6 %), lower in 8 of 8 |
| `r02-sib` | 02 | the same with `getParameter(0)` | 67 162 (64 721–68 823) | 67 894 (66 852–70 490) | +1.5 % | 14 891 (14 578–15 451) | 14 680 (14 186–14 908) | −1.5 % (−5.1 % … +0.3 %), lower in 7 of 8 |
| `r02-404` | 02 | 8 resources × 7 routes, `/health`, `/assets/*`, `/files/:dir/*`, `/pair/:a/:a`, `any('/*')` 404; four unknown paths | 60 904 (57 127–62 815) | 64 796 (62 205–65 451) | +6.1 % | 16 392 (15 920–17 505) | 15 433 (15 253–16 022) | −5.6 % (−12.7 % … −2.1 %), lower in 8 of 8 |
| `r02-pair` | 02, price 1 | same app, `GET /pair/123/x`, `/pair/4567/y?q=1`: never a Bun route (repeated name), both parameters read | 67 044 (65 397–68 271) | 68 573 (62 492–69 675) | +2.1 % | 14 891 (14 696–15 291) | 14 559 (14 352–15 949) | −2.1 % (−4.4 % … +7.7 %), lower in 7 of 8 |
| `r02-wm` | 02, price 2 | `POST /user/me`, `DELETE /user/123`, `OPTIONS /user/me` on the GET-only app of `r02-ok` (404) | 83 109 (77 553–85 120) | 88 872 (86 056–91 169) | +7.0 % | 12 020 (11 787–12 851) | 11 245 (10 969–11 620) | −6.6 % (−12.5 % … −2.1 %), lower in 8 of 8 |
| `l03-s0` | 03 | `GET /hello`, static route, `res.end('ok')` | 88 679 (87 004–90 107) | 88 165 (86 866–90 142) | +0.0 % | 11 277 (11 098–11 455) | 11 343 (11 094–11 474) | +0.0 % (−1.8 % … +2.7 %), lower in 4 of 8 |
| `l03-u3` | 03 | the same behind three `use('/*')` | 88 819 (85 302–90 878) | 88 214 (85 928–89 444) | −0.2 % | 11 239 (11 040–11 684) | 11 336 (11 217–11 676) | +0.2 % (−1.8 % … +5.1 %), lower in 4 of 8 |
| `l03-a3` | 03 | three `use('/*')`, `onAborted` and the answer in a microtask (pending path) | 68 786 (66 413–69 377) | 67 923 (66 859–70 020) | −0.2 % | 14 563 (14 414–15 057) | 14 747 (14 234–14 957) | +0.2 % (−1.5 % … +2.2 %), lower in 4 of 8 |
| `l03-404` | 03 | `GET /nope/x` on that app: the adapter's own 404 | 66 915 (63 737–68 206) | 68 697 (64 888–69 887) | +2.8 % | 14 946 (14 661–15 637) | 14 533 (14 309–15 411) | −2.5 % (−7.0 % … +0.6 %), lower in 6 of 8 |
| `q04-query` | 04 | three `getQuery(key)` on `?page=3&sort=name&limit=20&q=shoes&color=red` | 56 372 (54 268–57 653) | 68 620 (67 865–69 847) | +21.4 % | 17 769 (17 287–18 427) | 14 577 (14 317–14 719) | −17.4 % (−20.6 % … −17.2 %), lower in 8 of 8 |
| `q04-addr` | 04 | `getRemoteAddressAsText()`, server on `::` (v4-mapped address) | 42 724 (39 493–44 843) | 61 522 (57 784–62 981) | +41.8 % | 23 447 (22 300–24 806) | 16 208 (15 878–17 248) | −29.5 % (−34.4 % … −27.2 %), lower in 8 of 8 |
| `w05-h2` | 05 | `writeStatus` + 2 `writeHeader` + `end(json)` | 65 740 (64 401–67 162) | 71 984 (71 574–72 736) | +9.6 % | 15 212 (14 889–15 528) | 13 872 (13 748–13 972) | −8.8 % (−10.3 % … −6.9 %), lower in 8 of 8 |
| `w05-h5` | 05 | `writeStatus('201 Created')` + 5 `writeHeader` + `end(json)` | 58 554 (55 824–60 531) | 64 826 (61 776–66 223) | +9.8 % | 17 022 (16 465–17 913) | 15 426 (15 100–16 133) | −8.6 % (−14.3 % … −6.1 %), lower in 8 of 8 |
| `w05-bin` | 05 | `cork` + `writeHeader` + `end(new Uint8Array(64))` | 69 080 (66 961–70 101) | 80 192 (78 381–82 211) | +16.8 % | 14 453 (14 244–14 834) | 12 449 (12 204–12 758) | −14.1 % (−15.4 % … −12.6 %), lower in 8 of 8 |
| `w05-plain` | control | `res.end('Hello World!')` | 90 120 (85 012–92 498) | 89 035 (82 809–91 580) | −0.4 % | 11 097 (10 811–11 763) | 11 232 (10 919–11 955) | +0.5 % (−4.5 % … +10.6 %), lower in 3 of 8 |
| `b06-post` | 06 | 10-byte JSON POST read with `onData` | 34 036 (32 784–34 382) | 37 367 (36 067–38 422) | +9.0 % | 29 431 (28 997–30 198) | 26 762 (25 940–27 634) | −8.5 % (−13.1 % … −7.2 %), lower in 8 of 8 |
| `b06-write` | 06 | three `write(1 KiB Buffer)` and `end(1 KiB Buffer)` | 30 944 (29 969–31 244) | 33 946 (33 222–34 927) | +10.9 % | 32 287 (31 890–33 257) | 29 262 (28 727–30 100) | −9.5 % (−12.1 % … −6.9 %), lower in 7 of 7 |
| `ws-echo` | 07 | text echo, `ws.send(m, isBinary)` (msg/s, CPU ns/msg) | 612 215 (534 892–656 632) | 688 973 (597 929–715 110) | +10.2 % | 1 634 (1 523–1 863) | 1 451 (1 394–1 667) | −9.4 % (−19.9 % … −6.3 %), lower in 8 of 8 |
| `ws-cork` | 07 | text echo inside `ws.cork(() => ws.send(m, isBinary))` | 545 492 (480 655–591 476) | 674 657 (543 491–709 141) | +17.5 % | 1 833 (1 691–2 080) | 1 483 (1 415–1 840) | −14.6 % (−26.6 % … −5.2 %), lower in 8 of 8 |
| `ws-churn` | 07 | `subscribe('room/42')`, `unsubscribe('room/42')`, `send`; binary | 661 737 (618 468–677 092) | 688 287 (630 750–700 695) | +4.0 % | 1 512 (1 472–1 617) | 1 449 (1 427–1 585) | −3.9 % (−6.7 % … −1.7 %), lower in 8 of 8 |
| `ws-bin` | control | binary echo (of the changes, only the two stores of the `cork` shortcut are on its path) | 986 409 (918 215–1 030 652) | 981 271 (893 040–1 018 878) | +0.8 % | 1 012 (970–1 088) | 1 019 (978–1 120) | −0.3 % (−5.1 % … +6.7 %), lower in 5 of 8 |

Reading of it:

- **Clear wins.** CPU was lower in every round and the ranges are apart or nearly so:
  - `app` −9.0 %;
  - `r02-ok` −18.8 %, `r02-404` −5.6 %;
  - `r02-wm` −6.6 % (the former +13.1 % price);
  - `q04-query` −17.4 %, `q04-addr` −29.5 %;
  - `w05-h2` −8.8 %, `w05-h5` −8.6 %, `w05-bin` −14.1 %;
  - `b06-post` −8.5 %, `b06-write` −9.5 % (7 of 7 rounds: one run did not start);
  - `ws-cork` −14.6 %.
- **Likely, but varying between runs.** CPU was lower in 8 of 8 rounds here, but the ranges overlap:
  - `ws-echo` −9.4 %; an earlier block of 8 rounds gave −4.9 %, lower in 6 of 8;
  - `ws-churn` −3.9 %; the earlier block gave −1.7 %, 7 of 8.
- **Within noise:**
  - `u01` −1.9 %, `r02-sib` −1.5 %;
  - `r02-pair` −2.1 % (the former +190 ns price; no longer slower);
  - `l03-s0` 0.0 %, `l03-u3` +0.2 %, `l03-a3` +0.2 %, `l03-404` −2.5 %.
- **The controls show no bias in the method:** `w05-plain` +0.5 % (lower in 3 of 8), `ws-bin` −0.3 % (5 of 8).
- **Earlier runs of `app`.** Two runs on the combined file before its last three edits (parameter bounds,
  `getHeader`, `getParameter`) gave −8.4 % (−13.7 % … −5.3 %) and −11.0 % (−14.1 % … −5.7 %) CPU per round,
  8 of 8 each. Those edits do not touch the paths of the other scenarios, and their earlier blocks agree with the
  table.

The realistic application (`app`):

- Two `use()`: `use('/*')` reads `x-request-id`; `use('/api/*')` reads `authorization`.
- Five resources (`users`, `posts`, `orders`, `products`, `teams`), each with six routes:
  - `GET /api/r` reads `page` and `limit`;
  - `GET /api/r/:id`;
  - `GET /api/r/:id/items/:item`;
  - `POST /api/r` with a JSON body;
  - `PUT /api/r/:id` with a JSON body;
  - `DELETE /api/r/:id`.
- Other routes:
  - `GET /api/orgs/:org/repos/:repo/issues/:n?state=` (three parameters);
  - `/health`;
  - `/whoami` (remote address, two headers);
  - `/static/*`;
  - `any('/*')` 404.
- Answers are JSON via `cork` + `writeHeader` + `end`.
- The 20 requests in rotation each carry four headers. They include 2 POST and 1 PUT with JSON bodies and 3 that
  end in a 404.

## Function level (micro)

| what | base ns | combined ns | delta |
| --- | --- | --- | --- |
| `/user/:id` through `fetch`, `getParameter(0)` | 614.4 (608.4–765.9) | 536.3 (531.2–575.3) | −12.7 % |
| `/api/:ver/items/:item` through `fetch`, two parameters read | 773.9 (763.2–796.0) | 753.8 (745.2–787.8) | −2.6 % |
| `/a/:x/b/:y/c/:z` through `fetch`, three parameters read | 836.5 (833.8–856.1) | 852.7 (849.2–868.3) | +1.9 % (≈ +16 ns) |
| the same, no parameter read | 675.1 (668.9–683.5) | 583.5 (574.7–598.3) | −13.6 % |
| route Bun matched, `/user/:id`, `getParameter(0)` | 544.1 (531.2–554.0) | 431.7 (426.7–437.0) | −20.7 % |
| route Bun matched, `/a/:x/b/:y`, by index and by name | 624.4 (618.5–634.3) | 575.3 (570.2–588.3) | −7.9 % |
| 404 through `any('/*')`, five unknown paths, 17 routes | 811.4 (804.6–836.1) | 631.4 (625.8–638.1) | −22.2 % |
| wrong-method 404 (`POST`/`DELETE`/`OPTIONS` on the GET-only app) | 530.3 (525.6–545.8) | 221.5 (219.1–234.7) | −58.2 % |
| three `getHeader()` (with the parity check) | 206.7 (203.8–208.9) | 209.8 (206.0–212.3) | +1.5 % (≈ 1 ns per call) |

The function-level numbers of each area are in its write-up. Its "As combined" section gives the
combined-file numbers for that area.

## What the combined file holds

| area | in the combined file | changed in the merge |
| --- | --- | --- |
| 01 URL/path | `getMethod()` switch; `getParameter()` cuts one segment out of the url on a route Bun matched | on the fetch path `getParameter()` slices with the bounds the walk recorded (see 02) |
| 02 route compiler | all five: guards (`collectHandlers`, `reaches`), the walk over the path string, incremental compile (`_compile`, `_touched`), kinds and named static children (`Node`, `childrenFor`, `WIDE`), fewer Bun entries; HEAD without a HEAD route goes to `fetch` | the split on demand in `getParameter()` replaced by bounds recorded in `runHandlers`; `_handle()` answers a method that has no handler anywhere before reading the url |
| 03 lifecycle | kept 1 (stream fields as prototype defaults) and kept 3 (the 404 cloned from one prebuilt `Response`) | **kept 2 (abort signal made lazily) left out**, as decided; the pending path is the base's |
| 04 query/headers | `getQuery(key)` walks the query in place; the address text cached per address; `addressText` in one pass | a cache miss encodes with 07's `arrayBufferOf`; the cache serves `WebSocket.getRemoteAddressAsText()` too |
| 05 response writer | headers appended to the finished `Response` (`_whole`) | — |
| 06 bodies/streaming | `onData` reads a body with a content-length through `arrayBuffer()`; `bytes()` copies with `new Uint8Array(view)` | — |
| 07 WebSockets | `arrayBufferOf` through a reused scratch buffer; `cork(cb)` inside the socket's own message handler; `unsubscribe` from Bun's return value | the address text comes from 04's cache; the comment on `cork` names the Bun behaviour it relies on |
| parity (this merge) | HEAD as the addon (02's `entry.HEAD ??= this._fetch`); `getHeader()` with a key not in lower case, or one that is no header name, returns `''`; `getParameter(number)` converts with `>>> 0` | new cases at the end of `tests/engines.js` |

### Choices between inputs that solve the same thing (measured in the combined file)

1. **Remote address as text.** 04 caches the encoded address per address string. 07 encodes on every call through
   its scratch buffer. The earlier run kept the text of the last address. ns per call, micro, 9 rounds; each column
   is the combined file with that variant in:

   | calls | base | 04 cache (kept; its miss path below) | 07 | earlier run |
   | --- | --- | --- | --- | --- |
   | one v4-mapped address (`::ffff:127.0.0.1`) | 2 454.9 | 333.3 | 1 306.5 | 373.6 |
   | 64 v4-mapped addresses in turn | 2 633.7 | 377.3 | 1 522.1 | 1 515.8 |
   | 4 096 v6 addresses (every call a miss) | 2 040.1 | 1 901.1 | 1 207.5 | 1 238.2 |
   | `WebSocket.getRemoteAddressAsText()`, 4 v4-mapped addresses | 2 480.7 | 281.4 | 1 260.3 | 1 259.6 |

   On a miss the cache now encodes with 07's scratch buffer. Against 04 as written that is −15.3 % on the
   WebSocket call, −5.4 % on 4 096 addresses, −4.1 % on 64 and −3.2 % on IPv4 (`127.0.0.1`); the single
   v4-mapped address is unchanged (+0.2 %).
   Caching the text instead of the bytes was +23.6 % on hits. When every request has a new address, the cache
   costs more than 07's encoder (1 858 against 1 222 ns), but it is still faster than the base.
2. **`getParameter()` on the fetch path.** Four candidates, each the combined file with it in (ns, micro):
   - **02, split on demand:** +21.2 % (one parameter) and +12.2 % (two), against the cut-out walk below.
   - **01, cut-out walk applied to the walked path** (slashes counted from the start): against the base, −8.6 % with
     one parameter, +4.0 % with two, +22.5 % with three.
   - **The earlier run, resume from the last segment found:** −3.6 %, +1.0 %, +14.7 %; without a read +8.6 %.
   - **Kept: `runHandlers` records where each parameter starts and ends** while it descends.
     - The final micro against the base: −12.7 %, −2.6 %, +1.9 %; without a read −13.6 %.
     - The start alone, with the end found by `indexOf`: +5.2 to +6.7 % on three parameters.
     - Recording the end too moved that to +0.3 % without cost elsewhere.
3. **The static-child compare in `runHandlers`.** The kept version is 02's `indexOf` + `startsWith`.
   - A `charCodeAt` loop: +7.9 % on the 404 mix (−6.2 % on three parameters).
   - Slicing the segment once per level: +7.9 % on the 404 mix.
4. **`getQuery(key)`.** 04's kept. The earlier run's version was faster on plain queries: 300.7 against 352.1 ns
   for one key, 470.6 against 641.8 for three. It was slower on encoded ones: 1 001.2 against 894.3. It also
   answers differently from the base for a key with `+` or `%`: `getQuery('a+b')` on `?a+b=1` gives `'1'`, where
   URLSearchParams and the base give `undefined`.
5. **Response headers.** 05's `_whole` kept. Against the earlier run's `Headers` object: `h2` 610.6 against 845.0 ns,
   `h5` 1 197.4 against 1 365.0, `tryEnd` 438.0 against 644.4. The `Headers` object wins only on a streamed response
   (3 150.5 against 3 465.5). The earlier run's preset status (`init-200`) made no difference (610.3 against 610.6)
   and is not in.
6. **`onData`.** 06's kept. The earlier run's version (an extra method set, `BODY_METHODS`) measured the same end to
   end, all three sides in one `benchslot` call, 8 rounds:

   | scenario | base CPU ns/req | 06 (kept) | earlier run |
   | --- | --- | --- | --- |
   | `b06-post` | 29 324 (28 986–30 450) | 26 412 (25 940–31 181) | 26 911 (26 640–28 802) |
   | `app` | 29 082 (27 667–30 085) | 25 791 (25 110–26 208) | 25 897 (25 197–29 372) |

   06's version is kept because it has one condition less.

### The two prices of the route compiler

- **A fallback request that reads a parameter** (02 said +190 ns):
  - micro: −12.7 % (one parameter), −2.6 % (two), +1.9 % (three, ≈ +16 ns);
  - end to end `r02-pair`: −2.1 % CPU per round, within noise.
- **A wrong-method 404** (02 said +13.1 % CPU):
  - micro −58.2 %;
  - end to end `r02-wm`: −6.6 % CPU per round, lower in 8 of 8.

### The `ws.cork(cb)` shortcut, and what happens if Bun changes

Bun calls the WebSocket `message` handler with that socket already corked. 07 verified this: two sends 0.3 ms
apart inside the handler reach the peer in one TCP read, the same two sends in a `setTimeout` in two. uWS's `cork()`
of the socket that holds the cork only runs the callback. So `WebSocket.cork(cb)` of the handler's own socket calls
`cb()` directly; any other socket goes through Bun's `cork`, and clears the shortcut, because corking another socket
uncorks the handler's. The comment in the code says this.

If Bun stops corking during the message handler, `cork(cb)` inside the handler still runs `cb()`, just uncorked.
Every frame is still sent, complete and in order; what is lost is the batching: one write per send instead of one
per handler, so more syscalls and segments. The risk is a slowdown of handlers that send several frames, not a
wrong answer. A check that would catch it: the 07 probe (two sends 0.3 ms apart inside the handler must arrive
in one read).

## Behaviour

### Test suites (step 1)

| | before the first edit | after the last edit |
| --- | --- | --- |
| `runtests bun` | `bun: PASS 82 lines last: All engine tests passed` | `bun: PASS 86 lines last: All engine tests passed` |
| `runtests node` | `node: PASS 130 lines last: All ESM tests passed` | `node: PASS 134 lines last: All ESM tests passed` |

The added lines are the four parity cases at the end of `tests/engines.js`, which run on both engines. Against the
base `bun.js` they fail: HEAD gets 200 from the GET handler, and `getHeader('x one')` throws.

### Old against new, on Bun (step 2)

`server.js` (randomized app from a seed) and `client.js` (raw TCP) of the differential harness:

- Each seed builds an app:
  - 3–24 routes over all methods and `any`, with static, parameter and wildcard segments; repeated names occur;
  - 0–4 `use()`, one sometimes removed again;
  - part of them added after `listen`;
  - in about a third of the seeds, a WebSocket route.
- Handlers:
  - read any of `getUrl`, `getMethod`, `getCaseSensitiveMethod`, `getQuery()`, `getQuery(key)`,
    `getParameter(index|name)`, `getHeader`, `forEach`, the remote and proxied address;
  - yield or pass;
  - answer in one of about 20 ways: `end` with status and headers, `endWithoutBody`, `tryEnd`, `write`, `cork`,
    `close`, later, in a microtask, streamed, `onData`, `collectBody`.
- Requests: 60 % aimed at a route, the rest random. Paths are encoded and odd; queries are odd; bodies run from
  0 bytes to 1.1 MB, with a content-length or chunked. About one request in six is HEAD (9 579 of 60 000).
- Each answer is compared byte for byte (status line, headers in order, body hash, framing), and so is the
  server-side log.

**Volume:**

- 400 seeds;
- **60 000 requests**;
- **248 scripted WebSocket sessions**: open, text and binary, pub/sub, cork, topics, `end`/`close`, the remote
  address.

**Result** on the final file. Every difference is one of the deliberate parity changes; nothing else changed:

| class | requests | note |
| --- | --- | --- |
| HEAD: another handler answers | 285 | a 404 becomes the HEAD route 122, the GET route becomes a 404 56, GET → HEAD route 54, `any` → HEAD route 26, GET → `any` 7, other 20 |
| HEAD: same handler, `content-length` differs | 74 | an earlier `use()` read `getHeader()` with an upper-case key; the would-be body is shorter |
| HEAD: same handler, other | 2 | not looked into further |
| `getHeader()` with a key not in lower case | 716 (non-HEAD) | now `''`, as the addon |
| server-side log | 11 seeds | gone when the seeds run without HEAD requests (`NOHEAD=1`): 0 differences |
| WebSocket sessions | 0 of 248 | |
| client-side race, a reset while the body was sent | 18 | an answer that closes before the request body is sent; timing, not compared |

The HEAD changes match the addon. Of the 361 HEAD requests where old and new differ, **342 get exactly the
addon's answer** (status and the handler that answered, from the addon run of the same seeds). The other 19:

- **15 come from the addon's `getMethod()` bug** (list below):
  - in 11, a `use()` had read `getMethod()`, and the addon then misses the HEAD route;
  - in 4, the route itself read it, so `getCaseSensitiveMethod()` gives `head` and the harness does not write
    the header that marks a HEAD answer.
- **4 are `res.close()`**: the addon answers nothing, the adapter a status line.

A run before the last three edits (same volume; before the parameter bounds and the `getHeader`/`getParameter`
parity) had only the HEAD class: 289 requests, and 12 seeds' logs that were gone with `NOHEAD=1`.

### Addon against adapter (step 3)

The same 400 seeds, the addon on Node 26 against the combined file on Bun:

- **59 550 requests**: 3 seeds timed out on the addon side and are not counted;
- **248 WebSocket sessions**.

A request can be in several classes. The counts are from the final file.

- The **fixed** rows were adapter bugs, fixed in this merge, with cases in `tests/engines.js`.
- The base adapter has every other row as well. Old against new differs only in the fixed rows (step 2), so against
  the base the list is the same plus those rows.

| class | requests | whose | reproduction (addon → adapter) |
| --- | --- | --- | --- |
| HEAD runs the GET handler of a pattern without a HEAD route | 0 (fixed before this run) | **fixed** | `get('/a/:id', h).head('/a/me', h2)`, `HEAD /a/x`: addon 404 → base adapter ran the GET handler → now 404 |
| `getHeader()` with a key not in lower case | 0 (653 before the fix) | **fixed** | `getHeader('X-A')` with `X-A: v` sent: addon `''` → base adapter `'v'` → now `''`; `getHeader('x one')`: addon `''` → base adapter threw → now `''` |
| `getParameter()` with a fractional index | 0 (the harness uses integers) | **fixed** | `/p/:id/:x`, `getParameter(1.5)`: addon the 2nd parameter → base adapter `''` → now the 2nd |
| Bun adds a content-type | 37 859 | Bun | `res.end('x')` with no content-type: addon none → `content-type: text/plain;charset=utf-8` |
| status text | 31 520 | Bun | `writeStatus('200 Fine')`: `200 Fine` → `200 OK`; the default 404: `404 File Not Found` → `404 Not Found` |
| the addon sends a body with HEAD | 8 521 | addon | `head('/h', (res) => res.end('abc'))`, `HEAD /h`: the addon writes `abc` after the headers, which breaks keep-alive |
| framing | 7 801 | Bun | `write()` then `end()` in one handler: chunked → one body with content-length. `endWithoutBody()`: no content-length at all → `Content-Length: 0`. A large `tryEnd` body: content-length → chunked. 204: content-length → none |
| header order | 2 371 | Bun | `writeHeader('x-b',…).writeHeader('etag',…)`: written order → Bun's order, known names case-normalized (`ETag`) |
| 204 with a body | 792 (of 1 830 "body" rows) | addon | `writeStatus('204 No Content').end('x')`: the addon sends `x` with a content-length → no body |
| the addon closes with no answer | 1 697 | Bun, partly not examined | `res.close()` in the handler: the addon closes cleanly with no bytes → the adapter resets the connection (1 192). For HEAD, the adapter sends a status line first (302). In 249 the adapter answers 404; these were not examined |
| duplicate response headers | 1 138, and 1 042 for `content-type` | Bun | `writeHeader('x-a','1').writeHeader('x-a','2')`: two lines → `x-a: 1, 2` (`set-cookie` stays apart) |
| `getMethod()` lowercases in place | 783 status 404 vs 200; 552 `getCaseSensitiveMethod()`; 402 HEAD answered by another handler; 88 another handler answered (every example looked at had this cause) | addon | `use('/*', (res, req) => { req.getMethod(); }).get('/x', h)`, `GET /x`: addon 404 (the method trees are missed after `getMethod()`), adapter 200. After `getMethod()`, `getCaseSensitiveMethod()` gives `get` on the addon, `GET` on the adapter. With `HEAD`, the HEAD route is missed the same way |
| other response header differences | 852 | as above, in the examples looked at | another handler answered, so other headers |
| `Connection: close` in the answer | 769 | Bun | Bun answers some requests that carried `Connection: close` with that header; the addon never does |
| `forEach()` | 355 | Bun | a request header sent twice, or in another order: the addon gives them as sent → Bun's `Headers`: sorted, duplicates joined with `, ` |
| `getHeader()` of a header sent twice | 64 | Bun | `X-A: 1`, `X-A: second`: `'1'` → `'1, second'` |
| `getQuery(key)` / `getQuery()` | 168 / 23 | addon | `?q=a%20b&x%20y=3&a+b=4&b=%zz`. `getQuery('x y')`: `undefined` → `'3'` (the addon matches names undecoded). `getQuery('a+b')`: `'4'` → `undefined`. `getQuery('b')`: `'s'` → `'%zz'` (the addon decodes a bad escape to garbage). `getQuery()` after them: the addon returns the query with the decoded values written in, and NUL bytes → the raw query |
| no answer, reset | 37 addon / 31 adapter, plus 11 EPIPE | timing | an answer that closes the connection while the client still sends the body |
| WebSocket remote address | 113 sessions | addon | `ws.getRemoteAddressAsText()` in `open` or later: the addon gives an empty text, on `::` and on `127.0.0.1`; the adapter gives `127.0.0.1` or the v4-mapped form |
| the empty topic | 113 sessions | Bun | `ws.subscribe('')`, `isSubscribed('')`, `unsubscribe('')`, `publish('', m)`: the addon handles `''` as a topic → Bun throws "… requires a non-empty topic name" (an uncaught error in the log; the session goes on without that step) |
| close reason of a dropped WebSocket | 113 sessions | Bun | the client drops the TCP connection: close handler `1006 "Received TCP FIN before WebSocket close frame"` → `1006 ""` |
| `onAborted` in the log | 37 seeds | not examined | `onAborted` reported on the adapter only |
| upgrade answered differently, or closed during the handshake | 9 sessions | not examined | 404 on one side and an open socket on the other, or a socket closed early |

Not fixed, and why:

- **Inherent to Bun's `Response`/`Headers`** (content-type, status text, framing, header order and joining,
  `Connection`, `forEach`, duplicate request headers, `close()`, the empty topic, the 1006 reason). Matching these
  would mean writing the HTTP answer ourselves instead of returning a `Response`.
- **Addon bugs** (body with HEAD and 204, `getMethod()` in place, `getQuery` in place, the WebSocket address). The
  adapter's answer is the correct one; these belong in the addon (C++), outside this task.

## Risks, and what was not verified

- **`bounds`** is module state. It is valid while the handlers of the request it was recorded for run synchronously,
  and that is the only time `getParameter()` can be called: afterwards `_live()` throws, as on the addon.
  - A handler that synchronously dispatches another request into the same app (calling `app._fetch` itself) would
    overwrite it. No public API does that.
- **The address cache** holds at most 1 024 addresses and is then cleared. With more distinct clients than that, a
  request pays a miss (1.9 µs, still below the base's 2.0 µs).
- **`ws.cork(cb)`** relies on Bun corking during the message handler (above).
- **The `getHeader()` parity** costs ≈ 1 ns per call (a lower-case check and a `try`). An app that read headers
  with upper-case keys worked on Bun only; it now reads `''` there too, as it always did on Node.
- **Not verified:**
  - other Bun versions than 1.4.5;
  - arm64 and macOS (the file is plain JS);
  - HTTPS (`SSLApp`);
  - the cause of the `onAborted` log class above.

## Appendix: harness (scratch files were removed)

```c
// lg http|ws <port> <conns> <depth> <warm_s> <secs> <reqfile | text:64 | binary:64> <server pid>
// HTTP: the '\0'-separated raw requests of reqfile in rotation, <depth> in flight per connection; an answer is counted
// at each "HTTP/1.1 " and the next requests go out in one write. WS: upgrade by hand, masked frames, an echo is counted
// by its size. Prints answers/s and Δ(utime+stime of /proc/<pid>/stat)/answers over the window after <warm_s>.
```

```sh
# ab.sh <rounds> <scenario> <bun.js>... (run for up to four scenarios inside one benchslot call)
for r in $(seq 1 $rounds); do            # order turns every round: ABBA...
  for i in $order; do
    taskset -c $BENCH_SERVER_CPU bun perf.js serve ${files[$i]} $sc $port & pid=$!
    taskset -c $BENCH_CLIENT_CPU lg $mode $port $conns $depth 1.5 3 $arg $pid
    kill $pid; wait $pid
  done
done
```

The `perf.js` scenarios are the handlers in the end-to-end table, written as one-liners on `uWS.App()`, for example:

```js
'r02-wm': { app: (app) => app.get('/user/:id', ok).get('/user/me', ok),
  reqs: [R('POST', '/user/me', undefined, {}), R('DELETE', '/user/123', undefined, {}), R('OPTIONS', '/user/me', undefined, {})] },
'ws-cork': { lg: 'ws 16 16 text:64', app: (app) => app.ws('/*', { message(ws, m, isBinary) { ws.cork(() => ws.send(m, isBinary)); } }) },
```

The micro-benchmark loads a file the way the write-ups do:

```js
const src = fs.readFileSync(file, 'utf8') + '\nmodule.exports.__ = { HttpRequest, HttpResponse, TemplatedApp, WebSocket };';
const m = { exports: {} };
new Function('module', 'exports', 'require', src)(m, m.exports, require);
// e.g. 'fetch-wm': app.get('/user/:id', ok).get('/user/me', ok); then app._fetch({ method: 'POST', url, headers }, null)
```
