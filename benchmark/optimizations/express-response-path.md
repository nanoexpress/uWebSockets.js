# Express layer: the response path (`express-response-path`)

Area: how a response of the Express layer (`src/express/`) reaches uWS. `src/HttpResponseWrapper.h` (new
response methods), `src/addon.cpp` (`uWS.etag`), `uWebSockets/src/HttpResponse.h` and `HttpResponseData.h`
(the uWS side of those methods), `src/express/http.js` (the response half of `ServerResponse`),
`src/express/response.js` (`res.send`, `res.set`, `res.type`), `src/express/lib/etag.js`,
`src/express/finalhandler.js`, `src/bun.js` (the same methods on Bun), `docs/index.d.ts`, `tests/respond.js`.

Engines: Node 26.15 (V8 14.6), 24.23 (V8 13.6) and 22.23 (V8 12.4); Bun 1.4.5 for behaviour. Release builds
(`-O3 -flto -march=x86-64-v3`), gcc 14.2, and clang 18.1 for Node 26.

## In short

The layer's CPU per request, end to end, as `benchmark/express` measures it (see "Method"): the floor is the
same answer written by hand on the uWS API, "before" the layer as it was, "after" with this work. All three in
one process per scenario, interleaved, seven rounds, medians and min–max. Node 26, gcc:

| scenario | floor µs/req | before µs/req | after µs/req | after vs before | before ×floor | after ×floor |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 8.37 (8.28–8.82) | 34.90 (32.76–35.47) | 26.46 (25.91–27.05) | −24 % | 4.17 | 3.16 |
| json | 9.90 (9.58–10.44) | 40.42 (39.59–41.07) | 28.81 (28.39–30.36) | −29 % | 4.08 | 2.91 |
| headers | 11.48 (11.26–12.74) | 48.16 (46.25–49.23) | 35.10 (33.56–35.48) | −27 % | 4.20 | 3.06 |
| buffer | 12.01 (11.66–12.49) | 49.14 (47.44–49.33) | 42.64 (42.03–43.70) | −13 % | 4.09 | 3.55 |
| not-found | 10.88 (10.42–11.08) | 41.50 (40.37–42.05) | 26.25 (24.97–27.77) | −37 % | 3.82 | 2.41 |
| write | 8.65 (8.41–8.82) | 23.65 (21.86–23.92) | 17.02 (16.56–17.69) | −28 % | 2.73 | 1.97 |
| conditional | 14.47 (14.05–15.28) | 44.18 (41.99–45.48) | 30.47 (28.79–31.55) | −31 % | 3.05 | 2.11 |
| cookies | 9.77 (9.54–10.01) | 44.51 (44.00–44.98) | 33.85 (33.32–34.78) | −24 % | 4.56 | 3.46 |
| static | 54.93 (54.62–56.49) | 178.85 (176.04–202.65) | 184.52 (176.23–208.74) | noise | 3.26 | 3.36 |
| json-100k | 215.13 (205.09–220.80) | 510.90 (502.61–554.22) | 492.05 (487.09–547.07) | −4 %, noise | 2.37 | 2.29 |

Instructions per request (user space, all threads of the server, counted with `perf_event_open`) follow
the CPU time: text 59,543 → 40,594, json 64,585 → 44,527, headers 82,428 → 58,482, not-found 65,176 → 42,347,
write 26,290 → 22,266 (floor: 6,584, 8,473, 13,551, 11,873, 9,298). static: 170,496 → 167,817, its CPU time
difference is inside its spread (system time is half of it, the file read).

json-100k (a `res.json()` of 100 kB) is the one scenario that the first version of this work made slower
(523.90 → 561.06 µs, +7 %, ranges apart): it kept the body a string, which the addon then converted to UTF-8
twice, once for the ETag and once for the body, both outside its string pool for a string that size. A body
string of 16384 characters or more is now made a Buffer once, as Express does. The json-100k row above is
that version, measured on its own afterwards (floor, before and after interleaved as for the others); a
second run, before and after only, gave 535.14 (511.25–540.74) → 511.60 (508.56–551.08) µs. Both within the
spread of the rounds: no change.

