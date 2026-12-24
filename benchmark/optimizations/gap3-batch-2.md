# Batch 2

Start: batch 1. All branches named for it are in, or were left out for the reason below.
Files: `src/` (whole), `change.patch` (src, build.c, against `perf/integration`), `submodule.patch` (uWebSockets/src, the same),
`dist/` (clang addons for Node 22, 24, 26 and the scripts). Both patches applied to a clean copy give this tree.
The state refreshed on 24 December at 07:05 is the final one and the one tested below; nothing has changed since.

## What was taken

| branch | taken | dropped, and why |
| --- | --- | --- |
| get-text-opus | a new request whose first matching route has one handler goes to it without a walk (`answerFirst()`, router.js); changed, see "JSON POST" | - |
| hidden-classes-opus | a mounted application that has nothing for a request is passed by; on Node 22 a request gets its late properties before the prototype changes; extended, see "Mounted applications" | - |
| instruction-cache-opus | hidden symbols and `--exclude-libs` (build.c) | its `advance()`: the same as batch 1's |
| new-connections-opus | `closeIdleConnections(port, true)` in place of a set of sockets in JavaScript, addresses as text, `_events` as a literal, one constructor for the sockets of a server | its `isWanted`, `isPlain`, `_hasListeners()`: batch 1 has the same as `wants`, `asMade()`, `_count()` |
| many-connections-opus | one close handler for all connections, rare fields of a socket on its prototype, the PROXY parser only where used | its `filter(.., true)`: batch 1's `wants` |
| gc-pressure-opus | heads on Bun by list: `respondWithFields()`, `linesOfFields()`, templates per status (at most 16) | `headLines()`: batch 1's `expressHeaders()`; `_fieldsRead` for `req.get()`: `bunField()` of socket-object-sonnet; `_endKept`, `setOwn`, `_own`: the pairs are always copied |
| req-construction-sonnet | an application's own accessor `aborted` is left alone | the class field; its `getFullUrl()` and query parser came with batch 1 |
| res-construction-sonnet | `aborted` by `defineProperty`, `isUntouched()` on Bun, own values in `setHeader()` | its loops: replaced by the lists above |
| events-finish-sonnet | both fixes | - |
| socket-object-sonnet | `req.ip` and the socket's address on Bun without a socket object | - |

## JSON POST on Node: the loss of 8 %, its cause and the change

It was in the scripts, not in the addon (halves swapped), and it was no cache effect: 49,000 → 71,500 instructions per request.
`POST /json` has two handlers, `express.json()` and its own, and stands behind some 200 routes, half of them with patterns that the path must be
tested against. `answersFirst()` of get-text-opus tested them all, found the route, could not call it at once because of the two
handlers, and gave up: the walk then tested them all again. Now it is `answerFirst()` and returns how many layers are ruled out, and the
walk starts there. The fast way for one handler stays.

| Node 26, 500 connections, both servers on one core | launches | instructions, batch 1 → 2 | CPU time | requests/s |
| --- | ---: | ---: | ---: | ---: |
| JSON POST, before the change | 8 | 49,128 → 71,271 | x1.15 | x0.87 |
| JSON POST | 8 | 49,201 → 45,986 | x1.01 | x1.00 |
| `/id/1?name=bun` | 8 | 36,673 → 33,071 | x0.96 | x1.05 |
| `/` | 8 | 31,671 → 27,438 | x0.84 | x1.15 |
| JSON POST, Node 24 | 5 | 51,725 → 48,358 | x0.95 | x1.06 |
| JSON POST, Node 22 | 5 | 52,196 → 49,139 | x0.96 | x1.04 |

The same run on Bun gave no result and was not repeated. CPU time and requests/s are from a loaded machine; the lead's figures count.

## Mounted applications

hidden-classes-opus passed an application by only if its index could tell the layers apart. With one route each it never could, and
Node 22 then took **twice** the instructions of batch 1. Now the paths are tested as well (`mayMatch()`), and an application with
`x-powered-by` on is passed by too, its header set. Instructions per response, six mounted applications, medians of 3 starts:

| request | Node 26 | Node 22 | Bun |
| --- | ---: | ---: | ---: |
| `/m5/7`, found in the last | 228,475 → 40,442 | 118,971 → 29,292 | 62,547 → 35,448 |
| `/q?a=1`, found in the fifth | 195,774 → 45,217 | 311,592 → 33,936 | 64,459 → 39,525 |
| `/m5/7`, all with `x-powered-by` | 230,736 → 42,247 | 123,282 → 30,878 | 63,679 → 36,446 |

## A crash that a client could cause (fixed; was in `perf/integration` and batch 1)

`end()`, `respond()` and `respondWithETag()` of the addon now use `mayClose()` before they hand out the response again: an HTTP/1.0 request, or
one with `Connection: close`, answered with 200, 204 or 304 could end the process. My addition: the flag HTTP_CODING_WRITTEN belongs to it as well. A raw
`writeStatus('204 ...').writeHeader('Transfer-Encoding', 'chunked').end('abc')` after the handler had returned crashed the same way with HTTP/1.1.
360 cases (raw, `filter()`, with and without `cork()`, at once and late): 22 crashed before, none now on Node 22, 24 and 26.

