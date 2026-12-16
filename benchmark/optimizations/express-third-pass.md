# Express layer: the JavaScript of a request, third pass (`express-third-pass`)

Area: what the Express layer (`src/express/`) does in JavaScript for each request beyond the same answer written
by hand on the uWS API: reading the request's headers and keeping them for after the handler, the response's
header store and its head, `res.send()`, `res.json()`, `req.get()` and `res.set()`, and the calls into the addon.
Changed: `src/express/http.js`, `src/express/request.js`, `src/express/response.js`, `src/express/server.js` (a
comment), `src/HttpRequestWrapper.h` (the new `req.getJoinedHeaders()`, and the strings of the method names),
`docs/index.d.ts`, `tests/request.js`, `tests/api.js`; new: `tests/types/uws/joined-headers.ts`,
`tests/express/compat/scenarios/api/fresh-methods.js`.

Engines: Node 26.15 (V8 14.6), 24.23 and 22.23; Bun 1.4.5 for behaviour. Release builds (`-O3 -flto
-march=x86-64-v3`), gcc 14.2; for Node 26 also clang 18, and gcc with AddressSanitizer and
UndefinedBehaviorSanitizer (behaviour only). Measured on the tree `4ea3912b`, that of the commit "Write-up of the
Bun adapter's parity with the addon": "before" is that tree untouched. The changes one by one were measured on the
tree `e64b7205`, that of "Write-up of the second pass over the cost of the Express layer", whose layer differs in
three small hunks for Bun (`closesConnection()`, `sendsTagged()`, `uws.beginWrite()`) and runs the same code on
Node. (`git log --format='%h %T %s'` gives the tree of each commit.) The checks at the end ran again on the tree
as it is here, with the application on node:http and the layer over TLS merged in.

## In short

| lead | what it turned out to be | change | effect, Node 26 |
| --- | --- | --- | --- |
| 1. request headers built when read | `release()` read every request's headers with `getHeaders()` (0.36 µs) in case they were read after the handler, and `res.send()` read `req.headers` for the two fields of a conditional GET | the headers kept as one string, made by a new call, `req.getJoinedHeaders()` (0.10 µs); `res.send()` reads the fields only where that string has `if-` in it; `req.headers` and `req.rawHeaders` made of it when asked; where the response has a listener, the list as before | −3,250 to −3,400 instructions per request for text, json, buffer and middleware, −400 for a JSON POST, inside the spread for headers and a 404, which read the headers in the handler. With a logger that reads them after the response, −7.9 % in all |
| 2. the response's header store and `headerLines()` | `Object.create(null)` makes a dictionary in V8: slow to fill, to read and to walk for the head | objects of an empty constructor whose prototype has nothing; the same fields, order and case | −4,400 to −7,750 in every scenario |
| 3. `res.send()` and `res.json()` | the same names looked up on every response and lower-cased each time; `removeHeader()` of an absent field is a slow `delete`; `req.get()` and `res.set()` lower-case too; the ASCII test of the head is a regex | the key of a valid name kept; `removeHeader()` returns first; `'Content-Type'` compared before lower-casing; the ASCII test by `Buffer.byteLength()` | −1,100 to −1,250 and −3,400 for a 404 (keys); −280 to −2,150 (`req.get()`, `res.set()`); −990 for a 404 (the ASCII test) |
| 4. router and construction | half of what a text response still allocates: the request and response objects, the final handler, `res.locals` | none; what an application can see of them is to be listed first | — |
| 5. calls into the addon | five per text response, `getHeaders()` the dear one; the method names came as strings that V8 compares character by character | `getJoinedHeaders()` where `getHeaders()` was (as many calls, a quarter of the time); the names of the usual methods internalized | −260 to −530 in five scenarios of eight, −116 for a 404 (the names) |
| 6. allocation | 3,263 bytes per text response | through 1 to 3 | 2,047 bytes (json 3,380 → 2,162, not-found 3,885 → 3,114, post-json 5,575 → 4,611) |
| not-found (+4.06 %) and post-json (+0.61 %) | in both the headers are read in the handler, so the line of `c1aa8cc5` costs one comparison; not-found sits on two levels about 1,300 instructions apart from round to round of one server: V8 sizes its young generation anew between rounds, and on the upper level the server collects it about twice as often; post-json moved inside its spread | none in the layer; less allocated per request (6.) | — |
| a bug: QUERY | a QUERY with a matching `If-None-Match` got 200 and the body where Express answers 304 | 304 | new scenario `api/fresh-methods` |

