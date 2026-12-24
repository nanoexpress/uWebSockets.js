# Batch 3

Start: batch 2. All nine branches named for it are in, or were left out for the reason below.
Files: `src/` (whole), `change.patch` (src, docs, against `perf/integration`), `submodule.patch` (uWebSockets/src, the same),
`dist/` (clang addons for Node 22, 24, 26 and the scripts). `build.c` is that of `perf/integration` again, see "Hidden symbols".
The date in `READY` is that of the final state. It was renewed twice: 11:58 (`src/bun.js`, `req.ip`) and 14:04 (`src/AppWrapper.h`, the memory error below).

## A memory error of batches 1 and 2 (fixed here; not in `perf/integration`)

When a request with others behind it in the same read was upgraded in its handler (`upgradeRaw()`, as `http.createServer(app)` does to hand a connection to node:http),
`callFollowedHandler()` of batch 1 asked the old place of the socket whether it is closed, after the socket had moved and its memory was freed. Clients choose what
they pipeline, so they can reach it. Node 24 and 26 only. **Do not ship batch 1 or 2 without it.** The complete ASan run found it in `express/take-over` and
`express/take-over-random`; both pass under ASan now.

## What was taken

| branch | taken | dropped, and why |
| --- | --- | --- |
| req-construction-opus | the header string in one form (8 bytes of capitals per name, the lines in one copy), `getHeaderList()` in the addon for `rawHeaders` and the lists, the method as an argument, a POST without a body asks for no headers, `res.type()` | - |
| request-data-sonnet | 100-continue in any case and in a list (submodule) | its look for Expect: one combined form in `unexpected()` |
| addon-answer-sonnet | `send(Buffer)` and its type on the way of a text (`typeBody()`, `endWhole()`) | - |
| events-finish-opus | whole; it replaces the parts of events-finish-sonnet it has as well | - |
| res-construction-opus | up to 8 alternating values of a header are kept (`Step`); numbers, cookies and further values of a name as own values on Bun | its `GivenLines`: batch 2's `respondWithFields()` was extended instead |
| socket-object-opus | trust of a socket's address kept with the socket, `X-Forwarded-For` without a second list, `req.headers` on Bun by `toJSON()` | `getBunAddress()`: one method is enough, `requestIP` of batch 2 |
| fast-api-sonnet | - | its check of an own `headers` accessor (757 instructions; `Object.hasOwn` of socket-object-opus 220) |
| http-server-front-sonnet | - | its `unexpected()`: the combined form |
| http-server-front-opus | - | its second format of the capitals; `isDeferred` came with batch 2, the late tag with batch 1 |

## Hidden symbols in `build.c`: left out

With the flags in the build script raw uWS takes 23 to 45 instructions more per request with clang, the compiler `build.c` uses on Linux, and the layer gains nothing
(3 rounds, Node 26, with → without: text 5,940 → 5,917, router 7,059 → 7,029, write 8,874 → 8,841). So the change of batch 2 is taken back.

## The two loose ends of batch 2

`cookies` and `router` on Node 26 are no dearer than in batch 1. 7 rounds each, taken one after the other: `cookies` 24,265 (batch 1) and 22,750 (now), `router` 15,329 and 14,948.
The layer's figures fall into two groups some 400 apart from launch to launch, so a median of few rounds jumps between them. I did not find out what the two groups are.

## Behaviour that changes

- The memory error above.
- `Expect: 100-Continue` and `Expect: foo, 100-continue` get their `100 Continue`, as from node:http; Expect of an HTTP/1.0 request is ignored, as there.
- On Bun the names in `req.headers` come in another order: those Bun knows first, then the others as they came. Before they were sorted. Neither is the order of arrival.
- From events-finish-opus, as in Node: `writableLength` counts what waits, `writableNeedDrain` is false once the response has ended, `'finish'` waits for what uWS
  still holds of a chunked body, and when the client leaves, the callbacks of all writes get `ECANCELED`, not only that of `end()`.