## Behaviour that changes

- The crash above.
- No `'finish'` after `destroy()`, and the response's `'close'` comes before that of its socket (events-finish-sonnet).
- `socket.emit('toString')` and the like return `true`, as for a `net.Socket` of Node (`_events` is a plain object).

## Instructions per request, `benchmark/express`, clang addons, a new server for each round, median (min–max)

Batch 1: 3 rounds. Batch 2: 5 rounds on Node 26, else 3; all measured on the final state.

### Node 26

| scenario | raw, batch 1 | raw, batch 2 | layer, batch 1 | layer, batch 2 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 5,890 (5,888–5,893) | 5,898 (5,895–5,911) | 10,252 (9,825–10,260) | 9,547 (9,413–9,916) | 4,362 | 3,649 |
| json | 7,839 (7,837–7,840) | 7,848 (7,839–7,854) | 11,605 (11,507–11,978) | 11,726 (11,244–11,742) | 3,765 | 3,878 |
| params | 7,792 (7,791–7,799) | 7,799 (7,794–7,804) | 12,142 (12,085–12,539) | 11,843 (11,718–12,191) | 4,350 | 4,044 |
| query | 9,115 (9,114–9,115) | 9,129 (9,118–9,136) | 18,080 (18,030–18,135) | 17,755 (17,648–17,861) | 8,966 | 8,626 |
| headers | 12,804 (12,772–12,808) | 12,793 (12,774–12,817) | 16,619 (16,529–16,683) | 16,429 (16,296–16,933) | 3,815 | 3,636 |
| middleware | 5,887 (5,887–5,888) | 5,899 (5,894–5,910) | 11,547 (11,470–11,943) | 11,821 (11,435–11,993) | 5,660 | 5,922 |
| router | 7,015 (7,015–7,016) | 7,022 (7,015–7,023) | 14,962 (14,959–14,972) | 15,007 (15,005–15,023) | 7,947 | 7,985 |
| cookies | 10,206 (10,201–10,212) | 10,212 (10,203–10,222) | 22,741 (22,693–22,816) | 23,152 (22,870–24,175) | 12,535 | 12,940 |
| post-json | 24,195 (24,121–24,276) | 24,091 (23,956–24,397) | 27,273 (26,504–27,291) | 27,326 (26,505–31,814) | 3,078 | 3,235 |
| write | 8,842 (8,837–8,849) | 8,842 (8,830–8,846) | 13,641 (13,554–13,650) | 13,397 (13,290–13,854) | 4,798 | 4,555 |
| not-found | 11,421 (11,419–11,425) | 11,438 (11,430–11,447) | 11,926 (11,642–11,998) | 11,990 (11,584–12,077) | 505 | 552 |
| conditional | 15,994 (15,988–15,998) | 15,986 (15,979–15,995) | 18,547 (18,542–18,553) | 18,349 (18,222–18,882) | 2,553 | 2,363 |

### Bun 1.5.0

| scenario | raw, batch 1 | raw, batch 2 | layer, batch 1 | layer, batch 2 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 11,258 (11,229–11,261) | 11,370 (11,364–11,484) | 23,011 (22,840–23,338) | 21,691 (21,474–21,870) | 11,754 | 10,321 |
| json | 13,200 (13,198–13,212) | 13,354 (13,352–13,383) | 25,067 (25,018–25,126) | 23,929 (23,698–24,054) | 11,867 | 10,575 |
| params | 17,357 (17,352–17,376) | 17,555 (17,419–17,663) | 25,257 (25,155–25,397) | 24,948 (24,390–25,331) | 7,900 | 7,393 |
| query | 18,557 (18,538–18,558) | 18,677 (18,634–18,746) | 30,782 (30,391–30,935) | 29,890 (29,588–30,568) | 12,226 | 11,213 |
| headers | 20,444 (20,425–20,478) | 20,647 (20,511–20,683) | 40,246 (40,136–40,458) | 30,155 (30,122–30,184) | 19,802 | 9,508 |
| middleware | 11,292 (11,283–11,303) | 11,404 (11,370–11,417) | 24,751 (24,697–24,912) | 24,199 (23,936–24,358) | 13,458 | 12,795 |
| router | 16,611 (16,590–16,657) | 16,745 (16,707–16,778) | 29,466 (29,311–29,468) | 28,628 (28,589–29,120) | 12,855 | 11,883 |
| cookies | 18,231 (18,209–18,249) | 18,300 (18,299–18,304) | 39,751 (39,623–39,878) | 38,976 (38,901–39,219) | 21,520 | 20,676 |
| post-json | 29,823 (29,801–29,832) | 29,887 (29,877–29,896) | 47,895 (47,818–47,939) | 47,335 (47,097–47,451) | 18,073 | 17,448 |
| write | 23,888 (23,874–23,913) | 23,993 (23,891–24,070) | 33,234 (33,179–33,242) | 32,255 (32,083–32,446) | 9,346 | 8,262 |
| not-found | 19,137 (19,121–19,191) | 19,227 (19,174–19,256) | 25,437 (25,436–25,506) | 23,808 (23,742–23,852) | 6,300 | 4,581 |
| conditional | 21,444 (21,442–21,462) | 21,512 (21,443–21,536) | 29,821 (29,794–29,871) | 28,647 (28,575–28,877) | 8,377 | 7,135 |