CPU per request, end to end, Node 26, medians of seven interleaved rounds (lowest–highest). "before" is the package
built from `4ea3912b` untouched, "after" with this work, the floor the same answer by hand on the uWS API; with
the instructions, in how many rounds they went down; the kernel time is the server's system time:

| scenario | floor µs/req | before µs/req | after µs/req | instructions/req before → after | kernel µs/req before → after (floor) |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 8.83 | 26.47 (25.33–31.37) | 18.60 (18.07–25.71) | 31,734 → 21,910 (−31.0 %, 7/7) | 10.13 → 8.40 (5.60) |
| json | 10.62 | 27.82 (24.87–28.19) | 22.81 (20.10–22.95) | 35,124 → 25,425 (−27.6 %, 7/7) | 10.61 → 9.76 (6.23) |
| headers | 10.84 | 30.88 (28.72–31.21) | 24.49 (24.15–25.92) | 50,407 → 36,664 (−27.3 %, 7/7) | 10.09 → 9.49 (5.93) |
| buffer | 11.27 | 38.00 (36.95–39.34) | 35.31 (34.25–35.70) | 131,443 → 121,781 (−7.4 %, 7/7) | 10.89 → 11.37 (7.38) |
| middleware | 8.64 | 27.56 (26.53–28.44) | 21.78 (20.45–22.64) | 34,214 → 23,412 (−31.6 %, 7/7) | 10.59 → 9.19 (5.72) |
| not-found | 10.44 | 24.05 (23.48–25.76) | 19.81 (19.47–20.18) | 37,572 → 28,629 (−23.8 %, 7/7) | 9.33 → 8.11 (5.82) |
| post-json | 20.31 | 52.71 (48.70–54.86) | 45.89 (45.49–46.47) | 61,446 → 53,484 (−13.0 %, 7/7) | 14.95 → 13.48 (8.51) |
| json-100k | 224.50 | 520.27 (501.09–543.87) | 496.36 (484.42–515.64) | 3,523,592 → 3,490,491 (−0.9 %, 6/7) | 38.55 → 36.46 (34.49) |

json-100k: −0.9 % of the instructions with one round of seven the other way; its CPU went down in all seven
rounds, by 20 µs in the median of the differences. buffer's kernel time is inside its spread.

Node 24 and 22, the same method, before and after (CPU µs per request, instructions per request):