## Cases the branches promised, instructions per response, medians of 3 starts, batch 2 → 3

| case | Node 26 | Bun |
| --- | ---: | ---: |
| `req.rawHeaders` | 69,227 → 22,557 | 27,537 → 27,578 |
| POST without a body | 12,767 → 10,093 | 23,552 → 23,861 |
| `ip`, `protocol`, `hostname`, `ips`, `secure` behind a proxy | 30,360 → 21,894 | 43,463 → 40,486 |
| `req.ip` behind a proxy | 17,079 → 15,406 | 30,784 → 30,984 |
| `req.ips` behind a proxy | 19,482 → 16,158 | 30,917 → 30,894 |
| a header with a number | 11,598 → 11,355 | 29,173 → 25,271 |
| a cookie | 13,339 → 13,190 | 31,251 → 27,175 |
| `req.headers` | 12,312 → 12,309 | 25,844 → 24,482 |
| redirect to one of 5 | 18,620 → 18,166 | 28,051 → 28,328 |
| `X-Request-Id` | 12,100 → 11,845 | 26,054 → 26,431 |
| one of 3 values | 10,713 → 10,391 | 24,691 → 24,746 |
| `send(Buffer)` | 10,521 → 10,058 | 23,265 → 23,552 |
| `type('html').send()` | 9,688 → 10,316 (both runs 9,500 to 10,400) | 23,904 → 23,299 |
| 16 pipelined requests | 7,985 → 7,746 | - |

`X-Request-Id`, alternating values and redirect gain little or nothing on Bun against batch 2, whose heads by list had that already.

JSON POST behind some 225 routes, 500 connections, 2 launches: Node 26 46,154 → 45,548, Node 24 48,254 → 47,304, Node 22 49,396 → 48,549; `/id/1?name=bun`
32,730 → 32,947, `/` 27,673 → 27,541. Mounted applications: `/m5/7` 40,733 → 40,842 on Node 26, 29,290 → 29,378 on Node 22, 34,990 → 34,246 on Bun; the others as before.
These, and all rows but `req.ip`, `req.ips` and pipelining, are from the state before 14:04, JSON POST and the mounted applications on Node 22 and Bun also from addons with hidden symbols.

## Instructions per request, `benchmark/express`, clang addons, a new server for each round, median (min–max)

Batch 2: 5 rounds on Node 26, else 3. Batch 3: the same, with the addons of 11:58; on Node 26 `text`, `json`, `router` and `post-json` were counted again after 14:04,
and all lie within the ranges here.

### Node 26

| scenario | raw, batch 2 | raw, batch 3 | layer, batch 2 | layer, batch 3 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 5,898 (5,895–5,911) | 5,904 (5,899–5,909) | 9,547 (9,413–9,916) | 9,436 (9,314–9,723) | 3,649 | 3,531 |
| json | 7,848 (7,839–7,854) | 7,851 (7,849–7,861) | 11,726 (11,244–11,742) | 11,648 (11,126–11,734) | 3,878 | 3,797 |
| params | 7,799 (7,794–7,804) | 7,806 (7,802–7,809) | 11,843 (11,718–12,191) | 12,170 (11,799–12,205) | 4,044 | 4,364 |
| query | 9,129 (9,118–9,136) | 9,132 (9,121–9,139) | 17,755 (17,648–17,861) | 17,809 (17,737–17,840) | 8,626 | 8,678 |
| headers | 12,793 (12,774–12,817) | 12,801 (12,773–12,829) | 16,429 (16,296–16,933) | 16,694 (16,190–16,831) | 3,636 | 3,892 |
| middleware | 5,899 (5,894–5,910) | 5,905 (5,897–5,907) | 11,821 (11,435–11,993) | 11,347 (11,184–11,757) | 5,922 | 5,442 |
| router | 7,022 (7,015–7,023) | 7,028 (7,024–7,040) | 15,007 (15,005–15,023) | 14,950 (14,938–14,956) | 7,985 | 7,922 |
| cookies | 10,212 (10,203–10,222) | 10,218 (10,211–10,221) | 23,152 (22,870–24,175) | 22,743 (22,725–22,749) | 12,940 | 12,525 |
| post-json | 24,091 (23,956–24,397) | 24,370 (24,164–24,511) | 27,326 (26,505–31,814) | 26,602 (25,804–26,688) | 3,235 | 2,232 |
| write | 8,842 (8,830–8,846) | 8,845 (8,837–8,847) | 13,397 (13,290–13,854) | 13,244 (13,098–13,339) | 4,555 | 4,399 |
| not-found | 11,438 (11,430–11,447) | 11,444 (11,437–11,456) | 11,990 (11,584–12,077) | 11,608 (11,410–11,965) | 552 | 164 |
| conditional | 15,986 (15,979–15,995) | 16,023 (15,976–16,033) | 18,349 (18,222–18,882) | 18,311 (18,221–18,902) | 2,363 | 2,288 |

