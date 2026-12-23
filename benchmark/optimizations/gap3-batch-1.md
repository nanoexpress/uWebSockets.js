# Batch 1

Start: `perf/integration`. All ten branches are in; two solutions of one problem were left out where they met (below).
Files: `src/` (whole), `change.patch` (src, against the start), `submodule.patch` (uWebSockets/src, against its
`perf/integration`), `dist/` (clang addons for Node 22, 24, 26 and the scripts).

## What was taken

| branch | taken | dropped, and why |
| --- | --- | --- |
| get-json-sonnet | nothing of its own | its loop in `_writeHead()` (bun.js): get-json-opus copies the kept lines with `slice()` and also spares the append of the tag |
| get-text-sonnet | `getFullUrl()` in one cut (bun.js) | its loop in `_writeHead()`: as above |
| instruction-cache-sonnet | `advance()` as one function (router.js) | - |
| gc-pressure-sonnet | `headerLines()` without `split()` (bun.js) | - |
| hidden-classes-sonnet | the symbol that keeps applications in fast mode | - |
| pipelining-opus | all: one string of headers and one round of ticks for a read, answers before a destroy() are sent | its call of `joinedHeaders()`: the shared string is now that of get-json-opus |
| pipelining-sonnet | all: a request behind an overflow of the cork buffer is corked again | - |
| many-connections-sonnet | address text by hand (AsyncSocket.h), `formatAddress()` | its `filter(handler, true)`: see the next |
| new-connections-sonnet | all: `filter(handler, wants)`, `asMade()` for a server of node:http | - |
| get-json-opus | all: header lines in one piece, tag made again when asked for, `isPowered()`, `_events`, `res.json()`, tagged `Response` template on Bun | - |

`filter()` has one signature: `filter(handler, wants)`. A handler with a `wants` does not keep `res`, so nothing is kept of it for the
connection (what many-connections-sonnet had a second meaning of the argument for).
The IPv6 text writes each group at its place; `std::to_chars` became three lines, as gcc warned about every use of it.

## Instructions per request, `benchmark/express`, clang addons on both sides, a new server for each of 3 rounds, median (min-max)

### Node 26

| scenario | raw, base | raw, now | layer, base | layer, now | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 5860 (5858-5860) | 5890 (5888-5893) | 10352 (10273-10726) | 10252 (9825-10260) | 4492 | 4362 |
| json | 7810 (7809-7811) | 7839 (7837-7840) | 12080 (12051-12592) | 11605 (11507-11978) | 4270 | 3766 |
| params | 7765 (7764-7766) | 7792 (7791-7799) | 12718 (12717-12728) | 12142 (12085-12539) | 4953 | 4350 |
| query | 9087 (9085-9088) | 9115 (9114-9115) | 18601 (18583-18688) | 18080 (18030-18135) | 9514 | 8965 |
| headers | 12748 (12620-12774) | 12804 (12772-12808) | 17168 (17121-17179) | 16619 (16529-16683) | 4420 | 3815 |
| middleware | 5865 (5861-5867) | 5887 (5887-5888) | 11897 (11847-12216) | 11547 (11470-11943) | 6032 | 5660 |
| router | 6988 (6987-7005) | 7015 (7015-7016) | 15564 (15536-15572) | 14962 (14959-14972) | 8576 | 7947 |
| cookies | 10177 (10175-10178) | 10206 (10201-10212) | 23370 (23335-23468) | 22741 (22693-22816) | 13193 | 12535 |
| post-json | 24049 (23927-24319) | 24195 (24121-24276) | 27740 (26951-27833) | 27273 (26504-27291) | 3691 | 3078 |
| write | 8820 (8810-8830) | 8842 (8837-8849) | 13965 (13957-13982) | 13641 (13554-13650) | 5145 | 4799 |
| not-found | 11394 (11392-11394) | 11421 (11419-11425) | 11915 (11914-12202) | 11926 (11642-11998) | 521 | 505 |
| conditional | 15958 (15958-15962) | 15994 (15988-15998) | 18996 (18908-19002) | 18547 (18542-18553) | 3038 | 2553 |

### Bun 1.5.0