| scenario | Node 24 floor | Node 24 µs/req before → after | Node 24 instructions/req | Node 22 floor | Node 22 µs/req before → after | Node 22 instructions/req |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 9.95 | 26.27 → 20.21 | 32,485 → 22,729 (−30.0 %, 7/7) | 9.42 | 27.95 → 20.48 | 32,791 → 24,143 (−26.4 %, 7/7) |
| json | 10.95 | 28.23 → 23.46 | 39,221 → 29,262 (−25.4 %, 7/7) | 10.68 | 35.13 → 24.76 | 39,741 → 29,625 (−25.5 %, 7/7) |
| headers | 12.22 | 31.99 → 26.75 | 49,792 → 38,588 (−22.5 %, 7/7) | 11.90 | 33.96 → 27.43 | 51,239 → 39,777 (−22.4 %, 7/7) |
| buffer | 11.15 | 43.64 → 32.61 | 132,428 → 121,985 (−7.9 %, 7/7) | 12.27 | 42.73 → 33.90 | 133,102 → 123,596 (−7.1 %, 7/7) |
| middleware | 9.14 | 27.13 → 21.66 | 34,064 → 23,838 (−30.0 %, 7/7) | 9.30 | 32.03 → 20.06 | 34,531 → 24,708 (−28.4 %, 7/7) |
| not-found | 11.98 | 29.71 → 22.18 | 39,890 → 30,516 (−23.5 %, 7/7) | 11.80 | 29.23 → 23.58 | 41,127 → 31,458 (−23.5 %, 7/7) |
| post-json | 21.02 | 57.04 → 48.74 | 61,238 → 55,663 (−9.1 %, 7/7) | 22.57 | 53.30 → 46.35 | 60,684 → 55,486 (−8.6 %, 7/7) |
| json-100k | 447.54 | 630.89 → 628.67 | 4,004,106 → 4,000,714 (−0.1 %, 4/7) | 403.76 | 567.28 → 547.35 | 3,829,211 → 3,818,070 (−0.3 %, 5/7) |

Node 22's json-100k was measured in a second run of its own, the same three subjects interleaved, "after" the same
code (the snapshot the first run used was gone).

## Method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz), a shared machine. Every timing run had two physical cores to
  itself: the server pinned to one, the load generator to the other and its hyperthread sibling.
- End to end: `benchmark/express/run.js`, 100 keep-alive connections, one request in flight on each; seven rounds
  of 1 s warm-up and 3 s measured per subject, the subjects interleaved and their order turning every round. CPU
  time of the server from `/proc/<pid>/stat`, instructions from `perf_event_open` on its threads (user space
  only). "before" ran as one more subject in the same run, on the package built from `4ea3912b` untouched. The
  steps ran the same way in one run on `e64b7205`: the untouched package and seven more subjects, each the
  package with the changes up to it. Besides the median (lowest–highest round) of each subject, the tables give
  the difference of instructions within each round, where both sides ran on the same machine state a few seconds
  apart, and in how many of the seven rounds it went down. The size of V8's young generation is each server's
  own and moves between rounds (not-found below), which the spread of the rounds holds.
- One more scenario for the rule of `release()` (6. below), in the runner's copy used here: a middleware adds a
  listener of `'finish'` that reads `req.method`, `req.originalUrl`, `res.statusCode` and two request fields
  (`User-Agent`, `Referer`), as `pino-http` or a logger of one's own does, then `res.type().send()` of 13 bytes.
- Per call: a uWS handler times one way with `process.hrtime.bigint()` around 20,000 calls of it on the request of
  the benchmark (Host and four fields of a browser), the ways turning from one request to the next, nine rounds
  after three dropped; in a benchmark slot. Per operation of the store: the same in a loop without a server.
- Profiles: `run.js --profile`, self time per function, bytes allocated per site and calls into the addon per
  request, under the same load.

## What changed

### 1. The request's headers: read when they are asked for, kept as one string

Before, `release()`, which runs where a uWS handler returns with its response sent, read the headers of every
request that nobody had read, with `req.getHeaders()`: uWS has the request only while the handler runs, and a
listener of `'finish'` (a logger) or a timer may read `req.headers` later. That is 0.36 µs per request for
headers that most applications never read after the handler. And `res.send()` read `req.headers` for every GET
with a 2xx status, for the two fields `req.fresh` needs: `getHeaders()` again and the object made of it.

`req.getJoinedHeaders()` (new, `src/HttpRequestWrapper.h`, `docs/index.d.ts`) returns what `getHeaders()` returns
as one string, `key0\0value0\0key1\0value1…`, `""` for none: one V8 string instead of two per field, copied once
from a buffer on the stack (on the heap for heads over 4 kB). uWS takes no NUL in a name or a value, so
`split('\0')` gives the list back. Per call, Node 26:

| call | ns, two runs |
| --- | ---: |
| `req.getHeaders()` | 366 / 361 |
| `req.getJoinedHeaders()` | 100 / 99 |
| two `req.getHeader()` | 73 / 74 |