Node 22 and 24, gcc, same method (four scenarios):

| scenario | Node | floor µs/req | before µs/req | after µs/req | after vs before | after ×floor |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| text | 22 | 8.64 (8.43–9.04) | 44.69 (44.12–46.11) | 31.12 (30.72–31.42) | −30 % | 3.60 |
| json | 22 | 11.22 (11.04–11.56) | 45.25 (45.04–47.05) | 32.51 (32.06–33.46) | −28 % | 2.90 |
| headers | 22 | 10.90 (10.70–11.10) | 52.40 (51.09–53.72) | 36.27 (35.62–38.99) | −31 % | 3.33 |
| not-found | 22 | 10.71 (10.52–11.01) | 45.62 (44.56–47.03) | 29.95 (29.69–30.19) | −34 % | 2.80 |
| text | 24 | 8.59 (8.34–8.73) | 39.10 (37.97–39.63) | 27.20 (26.69–28.66) | −30 % | 3.17 |
| json | 24 | 11.02 (10.82–11.37) | 47.83 (46.62–50.61) | 33.78 (32.74–35.33) | −29 % | 3.06 |
| headers | 24 | 11.20 (10.99–12.67) | 51.94 (49.44–64.27) | 36.15 (35.57–36.86) | −30 % | 3.23 |
| not-found | 24 | 11.22 (10.83–11.53) | 43.60 (42.15–49.11) | 28.00 (27.03–28.60) | −36 % | 2.50 |

Node 26, clang 18 (the before build and the after build both with clang):

| scenario | floor µs/req | before µs/req | after µs/req | after vs before | after ×floor |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 7.62 (7.58–7.81) | 37.83 (34.64–39.67) | 24.55 (23.48–25.46) | −35 % | 3.22 |
| json | 9.57 (9.32–9.87) | 42.08 (39.96–43.48) | 28.08 (27.03–29.34) | −33 % | 2.93 |
| headers | 10.13 (9.91–10.61) | 45.82 (43.51–46.86) | 34.50 (33.16–36.97) | −25 % | 3.41 |
| not-found | 10.77 (10.26–11.15) | 38.70 (37.17–40.37) | 24.98 (22.25–26.38) | −35 % | 2.32 |
| write | 8.48 (8.33–9.29) | 20.26 (19.67–22.17) | 18.42 (16.88–20.21) | −9 %, ranges overlap | 2.17 |
| json-100k | 213.86 (205.20–242.11) | 507.42 (503.52–533.71) | 523.37 (491.56–544.50) | +3 %, noise | 2.45 |

The gcc and the clang tables come from separate runs, at another time on other cores: compare within a table,
not across. Across them the floor came out 1–12 % cheaper with clang, and the layer between 14 % cheaper and
8 % dearer depending on the scenario, before and after alike: no pattern this work changes.

The raw uWS API is not slower: the methods it had are unchanged, and a hello world on it measured
8.32 → 7.81 µs/request (ratio 0.947, min–max 0.863–1.154, seven interleaved rounds) before and after.

## Method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz), a shared machine. Every timing run had two physical cores to
  itself: the server pinned to one, the load generator to the other and its hyperthread sibling.
- End to end: `benchmark/express/run.js`. 100 keep-alive connections, one request in flight on each; 3 s of
  load first, then seven rounds of 1 s warm-up and 3 s measured per subject, the subjects interleaved and
  their order turning every round. CPU time of the server from `/proc/<pid>/stat` (user + system, all
  threads) over the window, divided by the responses. "before" ran as a third subject in the same process:
  the same `app.js` on the package built from the code before this work.
- Per call: the uWS handler times one way of writing the response with `process.hrtime.bigint()` around it
  (an empty pair of timer calls subtracted), the ways turning from one request to the next, under the load of
  50 connections, 8 s, about 85,000 calls each. Two runs of each build, both shown.
- Micro: a loop of 2,000,000 (small inputs) or 3,000 (large) calls after a warm-up, one process pinned to
  one core.

## What changed

### 1. The whole response in one call: `res.respond()` and `res.writeHead()`

**What.** New methods of `HttpResponse` (public uWS API, documented in `docs/index.d.ts`, the same in
`src/bun.js`):