| scenario | raw, base | raw, now | layer, base | layer, now | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 11265 (11241-11278) | 11258 (11229-11261) | 23877 (23821-23890) | 23011 (22840-23338) | 12612 | 11753 |
| json | 13225 (13205-13241) | 13200 (13198-13212) | 26160 (26134-26164) | 25067 (25018-25126) | 12935 | 11867 |
| params | 17332 (17313-17398) | 17357 (17352-17376) | 26323 (26206-26400) | 25257 (25155-25397) | 8991 | 7900 |
| query | 18535 (18494-18548) | 18557 (18538-18558) | 31796 (31742-31823) | 30782 (30391-30935) | 13261 | 12225 |
| headers | 20441 (20437-20466) | 20444 (20425-20478) | 43435 (43414-43487) | 40246 (40136-40458) | 22994 | 19802 |
| middleware | 11287 (11284-11294) | 11292 (11283-11303) | 25800 (25717-25810) | 24751 (24697-24912) | 14513 | 13459 |
| router | 16617 (16614-16655) | 16611 (16590-16657) | 30928 (30619-30928) | 29466 (29311-29468) | 14311 | 12855 |
| cookies | 18197 (18187-18237) | 18231 (18209-18249) | 42138 (41985-42168) | 39751 (39623-39878) | 23941 | 21520 |
| post-json | 29816 (29771-29862) | 29823 (29801-29832) | 48769 (48769-48797) | 47895 (47818-47939) | 18953 | 18072 |
| write | 23934 (23881-23952) | 23888 (23874-23913) | 33897 (33733-33980) | 33234 (33179-33242) | 9963 | 9346 |
| not-found | 19129 (19108-19157) | 19137 (19121-19191) | 26409 (26323-26422) | 25437 (25436-25506) | 7280 | 6300 |
| conditional | 21486 (21444-21497) | 21444 (21442-21462) | 30481 (30396-30679) | 29821 (29794-29871) | 8995 | 8377 |

### Node 24

| scenario | raw, base | raw, now | layer, base | layer, now | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6524 (6518-6529) | 6542 (6534-6551) | 10956 (10954-10976) | 10434 (10413-10436) | 4432 | 3892 |
| json | 10760 (10759-10762) | 10786 (10781-10787) | 15054 (14928-15057) | 14450 (14441-14471) | 4294 | 3664 |
| router | 8126 (8124-8130) | 8159 (8153-8160) | 16556 (16516-16619) | 15997 (15977-16026) | 8430 | 7838 |
| post-json | 25800 (25699-25882) | 25730 (25702-25812) | 29483 (28889-29545) | 29011 (28302-29022) | 3683 | 3281 |

### Node 22

| scenario | raw, base | raw, now | layer, base | layer, now | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6885 (6885-6909) | 6925 (6914-6956) | 11346 (11345-11347) | 10837 (10837-10882) | 4461 | 3912 |
| json | 10938 (10935-10990) | 10967 (10963-11021) | 15161 (15161-15164) | 14675 (14672-14675) | 4223 | 3708 |
| router | 8485 (8482-8527) | 8515 (8513-8547) | 16958 (16899-16982) | 16435 (16408-16519) | 8473 | 7920 |
| post-json | 26326 (26216-26549) | 26282 (26272-26523) | 29702 (29611-29718) | 29410 (29296-29419) | 3376 | 3128 |

### Node 26 with 7 starts

| scenario | raw, base | raw, now | layer, base | layer, now |
| --- | ---: | ---: | ---: | ---: |
| text | 5,864 | 5,895 | 10,398 (10,263-10,710) | 10,231 (9,797-10,288) |
| not-found | 11,404 | 11,434 | 11,918 (11,781-12,269) | 11,642 (11,564-12,014) |
| conditional | 15,966 | 15,993 | 19,000 (18,897-19,015) | 18,643 (18,530-19,189) |

`text` falls into two groups by the turn of the subjects (which server idled before its window). In like turns it is
10,285 → 9,811 (3 starts) and 10,544 → 10,260 (4 starts); under one steady load, 8 starts each, the mean falls by about 500.

### What the 12 scenarios do not show (Node 26, own servers and client under `instr`, instructions per response)