`release()` keeps that string where nobody read the headers; `req.headers` and `req.rawHeaders` are made of it
when they are first asked for, the same list and object as before. Where the response has a listener (of
`'finish'` or `'close'`: what `on-finished` and loggers add), `release()` reads the list as before: making
`req.headers` of the kept string later costs 2.09 µs per request, as the names from `split()` are new strings that
V8 looks up on every store, against 0.61 µs for `getHeaders()` and the object made of it (per operation, Node 26).

`res.send()`, while uWS has the request and nobody read its headers, keeps the string at once and reads the
fields only where it has `if-` in it: a request with neither `If-None-Match` nor `If-Modified-Since` has none
(unless another field has that text in its name or value), and its tag is left to `res.respondWithETag()`;
anywhere else `req.headers` is read and decides as before. So the decision is the one of before, made for
184 ns where it took `getHeaders()` and the object.

Under Bun the adapter has no `getJoinedHeaders()`: the layer tests for the method and keeps the list there, as
before. `res.send()` reads `req.headers` under Bun as before, since the adapter says `Connection: close` to a
client that asked for it only where the request's headers were read (`closesConnection()` of `4ea3912b`).

### 2. The response's header store

`_headers` and `_headerNames` were made with `Object.create(null)`, which V8 makes a dictionary (a hash table) from
the start: every `setHeader()` is an insertion, every lookup a probe, and `headerLines()` walks a hash table.
They are now objects of `Fields`, an empty function whose prototype is `Object.create(null)`: fast objects with
hidden classes, which the same few names on every response share, so that stores, loads and the walk for the head
are cached in the code that does them. Nothing is inherited: the prototype has nothing on it and no prototype
itself. Per response (four `setHeader()`, three lookups and the head, Node 26): 0.20–0.30 µs and 456 bytes
allocated, against 1.1–1.9 µs and 1,321 bytes.

(Since [express-behind-middleware.md](express-behind-middleware.md) the fields are a list that responses share, not
objects: with many of them, or one removed, V8 made hash tables of these too.)

`res.getHeaders()` still returns an `Object.create(null)` copy; `getHeaderNames()`, `getRawHeaderNames()`,
`res.get()`, `hasHeader()`, the `kOutHeaders` view and the head are what they were, field order and case
included. What differs is the internal store itself, `res._headers` (Node's `res._headers` is a deprecated getter
that returns a copy): `Object.getPrototypeOf()` of it is `Fields.prototype` rather than `null`, and
`util.inspect()` writes `Fields <[Object: null prototype] {}> { … }` before the same fields.

`removeHeader()` of a name that is not there went to `delete`, which is slow on an object without that field; it
now returns first. The final handler removes three such fields from every 404.

### 3. Keys, and the checks of `res.send()` and `res.set()`

- `keyOf(name)`, the lower-case key of a name for a lookup, lower-cased the name every time unless `setHeader()`
  had kept it; it now keeps the key of a valid name (a token) itself, in the same bounded map. `res.send()` asks
  for `ETag`, `Content-Type` and `Transfer-Encoding` on every response, set or not; `req.get()` uses it too.
- `res.set()` lower-cased its name to know whether it is `Content-Type`; it compares `'Content-Type'` first, the
  name `res.type()` and `res.send()` give.
- The head goes to uWS as a string when it is ASCII and as UTF-8 bytes else; the test is now
  `Buffer.byteLength(text) !== text.length` instead of the regex `/[^\x00-\x7f]/`: the same answer for every
  string (a character above 0x7F takes two bytes or more in UTF-8), 74–91 ns instead of 143–237 ns for the heads
  of the benchmark. End to end it shows for the head of the final handler's 404, the longest, and nowhere else.

### 4. The names of methods, made as JavaScript makes them