```ts
respond(status?: RecognizedString, headerLines?: RecognizedString, body?: RecognizedString, closeConnection?: boolean): HttpResponse;
writeHead(status?: RecognizedString, headerLines?: RecognizedString, closeConnection?: boolean): HttpResponse;
```

`headerLines` is one string (or bytes) of `Name: value\r\n` lines. `respond` writes status, lines and body
corked, in one call; without a body (undefined) no Content-Length is written, for HEAD, 204 and 304, where
Node writes the application's own. `writeHead` writes status and lines of a body that follows with `write`,
`tryEnd` or `end`. With `closeConnection`, or when the request asked for it, `Connection: close` is written
unless the lines have a Connection field, and the connection closes once the response is out, whatever ends
it. Status and lines are read before anything is written: a bad argument throws with nothing sent.

The layer builds the lines from its header store in one loop (`headerLines()` in `http.js`) and calls
`respond` from `res.end()`, or `writeHead` before a body in parts.

**How.** The addon copies status and lines into one per-thread buffer, then, corked, `writeStatus`, the new
uWS `writeHeaderLines(lines)` (one write of the block), and `end` or `endWithoutBody`. Strings are written
one byte per character (see 7).

**Numbers.** Per call, seven headers and a 180-byte body, ns, two runs per build:

| way of writing the response | gcc | clang |
| --- | ---: | ---: |
| `writeStatus`, 7 × `writeHeader`, `end` (what the layer did) | 1663 / 1517 | 1264 / 1234 |
| `respond`, lines built per call with `+` (what the layer does) | 1600 / 1457 | 1336 / 1197 |
| `respond`, lines built per call with template strings | 1815 / 1651 | 1476 / 1378 |
| `respond`, lines built with `Array.join` | 2575 / 2289 | 2060 / 1877 |
| `respond`, the same lines string every time | 1173 / 1108 | 940 / 835 |
| `respond`, no header | 820 / 700 | 634 / 506 |
| `writeStatus`, `end` | 628 / 517 | 451 / 382 |
| `end` only | 506 / 436 | 368 / 304 |