### Bun 1.5.0

| scenario | raw, batch 2 | raw, batch 3 | layer, batch 2 | layer, batch 3 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 11,370 (11,364–11,484) | 11,356 (11,338–11,417) | 21,691 (21,474–21,870) | 21,708 (21,478–22,026) | 10,321 | 10,352 |
| json | 13,354 (13,352–13,383) | 13,335 (13,327–13,385) | 23,929 (23,698–24,054) | 24,011 (23,902–24,044) | 10,575 | 10,676 |
| params | 17,555 (17,419–17,663) | 17,419 (17,417–17,453) | 24,948 (24,390–25,331) | 24,107 (23,918–24,135) | 7,393 | 6,688 |
| query | 18,677 (18,634–18,746) | 18,692 (18,632–18,713) | 29,890 (29,588–30,568) | 29,347 (29,274–29,695) | 11,213 | 10,655 |
| headers | 20,647 (20,511–20,683) | 20,504 (20,475–20,703) | 30,155 (30,122–30,184) | 30,324 (30,151–30,324) | 9,508 | 9,820 |
| middleware | 11,404 (11,370–11,417) | 11,389 (11,355–11,417) | 24,199 (23,936–24,358) | 23,814 (23,704–23,908) | 12,795 | 12,425 |
| router | 16,745 (16,707–16,778) | 16,810 (16,786–16,845) | 28,628 (28,589–29,120) | 28,361 (28,340–28,753) | 11,883 | 11,551 |
| cookies | 18,300 (18,299–18,304) | 18,296 (18,216–18,335) | 38,976 (38,901–39,219) | 33,374 (33,367–33,580) | 20,676 | 15,078 |
| post-json | 29,887 (29,877–29,896) | 29,956 (29,923–29,982) | 47,335 (47,097–47,451) | 52,500 (50,296–52,592) | 17,448 | 22,545 |
| write | 23,993 (23,891–24,070) | 24,021 (23,963–24,055) | 32,255 (32,083–32,446) | 32,080 (32,020–32,330) | 8,262 | 8,059 |
| not-found | 19,227 (19,174–19,256) | 19,228 (19,198–19,258) | 23,808 (23,742–23,852) | 22,574 (22,505–22,721) | 4,581 | 3,346 |
| conditional | 21,512 (21,443–21,536) | 21,490 (21,430–21,542) | 28,647 (28,575–28,877) | 28,862 (28,821–28,975) | 7,135 | 7,372 |

### Node 24

| scenario | raw, batch 2 | raw, batch 3 | layer, batch 2 | layer, batch 3 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6,553 (6,552–6,555) | 6,554 (6,552–6,559) | 10,088 (10,064–10,349) | 9,926 (9,910–9,929) | 3,535 | 3,372 |
| json | 10,787 (10,784–10,794) | 10,796 (10,793–10,802) | 14,203 (14,150–14,455) | 14,182 (14,097–14,195) | 3,415 | 3,386 |
| router | 8,161 (8,158–8,166) | 8,167 (8,165–8,172) | 16,035 (16,033–16,053) | 15,988 (15,988–15,999) | 7,874 | 7,821 |
| post-json | 25,809 (25,806–25,852) | 25,760 (25,745–25,840) | 29,060 (28,437–29,145) | 28,322 (27,718–28,415) | 3,251 | 2,563 |