`req.getCaseSensitiveMethod()` returns, for the usual methods, a string the addon made at start; it was a normal
string, so that `req.method === 'GET'`, with the literal internalized by V8, compared characters. The addon now
makes those strings internalized: the same text is then the same string, and the comparison one of addresses.
Nothing else sees a difference.

### 5. A bug fixed on the way: QUERY

`sendsTagged()` took QUERY for a method whose freshness `req.fresh` does not check, and sent the tagged 200;
`req.fresh` of Express 5.3 checks GET, HEAD and QUERY. A QUERY with a matching `If-None-Match` got 200 and the body
where Express answers 304. Now 304. The new compatibility scenario `api/fresh-methods` checks the status by method
(GET, QUERY, POST, PUT, DELETE, PATCH), status (200, 201, 301) and field (none, the tag, another tag, `*`, a date,
empty fields, and the tag in a second `If-None-Match` after an empty one), with handlers that read no request
field themselves; it fails on `4ea3912b` and passes now, on Node and on Bun.

### 6. The rule of `release()`

(Gone since [express-behind-middleware.md](express-behind-middleware.md): the string is kept always, and the addon makes
the object of it.)

Where the response has a listener (of `'finish'` or `'close'`: what `on-finished` and loggers add), `release()`
reads the list of the headers as before instead of keeping the string: the listener is likely to read them, and
the object is quicker to make of the list (0.61 µs) than of the string (2.09 µs). The logger scenario (Method),
Node 26, seven interleaved rounds:

| subject | CPU µs/req | instructions/req |
| --- | ---: | ---: |
| before | 28.02 (27.04–29.22) | 36,316 (36,310–38,809) |
| this work | 26.31 (25.15–26.96) | 33,458 (32,305–34,597) |
| this work with the string kept always | 29.78 (27.41–30.97) | 37,060 (35,957–38,281) |

Without the rule that request costs 3,644 instructions and 3.4 µs more, in all seven rounds: 2 % more than
before, where it now costs 7.9 % less. Where nothing listens the rule runs one comparison (step 6 in the table
below).

## The changes one by one

Node 26, on `e64b7205`, all steps and "before" in one run: the difference of instructions per request from the
step above, median over the seven rounds (in how many of them it went down). In this run step 1 read the two
fields with `getHeader()`; the code now looks for `if-` in the kept string (below the table).

| step | text | json | headers | buffer | middleware | not-found | post-json | json-100k |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. headers kept as one string; QUERY | −3,346 (7/7) | −3,254 (7/7) | −883 (4/7) | −3,317 (7/7) | −3,375 (7/7) | −104 (5/7) | −404 (7/7) | −6,698 (7/7) |
| 2. the store, `Fields` | −4,747 (7/7) | −4,879 (7/7) | −7,753 (7/7) | −4,993 (7/7) | −4,566 (7/7) | −4,414 (7/7) | −4,607 (7/7) | −5,662 (7/7) |
| 3a. keys kept, `removeHeader()` | −1,205 (7/7) | −1,101 (7/7) | −1,168 (7/7) | −1,224 (7/7) | −1,232 (7/7) | −3,382 (7/7) | −1,147 (6/7) | +124,945 (0/7) |
| 3b. the ASCII test | −11 (7/7) | +30 (2/7) | −6 (5/7) | −19 (6/7) | +25 (1/7) | −994 (7/7) | −51 (4/7) | −126,549 (7/7) |
| 3c. `req.get()`, `res.set()` | −493 (7/7) | −581 (6/7) | −2,155 (7/7) | −277 (6/7) | −490 (6/7) | −8 (5/7) | −562 (6/7) | +119,470 (0/7) |
| 6. the rule of `release()` | +39 (0/7) | +83 (1/7) | +212 (0/7) | −2 (5/7) | −4 (5/7) | +53 (2/7) | +59 (3/7) | −122,926 (7/7) |
| 4. method names | −300 (7/7) | −286 (6/7) | −526 (7/7) | −261 (7/7) | −272 (7/7) | −116 (5/7) | +6 (3/7) | +6,787 (2/7) |