| case | base | now | starts |
| --- | ---: | ---: | ---: |
| 16 pipelined, text | 10,066 (9,522-10,738) | 8,436 (8,069-8,589) | 5 |
| 16 pipelined, `res.write()` | 18,061 (17,625-18,203) | 16,382 (16,056-16,802) | 5 |
| one request a connection, `app.listen()` | 20,449 (20,002-21,279) | 16,580 (16,153-16,730) | 3 |
| one request a connection, `http.createServer(app)` | 37,392 (35,772-37,670) | 30,582 (30,151-31,281) | 3 |
| one request a connection that reads `req.ip` | 50,381 (49,217-50,489) | 33,573 (32,242-34,420) | 3 |
| the second application of a process | 11,424 (11,415-12,280) | 10,729 (10,555-10,896) | 3 |

Raw uWS, one request a connection: 10,167 (9,936-10,800) and 10,871 (10,060-10,923), ranges overlap; pipelined text the same.
CPU times taken on the loaded machine spread too much to say anything and are left out.

## Against what the branches promised

- `json` -475 on Node 26, -604 on 24, -486 on 22 (get-json-opus: 580 to 600), -1,093 on Bun (1,270).
- `headers` on Bun -3,189 (gc-pressure-sonnet alone: 2,400).
- New connections -3,870 (3,700 to 4,500), a taken-over server -6,800 (6,400), `req.ip` -16,800 (13,800), pipelining text -1,630 (1,330).
- The second application has fast properties again (checked with `%HasFastProperties`); its gain here is 700, the branch had 1,460 on another application.
- The instruction cache misses of `middleware` (instruction-cache-sonnet) and memory per connection were not measured again.

## Tests, compared with `.tools/base`

The Express comparisons (and compression, file-cache, large-bodies, which fail on both with our defaults) ran in copies with Express's defaults on both sides; the test files were gcc builds on Node 26, clang builds on 24, 22 and Bun.

- **Node 26**, all 60 files `runfiles` can run: the same result as the base. `express/connection-random` fails on both ("the port of
  another", 30 wrong before, 26 now). `express/tracing` failed once ("OpenTelemetry over https"): it is flaky under load, 2 of 15 runs
  now, 4 of 15 on the base. `connect.js` needs a Unix socket, which the sandbox refuses: passes on both outside it.
- **Node 24 and 22**, the core files (api, headers-random, lifecycle, body-after-head, connection-random and the eight comparisons): the same as
  the base. `connection-random` ends with an error on both. There is no test file named pipelining.
- **Bun**, all files: 25 fail on both sides, the same ones, with the same output but for ports, times and the order of workers. Single
  differences: `flow` failed one time limit over TLS on the base only; the first run of `take-over` had 88 cases different on the merge, 81 on
  the base, the seven more all about `process.exit()`; three further runs of each gave 81 on both.

Own checks, start against merge:

- 6,000 connections on Node 26 and 1,500 on Bun with random requests (up to 16 pipelined, odd headers, bodies, reads cut anywhere, late answers,
  big answers, redirects, errors): the same bytes, but for the date, and the same late looks at headers. Requests that destroy their
  socket are left out there: that is the fix of pipelining-opus (answers before it arrive now).
- ASan and UBSan, Node 26, no report: 3,600 such connections with destroyed sockets, and 6,400 that open and close under changing
  `connection` listeners, `maxConnections`, `closeIdleConnections()` and `closeAllConnections()`, on both kinds of server.
- Bun: with 900 `new Response()` made to throw, none of 6,000 later answers had a line of another, and each tag was that of its own body.

## Open

- **Raw uWS on Node takes some 20 to 40 instructions more in most scenarios (text 5,864 → 5,895, under 0.7 %)**, more than its spread of about 5.
  The cause is not found. A cached pointer in the place of `canCork()` of pipelining-sonnet did not change it. Not on Bun.
- On Bun the last tag stays in the template `Response` until the next answer writes its own (get-json-opus); no answer gets it.
- The write-ups of the branches (`benchmark/optimizations/gap3-*.md`) are not in the patch: several have the same file name.
- `tests/express/lib/plain-query.js` differs between `perf/integration-base` and `perf/integration`; as told, only `src` and `docs`
  were brought over, so both sides ran with the older one.
- Requests per second and CPU time: for the lead.