### Node 24

| scenario | raw, batch 1 | raw, batch 2 | layer, batch 1 | layer, batch 2 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6,542 (6,534–6,551) | 6,553 (6,552–6,555) | 10,434 (10,413–10,436) | 10,088 (10,064–10,349) | 3,892 | 3,535 |
| json | 10,786 (10,781–10,787) | 10,787 (10,784–10,794) | 14,450 (14,441–14,471) | 14,203 (14,150–14,455) | 3,664 | 3,415 |
| router | 8,159 (8,153–8,160) | 8,161 (8,158–8,166) | 15,997 (15,977–16,026) | 16,035 (16,033–16,053) | 7,838 | 7,874 |
| post-json | 25,730 (25,702–25,812) | 25,809 (25,806–25,852) | 29,011 (28,302–29,022) | 29,060 (28,437–29,145) | 3,281 | 3,251 |

### Node 22

| scenario | raw, batch 1 | raw, batch 2 | layer, batch 1 | layer, batch 2 | gap | gap now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 6,925 (6,914–6,956) | 6,928 (6,925–6,942) | 10,837 (10,837–10,882) | 10,546 (10,546–10,566) | 3,912 | 3,618 |
| json | 10,967 (10,963–11,021) | 10,985 (10,970–11,032) | 14,675 (14,672–14,675) | 14,438 (14,426–14,444) | 3,708 | 3,453 |
| router | 8,515 (8,513–8,547) | 8,537 (8,518–8,566) | 16,435 (16,408–16,519) | 16,555 (16,547–16,564) | 7,920 | 8,018 |
| post-json | 26,282 (26,272–26,523) | 26,284 (26,247–26,577) | 29,410 (29,296–29,419) | 29,366 (29,329–29,398) | 3,128 | 3,082 |

### Not shown by the 12 scenarios (Node 26; the last line Bun)

| case | batch 1 | batch 2 | starts |
| --- | ---: | ---: | ---: |
| one request a connection, `app.listen()` | 16,506 (15,346–17,548) | 16,266 (15,056–16,690) | 6 |
| one request a connection, `http.createServer(app)` | 30,578 (29,536–32,141) | 25,210 (24,519–26,067) | 6 |
| one request a connection that reads `req.ip` | 33,644 (32,460–34,608) | 24,597 (23,504–25,993) | 6 |
| the second application of a process | 10,580 (10,369–10,791) | 10,166 (9,853–10,299) | 6 |
| `req.ip`, Bun | 35,800 (34,800–36,700) | 28,100 (26,000–28,200) | 3 |

The Node cases hold runs of the state before and after the script changes above. Pipelining was not measured again.

## Tests, compared with `perf/integration`

- **Node 26**, all files `runfiles` can run: the same result as the base. Failing on both: `connect.js` (the sandbox refuses its Unix socket),
  `express/supertest`, `express/connection-random` ("the port of another", 30 wrong of 3,750 connections).
  The copies with Express's defaults lacked certificates and the SQLite package: 10 files failed for that alone and pass with them in place.
- **Node 24 and 22**, core files and Express comparisons: the same as the base; `connection-random` fails on both.
- **Bun**, all files: the same files fail as on the base, with the same counts (compat 213 of 326, take-over 81, conditional-random 168).
- Random comparisons of batch 1 and 2, nothing different: routers and mounted applications, 12,000 requests on each of Node 26, 24, 22 and Bun;
  random connections, 1,500 on Node 26; header calls, 8,000 requests on Bun.
- Bun's templates: 52,517 answers with 6,058 thrown in between; no answer had a value, name or tag of another. (The 674 the script calls bad are one
  known case, a UTF-8 head sent by `end(string)`, in batch 1 as well.)
- ASan and UBSan on Node 26, over the native code as it is here: the 360 cases, HTTP/1.0 with 200, 204, 304, 3,600 random connections, 8,000 opening and closing: no report.
  The two script changes above came later. The full run is due after batch 3.

## Open

- `cookies` on Node 26 is dearer by 100 to 400 instructions (two runs of 5: 22,864 and 23,152 against 22,741), `router` by about 45 (120 on Node 22). Not looked into.
- Raw uWS on Bun takes 50 to 200 more in most scenarios (under 1.2 %), and on Node still the 20 to 40 of batch 1. Causes not found.
- `.tools/rebuild.sh`, which built these addons, has its own flags, without build.c's hidden symbols. That part is not measured, and a build with build.c was not made.
- The write-ups of the branches are not in the patch.