A change stays where it went down in all or nearly all rounds of a scenario, beyond the spread of the rounds:
3b (the ASCII test) only for the 404 (−994 in 7 of 7 rounds, on both levels of that scenario), 4 in five
scenarios of eight and for the 404 where both ran on the same level (−113 to −118 in those five rounds), 6 in
none of these, as none has a listener of the response (6. above measures it; +39 to +212 where it runs none of
its lines, the code being laid out otherwise). json-100k moves by about 125,000 instructions (3.5 %) between
steps that change nothing that grows with its body, 3a and 3c up, 3b and 6 back down, all seven rounds the same
way; from before to step 4 it is −0.3 %.

Step 1 of this run asked uWS for the two fields with `getHeader()`, which is not exact (Tried and dropped); the
code now looks for `if-` in the kept string. The two against each other in one more run, Node 26, the code of
step 4 and the code of now (on `4ea3912b`): +67 instructions per request for text, +109 for buffer, +85 for
middleware (more in all seven rounds, six for middleware), −12 for json (inside its spread); CPU time inside the
noise. About 0.3 % of a response, for a decision that is the one of before.

## not-found (+4.06 %) and post-json (+0.61 %) after `c1aa8cc5`

`c1aa8cc5` made `release()` read the headers of a request that nobody had read. In both scenarios they had been
read: the final handler reads `req.headers` to know whether the request has a body, `express.json()` for its
`Content-Type` and `Content-Length`. There the line costs one comparison. The base and the base without that
line, interleaved, seven rounds each, three runs, instructions per request:

| run | not-found, base | not-found, without the line | post-json, base | post-json, without the line |
| --- | ---: | ---: | ---: | ---: |
| 1 | 36,251 (36,238–37,512) | 37,333 (36,209–37,506) | 58,740 (58,726–59,158) | 58,328 (58,317–60,028) |
| 2 | 36,418 (36,400–37,673) | 37,754 (36,513–37,772) | 60,346 (58,559–60,375) | 58,818 (58,780–60,520) |
| 3 | 36,472 (36,420–37,717) | 36,391 (36,383–37,591) | 58,659 (58,643–59,078) | 58,646 (58,608–59,053) |

Both builds land on two levels, about 36,300 and 37,600 instructions for not-found, either way round: the
+4.06 % was one build on the upper level and the other on the lower. The level is how often the server collects
V8's young generation, whose size V8 sets anew from round to round (a server idles while the other subjects are
measured). One server of the base, traced (`--trace-gc`, `--trace-opt`, `--trace-deopt`) through eight rounds of
not-found, 9 s idle between them, and once more with the size fixed
(`--min-semi-space-size=16 --max-semi-space-size=16`), seven rounds:

| rounds | scavenges per round | instructions/req |
| --- | ---: | ---: |
| 1, 2, 4, 6 | 274–303 | 36,620–36,758 |
| 3, 5, 7, 8 | 527–554 | 37,875–37,918 |
| 1–7, the size fixed | 41–47 | 35,281–35,478 |

After the first round only `_onConnection` and `_connection` were optimized (round 3), and nothing deoptimized.
The same shows in text, which rises over the seven rounds of a run as the other scenarios do (by 1,200 to 4,100
instructions from the lowest round to the highest, in either build, Node 26 above): one server of this work,
21,298 in rounds with 15 or 16 scavenges, 22,338–22,631 in later ones with 349–416; with the size fixed,
21,296–21,383 in all seven. post-json's +0.61 % is inside its spread (58,300–60,500) in either build.

Nothing in the layer to remove for either: the line of `c1aa8cc5` costs one comparison there, and where nobody
reads the headers `release()` now keeps the string of 1., a quarter of the cost of the list. What the levels
weigh is what a request allocates, which the upper level collects about twice as often: not-found allocates 3,114
bytes per request now, 3,885 before.

## Behaviour kept identical, and how it was shown