Per call it is a draw: the addon side of `respond` is about 400–500 ns cheaper than seven `writeHeader`
calls, and building the lines string in JavaScript costs about that. What it buys the layer is that the head
is produced in one pass over its store, with no per-header crossing and no per-header checks, and that what
the layer must decide (no Date, the application's Date, `Connection: close`, no Content-Length) is said in
the same call.

### 2. The ETag in the addon: `uWS.etag(entity, weak)`

**What.** `etag(entity: RecognizedString, weak?: boolean): string` returns `"<length in hex>-<SHA-1 in
base64, without padding>"`, `W/` before it when weak: the value of the `etag` module Express uses, byte for
byte. `src/express/lib/etag.js` calls it for a string or a Buffer (a string only when well formed, where
its UTF-8 is Node's); `res.send` calls it directly for the two built-in ETag functions.

**How.** The entity is read as the addon reads any body (a string's UTF-8 in its pool), hashed with BoringSSL's
`SHA1`, encoded with `EVP_EncodeBlock`, and the tag returned as a one-byte string.

**Numbers.** Micro, ns per call, against what the layer did (`crypto.hash('sha1', buffer, 'base64')` on a
Buffer it first made of the string):

| entity | `uWS.etag(buffer)` | `uWS.etag(string)` | `crypto.hash` on a Buffer | `Buffer.from(string)` |
| --- | ---: | ---: | ---: | ---: |
| 100 B | 658 | 723 | 1043 | 254 |
| 1 kB | 1701 | 1760 | 2088 | 326 |
| 16 kB | 21043 | 23960 | 21195 | 5970 |
| 100 kB | 129051 | 141213 | 131944 | 29305 |

For a small body the tag costs about 600 ns less, the Buffer of the string not counted. For a large one the
hash is all of it, and the two are the same speed (the SHA-1 of this CPU, about 0.77 GB/s, in both).

### 3. Header names checked once

**What.** `setHeader`, `appendHeader`, `getHeader`, `hasHeader` and `removeHeader` of the layer keep a map
of the names already validated to their lower-case keys (at most 256 names, for an application that makes
names up). The header store stays as it was (`_headers`, `_headerNames`).

**Numbers.** Micro: an Express response's eight `setHeader` and three `getHeader` calls, 2840 → 1378 ns. End
to end, the layer without the map against the layer with it, otherwise the same: 34.78 → 32.82 µs/request
(ratio 0.970, min–max 0.885–1.024, seven rounds): about 2 µs, at the edge of the noise.

### 4. Content-Type remembered per type string

**What.** `res.set('Content-Type', v)` (which `res.type()` calls) and the charset `res.send()` gives a string
body keep their result per input string (at most 64 each). Express parses and formats the type every time.

**Numbers.** Micro, `res.type('text/plain')` and `res.send()`'s charset, the parts that change: 817–847 ns →
33–35 ns per response.

### 5. Body strings stay strings, up to 16384 characters

**What.** `res.send(string)` with the built-in ETag (or none) no longer makes a Buffer of the string: its
length is `Buffer.byteLength`, its tag `uWS.etag(string)`, and the string goes to uWS as it is. From 16384
characters on it is made a Buffer once, as Express does (see json-100k above: two conversions of a string that
size cost more than one Buffer). Strings that are not well formed (a lone surrogate) are made a Buffer as
well, where Node writes U+FFFD. uWS now writes U+FFFD for them as well, at no measured cost for a JSON
response (`portability.md`).

### 6. The final handler's 404 answers at once

**What.** `src/express/finalhandler.js`: a request without a body (no Transfer-Encoding, no Content-Length
other than 0, RFC 9112 6.3) is left alone and answered at once. Before, as the npm module does, every 404
first unpiped the request, listened for its end and resumed it, so the answer went out a turn of the event
loop later, after the uWS handler had returned; the request then needed its abort handler and the socket
object of Node's API. A request with a body is still read to its end first. The not-found scenario above is
the whole effect of this and of 1–4: 41.50 → 26.25 µs/request.

### 7. The head as Node writes it

Node writes a response head in Latin-1, one byte per character, but in UTF-8 when the head goes out in one
write with the first part of the body and that part is a string in UTF-8 (`OutgoingMessage._send()`):
`res.end('text')`, a first `res.write('text')` of a body with a Content-Length, `res.flushHeaders()`. The
layer decides it where Node does (`_utf8Head` in `http.js`: in `write()`, `end()` and `flushHeaders()`, with
Node's choice of chunked framing) and passes the status and lines as UTF-8 bytes then, only when they have a
character beyond ASCII; else the strings go as they are, written one byte per character. `res.send(string)`
keeps a string where Express would have made a Buffer (5): it passes the encoding `'utf-8'`, for which Node
writes the head of the string in Latin-1 too, as it does for a Buffer.

On the uWS side, `respond`, `writeHead` and `writeInterim` write a string one byte per character, and throw
for a character beyond U+00FF (never written as its low byte, which could make a CR or LF); other text, such
as UTF-8, goes as bytes. `writeStatus` and `writeHeader` are unchanged: UTF-8. On Bun, `src/bun.js` passes
the same bytes to `Response`, which writes header values one byte per character; Bun writes its own reason
phrase.

### 8. The rest of Node's head: Date, Connection, interim responses, `_header`

- uWS: `omitDate()` (state bit `HTTP_WITHOUT_DATE`) leaves the Date out, for an application's Date or
  `res.sendDate = false`; `closesConnection()` and `closeConnectionAfterResponse()`; `endWithoutBody()` with
  an undefined length writes none.
- `Connection: close` as Node: the application's Connection as set; a request's `close` answered with it; 204
  and 304 with a chunked Transfer-Encoding close the connection. A streamed response that closes closes once
  its body is out, whatever ends it (uWS's `internalEnd` now writes its own `Connection: close` only when
  nothing of the response was written before).
- `writeInterim(status, headerLines?)` writes a 1xx response ahead of the response. The layer has
  `writeContinue()`, `writeProcessing()`, `writeEarlyHints()` and `writeInformation()` (Node 24's) on it. Bun
  sends no interim response: the arguments are checked and nothing is written.
- `res._header` has what Node puts there: Date, `Connection` (with `Keep-Alive: timeout=5`) and the framing.

## Behaviour kept identical, and how it was shown

- **ETag bytes.** The `etag` check of `tests/express/lib` compares the layer's module with the npm module over
  40343 inputs (strings of every kind, Buffers, stats, both strengths) and now the addon's `uWS.etag` with
  both: 0 differences, Node 26 and Bun.
- **Head bytes against real Express.** Express 5.3.0 on `node:http` and the layer, the same routes, a raw
  socket client, the heads compared byte for byte (Date's value aside). Values with characters U+0080–U+00FF
  set by `res.set()`, `res.setHeader()`, `res.append()`, `res.statusMessage`, `res.writeHead(status, message,
  headers)` and a Content-Type with such a parameter, each ended by `res.end()`, `res.end('text')`,
  `res.end(buffer)`, `res.write('text')` + `res.end()`, `res.send('text')`, `res.send(buffer)`, `res.json()`,
  `res.sendFile()`; plus `res.location()`, `res.redirect()`, `res.attachment()`, `res.cookie()`: 52 cases.

  | | before | after |
  | --- | ---: | ---: |
  | the lines with non-ASCII text, the same bytes as Express | 9 of 52 | 48 of 52 |
  | every line the same (Date's value aside) | 0 of 52 | 45 of 52 |

  The four others are `writeHead()` followed by `res.send()`, `res.json()` or `res.sendFile()`, which throw in
  both (headers already sent): no head from either. The three heads not the same line for line are
  `writeHead()` then `end()`: Express chunks that body, uWS frames it with its Content-Length. Express's head
  is UTF-8 exactly for `res.end('text')` (with every source of the value), Latin-1 for everything else, and
  the layer's the same. The order of the lines differs as it did: uWS writes Date and Content-Length last.
- **Old layer against new, randomized.** Two servers, the layer before and after, answer the same seeded
  random responses (statuses including 204, 304 and HEAD, 0–8 headers of a list of 16 names with ASCII,
  Latin-1 and numeric values, cookies as arrays, an application's Date or Connection, `sendDate` off, a
  request asking to close, answered at once or a turn later, by `send`, `json`, `end` of strings, Buffers and
  Latin-1, `write` + `end`, `writeHead`, `sendStatus`, `redirect`, `flushHeaders`, a declared length written
  in two parts, a chunked Transfer-Encoding, `type`), each response then followed by a second request on the
  same connection, to see whether it was kept. Raw bytes compared; what is left after taking out the stated
  differences has to be equal:
  - 6000 responses (two seeds with ASCII only and two with Latin-1, 1000 each, then 2000 more, one seed of
    each, with the new layer under AddressSanitizer and UndefinedBehaviorSanitizer): 0 differences beyond the
    stated ones; no sanitizer report. The stated ones: header values beyond ASCII in Latin-1 where the old layer wrote
    UTF-8; the application's Date instead of uWS's, none when `sendDate` is off; `Connection` as Node says it
    (and closing then); no Content-Length or the application's own on a response without a body.
  - The raw API, `respond` / `writeHead` against `writeStatus` / `writeHeader` / `end` / `write` with the
    same arguments (whole, no body, in parts, closing, from a timer): 6000 of 6000 identical, 2000 of them
    under the sanitizers.
- **Tests.** The Express suite (`tests/express/run.js`): 1256 passed on Node 26, and failing the 5 that fail
  before this work (three `res.redirect` Content-Type cases and two cookie-sessions cases); Node 22 and 24
  the same 1256 and the same 5; Bun 1245 passed, failing the same 16 as before. The 24 checks of `tests/express/lib` pass. The existing
  suites (`tests/` on Node 22, 24 and 26 and on Bun, and the C++ tests of the submodule) pass. `tests/respond.js` (new) checks the new methods over raw
  sockets on Node 22, 24, 26 and Bun. A behaviour comparison of 202 scenarios against Express on
  `node:http`: 157 → 164 the same; none that was the same is no longer (now the same: CORS preflight and
  simple, a typical middleware stack, Connection: close, `res._header` and the other response internals,
  static files, statuses without a body).

## Tried and dropped

- **Names and values as an array** (`respond(status, [name, value, …], body)`): reading the array through the
  V8 API costs about 55 ns per element; 2260 ns per call for seven headers against 1330–1405 for the lines
  string, measured then.
- **`Array::Iterate`** to read such an array faster: it forbids allocating in its callback, and flattening a
  concatenated string allocates.
- **Variadic arguments** (`respond(status, body, close, name, value, …)`): about 1420 ns, no better than the
  lines string and a poorer API.
- **`closeConnection` on `tryEnd`**: HTTP/3's `tryEnd` has nothing to match it; dropped, the layer closes with
  `writeHead(…, true)` instead.
- **A string beyond Latin-1 written as UTF-8** by `respond` (an earlier version): the same character then
  became one byte or two depending on the others in the string. A string is now Latin-1 or refused.
- **Closure-free callbacks.** The closures made per request (`onAborted`, `onData`) are made when a
  response outlives its uWS handler, in the request half; the response path itself makes none. Not built.
- **Files sent by the addon** (open, `fstat`, read and send in C++): not built, see below.

## What is left on the response path

Estimates are marked as such; the rest was measured.

- **static** is 184 µs against the floor's 55 µs, and this work did not change it. `send` streams the file
  through `fs.createReadStream()` into `res.write()`: open, stat, read and close in the thread pool, a stream
  per request. The floor reads the file synchronously. A file sent by the addon (open, `fstat`, `read` or
  `sendfile`, the head from send's headers, Range and conditional requests left to send's JavaScript) is the
  largest saving left on the response side; estimate: most of the 129 µs it adds.
- **buffer** keeps 30 µs over the floor; the instruction count is 19 × the floor's, most of it the SHA-1 of
  8 kB for the ETag (about 11 µs at this CPU's speed, see 2), which Express requires and the floor skips.
- **json-100k**: the ETag's SHA-1 of 100 kB is about 130 µs of the 280 µs the layer adds; the layer sends
  5.00 TCP segments per response against the floor's 4.01 under the benchmark's load, before and after. Head
  and body go out in one write (uWS flushes the head with `MSG_MORE` before a large body, as for the floor);
  one connection at a time both send 4.02 per exchange. The extra segment under load is not explained.
- **The order of the head**: uWS writes Date and Content-Length last; Node writes the application's
  Content-Length where it was set, and Date before Connection. Not changed.
- **Node behaviours not reproduced**: trailers (`addTrailers`, which needs a chunked end with trailer lines in
  uWS; there since [protocol-edges.md](protocol-edges.md)); backpressure as Node reports it (`write()` returns false only when uWS cannot take more, and
  `writableLength` is 0); a Content-Length that does not match the body (uWS frames the real length); the
  head of an HTTP/1.0 request (Node does not chunk it, which changes its encoding rule); `removeHeader('date')`
  and `removeHeader('content-length')`, which in Node also switch off the Date and the length; a first empty
  `write('')` sends Node's head at once in UTF-8, the layer's head goes with the first data.

## Reproduce

Build the package (`dist/`), then:

```bash
cd benchmark/express
node run.js --check --subjects uws,uws-express,express
node run.js --subjects uws,uws-express --scenarios text,json,headers,buffer,static,not-found,write,json-100k,conditional,cookies
node run.js --engine /path/to/node22 --subjects uws,uws-express --scenarios text,json,headers,not-found
```

For "before", build the package from the commit before this work elsewhere and run the same with
`--target <that checkout>/dist/index.js` (here both ran in one process, as one more subject). The per-call
numbers come from a uWS handler like:

```js
app.get('/*', (res) => {
  const v = k++ % ways.length;        // the way turns from one request to the next
  const t = process.hrtime.bigint();
  ways[v](res);                       // e.g. res.respond('200 OK', lines, BODY, false)
  total[v] += Number(process.hrtime.bigint() - t);
  count[v]++;
});
```

under 50 connections of load, the first 50,000 requests dropped, an empty pair of `hrtime` calls
subtracted.