### Node 22

| scenario | raw, batch 2 | raw, batch 3 | layer, batch 2 | layer, batch 3 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6,928 (6,925–6,942) | 6,943 (6,942–6,952) | 10,546 (10,546–10,566) | 10,372 (10,359–10,378) | 3,618 | 3,429 |
| json | 10,985 (10,970–11,032) | 10,979 (10,976–11,033) | 14,438 (14,426–14,444) | 14,439 (14,428–14,534) | 3,453 | 3,459 |
| router | 8,537 (8,518–8,566) | 8,535 (8,512–8,568) | 16,555 (16,547–16,564) | 16,506 (16,506–16,515) | 8,018 | 7,971 |
| post-json | 26,284 (26,247–26,577) | 26,308 (26,272–26,515) | 29,366 (29,329–29,398) | 28,680 (28,676–29,026) | 3,082 | 2,372 |

Bun's table is from before the change of `req.ip` at 11:58. `post-json` on Bun is not decided by it: the figure swings with the load of the machine. Taken in turns, 4 rounds each,
batch 2 gave 47,601 and 70,552, batch 3 gave 106,055 and 47,491; with 150,000 to 450,000 requests, 7 starts, both take 48,700 to 49,000. `headers` in the same turns:
30,024 and 30,995 against 30,469 and 30,401.

## Tests, compared with `perf/integration`

After 11:58 only two things changed: `req.ip` on Bun and the memory error in `AppWrapper.h` (Node 24 and 26). All files ran on Node 26 and Bun before those; after
14:04 the core files, the comparisons with Express and all that upgrade or pipeline ran again on each engine.

- **Node 26**: fails as on the base: `connect.js` (the sandbox refuses its Unix socket), `express/supertest`, `express/connection-random` ("the port of another", some 30 of 3,750).
- **Node 24 and 22**, core files and comparisons: only `connection-random` fails, as on the base.
- **Bun**: the same files fail as on the base, with the same counts (compat 213 of 326, take-over 81, lifecycle 19, conditional-random 168). `flow.js` fails 2 or 3 of 53,
  here and on the base: the third is a time limit of `setStall()`. `api.js` failed once while five runs shared its fixed port, and passes alone.
- **ASan and UBSan**, Node 26, 60 test files, all but the memory error above without a report. After the fix 26 of them ran again, those with upgrades and pipelining
  among them: no report. Without a report but failing under ASan: the three of Node 26 above, and `json`, `json-growth` and `security`, on their time limits.
- Random comparisons with batch 2, nothing different: routers and mounted applications, 12,000 requests on each engine; header calls, 8,000 on Node 26 and on Bun;
  pipelined requests with odd headers, 1,500 connections on Node 26 and Bun, 700 on Node 24 and 22 (the order of names on Bun left aside). Only the pipelined ones on Node 26 were repeated after 14:04.
- The 360 cases of closing responses: no crash on Node 22, 24, 26.
- Bun's templates, with cookies, further values, numbers and alternating values added to the check: 26,266 answers with 3,045 thrown in between, none with a value, name or tag of
  another. (The 219 the script calls bad are the known case, a UTF-8 head sent by `end(string)`, also in `perf/integration`.) A second check of the tags: 6,000 answers, none wrong.
- Both patches applied to a clean copy give exactly this tree.

## Open

- `Expect: 100-continue;x=1` gets no `100 Continue`, node:http sends one. The 417 has no chunked end as node:http's has. Both were so before.
- What the two groups of the layer's instruction counts on Node 26 are.
- The write-ups of the branches are not in the patch.