- **Old layer against new, every byte.** The layer of `4ea3912b` and this one loaded in one process, two servers
  with the same application, the same requests over raw sockets, every byte the client receives compared (the
  value of Date masked), and what the application saw: `req.headers`, `req.rawHeaders` and `req.get()` read in
  the handler, in a listener of `'finish'`, in a timer or not at all, and the response's state at its end
  (`getHeaders()`, the names, `headersSent`, `writableEnded`, `writableFinished`, the status). 3,792 requests:
  GET, QUERY, HEAD, POST and DELETE; no conditional field, a matching tag, another, `*`, an empty one, dates in
  the past and the future, a field twice with the first empty (either way round), `if-` in a value and in
  another name, the name in capitals; heads with repeated fields, cookies, Latin-1, empty values, 5 kB values;
  statuses 200, 201, 301, 404; text, JSON, Latin-1, bytes and empty bodies; the application's own ETag and
  Last-Modified; HTTP/1.0 and 1.1, with and without keep-alive. On Node 26, on Bun and with the sanitizer build
  of the addon: the only differences are the QUERY requests with a conditional field that now get 304 where
  they got 200 or 201 (5. above; 144 on Node, 147 on Bun, where a repeated `If-Modified-Since` is joined), and
  no sanitizer report.
- **The new call.** `tests/request.js` checks `getJoinedHeaders()` of every request it sends against
  `getHeaders()` joined with NUL and split back (27 requests: values with bytes from 0x80 up, repeated names,
  requests with bodies), of a request without any header (`""`), and of one with more than 4 kB of them,
  joined on the heap. `tests/api.js` calls it in every state the other accessors are called in, and taken off
  `req` (a TypeError). The type test `tests/types/uws/joined-headers.ts`. A fuzzer written for this, not in the
  repository, sent 3,000 random heads (1,408 of them over 4 kB) to the sanitizer build and 2,000 (941) to the
  clang build: `getJoinedHeaders()` was `getHeaders()` joined every time, no report.
- **Bun.** Under Bun `res.send()` takes the path of before for the fields (1.); without that, a GET with
  `Connection: close` to `res.send()` lost its `Connection: close` line, which the compatibility scenario
  `patterns/connection-close` shows.
- **Suites**, `4ea3912b` untouched and this work, test for test the same but for the new cases. The repository's
  tests (`runtests`) pass on Node 26, 24 and 22, Bun and C++: the API tests 208 → 230 on Node and 204 → 225 on
  Bun (`getJoinedHeaders()` in every state, and taken off `req`), the protocol tests 105 and TLS 415 checked,
  none failed. The Express suite: 1,261 passed on each Node, 1,251 and the same 10 failures on Bun. The
  compatibility harness: 194 of 205 → 195 of 206 scenarios the same as Express on Node, 155 of 205 → 156 of 206
  on Bun, the rest only as `known.js` says (the new one is `api/fresh-methods`). `tests/express/lib/*.js`: all
  equal, on Node and on Bun. `security.js`: 68 passed on each Node, 66 on Bun (the untouched tree failed one on
  Node 26 and 24, a 64 MB echo within its 5 s, and passed it on 22). `node-headers.js`, `node-prototypes.js` and
  `uws-app.js` pass on all four. The type tests hold.

## Tried and dropped

- **The two fields read by name**, `getHeader('if-none-match')` and `getHeader('if-modified-since')`, 73 ns: not
  exact. uWS gives the first field of a name and `req.headers` joins a repeated `If-None-Match`, so a request whose
  first `If-None-Match` is empty and whose second has the tag got 200 where Express answers 304. Found in a
  review of this work; the differential and `api/fresh-methods` have that case now. The search for `if-` in the
  kept string decides as before, at 184 ns against 179 ns for the pair and the string kept by `release()`.
- **The two names looked for in the kept string** (`'if-none-match\0'`, `'if-modified-since\0'`): exact too,
  258 ns, two searches where one does.
- **The string kept also where the response has a listener**: the listener's read then costs 2.09 µs instead of
  0.61 µs (1.), hence the rule of 6.
- **A store made with `Object.setPrototypeOf({}, null)`**: a fast object, but a call into V8's runtime each time,
  0.78–0.87 µs per response against 0.20–0.30 for `Fields`. `{ __proto__: null }` is a dictionary, as
  `Object.create(null)` is.
- **The kept string written into a `thread_local` buffer** in the addon: 267 ns per call, most of it in
  `__tls_get_addr` (a `.node` file is a shared library); a buffer on the stack, 99 ns.
- **A loop over the characters of a header value** instead of the regex of `validateHeaderValue()`: 47 ns against
  39 ns per value.

## What is left, and why

Estimates are marked as such; the rest was measured. From the profile of a text response on Node 26 (2,047 bytes
and 21,433 instructions per request, the floor 114 and 6,940):

- **Lead 4, construction and the router: not changed.** `_serve()` and `app.handle()` allocate 1,049 of the 2,047
  bytes: the request and response objects, the final handler made for every request (a closure, though most
  requests never reach it), `res.locals` (`Object.create(null)`, a dictionary) and the store of `X-Powered-By`;
  the router's walk (`visit`, `Walk`) 279 more. Each of these can be seen by an application (`res.locals` is an
  own property with a `null` prototype in Express; made on first use by a getter it would be missing from
  `Object.keys(res)` until then), so making them on first use needs the list of what can see them first. Not
  started in this pass.
- **The checks of values that are the same on every response** (`X-Powered-By`, the `Content-Type` and
  `Content-Length` of `res.send()`): `validateHeaderValue()` and `setHeader()` take 0.36 and 0.28 µs of profiled
  self time (the profiler inflates by about 1.6 ×).
- **Calls into the addon**: five per text response, as before (`getCaseSensitiveMethod`, `getFullUrl`,
  `getJoinedHeaders` where `getHeaders` was, `isAncient`, `respondWithETag`). The first two and `isAncient` could
  come in one call, about 0.2 µs per request by the per-call times of the second pass (estimate); each such call
  also needs its counterpart in the adapter for Bun.
- **A request whose response has a listener** keeps the string in `res.send()` and the list in `release()`: about
  0.1 µs per such request for a string nobody reads (estimate). `sendsTagged()` could ask what `release()` asks
  (`res._events`) and read the fields as before there.
- **Bun**: the adapter has no `req.getJoinedHeaders()`. It needs the method, returning the items of its
  `getHeaders()` joined with `'\0'` (`''` for none); with it the layer keeps the string there too, and the test for
  the method can go. `res.send()` reads `req.headers` under Bun either way (1.).
- **The kernel time** went down with the footprint, as lead A of the second pass expected, without any change in
  the system calls: text 10.13 → 8.40 µs per request (the floor 5.60), middleware 10.59 → 9.19, not-found
  9.33 → 8.11.
- **json-100k** is still the SHA-1 of 100 kB that Express requires and Node's conversion of the string (second
  pass).
- **The levels of the young generation** (not-found above) are in the method, not in the layer: a server idles
  while the other subjects are measured, and V8 sizes its young generation anew. Servers started with the size
  fixed would hold one level and not rise, and would be measured with a setting an application may not have.
  Not changed: the method is the owner's to choose.

## Reproduce

```bash
node benchmark/express/run.js --subjects uws,uws-express --scenarios text,json,headers,buffer,middleware,not-found,post-json,json-100k
node benchmark/express/run.js --profile uws,uws-express text,json,not-found,post-json
node tests/request.js && node tests/api.js && bun tests/request.js && bun tests/api.js
node tests/express/compat/run.js --only fresh-methods && node tests/express/compat/run.js --engine bun --only fresh-methods
```

For "before", build the package from `4ea3912b` elsewhere and run the same with
`--target <that checkout>/dist/index.js` (here it ran in the same run as one more subject).
