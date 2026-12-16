# The edges of the protocol: refused and cut requests, CONNECT, trailers, upgrades with a body, `rawHeaders` (`protocol-edges`)

Where HTTP/1.1 is used in a way that most clients never do, this package still answered otherwise than Express on
`node:http`. Eight of these differences are gone, each where it is decided: most in the parser and the HTTP context of
the core (`uWebSockets/src`), some in the Express layer (`src/express/`).

Changed: `uWebSockets/src/HttpParser.h`, `ChunkedEncoding.h`, `HttpContext.h`, `HttpResponse.h`, `HttpErrors.h`;
`src/HttpRequestWrapper.h`, `HttpResponseWrapper.h`, `Utilities.h`; `src/express/http.js`, `server.js`, `upgrade.js`;
one method in `src/bun.js`; `docs/index.d.ts`. Tests: cases in `uWebSockets/tests/HttpParser.cpp` and
`HttpResponse.cpp`, in `tests/protocol.js`, `raw.js`, `request.js` and `engines.js`; seven scenarios in
`tests/express/compat/scenarios` (`patterns/refused-requests`, `request-cut-short`, `request-trailers`,
`response-trailers-rules`, `raw-headers`, `upgrade/connect`, `upgrade/request-body-forms`); the type tests.

"The base" in this text is the tree before it (`c267d242`, submodule `269eb93`, with [timeouts.md](timeouts.md) and
[express-connection.md](express-connection.md) on it). Machine: Intel Xeon E5-2696 v3, Linux 6.12, shared and loaded,
gcc 14.2. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## In short

| | before | now, as with `node:http` |
| --- | --- | --- |
| 1. A request without `Host` | a 400 of two lines | with `Date` and an empty chunked body; to HEAD with `Date` alone |
| A request line that is none (`GARBAGE`) | no answer, the connection stays open | 400 at once |
| Trailers and chunk extensions without end | read and dropped, any amount | 431 and 413 above 16 KiB |
| 2. A client that ends in the middle of a request | closed without an answer | 400, which it can still read |
| 3. `CONNECT host:port` | 400 | the server's `'connect'` event; closed if nobody listens. On the raw API `app.connect()` |
| 4. `req.trailers`, `rawTrailers`, `trailersDistinct` | empty | the fields behind a chunked body. On the raw API a third argument of `onData` |
| 5. `res.addTrailers()` | sent nothing | sends them behind a chunked body. On the raw API `res.endWithTrailers()` |
| 6. The body of a request that asks for an upgrade, Node 26 | at the beginning of `head` | in `req`, and `head` is what is behind it |
| 7. Node 22: `writableFinished`, the order of `'close'` | as Node 24 and 26 | as Node 22 |
| 8. `rawHeaders` | names in lower case | names as the client wrote them. On the raw API `req.getHeadersWithCapitals()` |
| Scenarios of the harness as on Express, Node 26 / 24 / 22 | 302 / 303 / 300 of 312 | 316 / 316 / 316 of 319 |
| Instructions for hello world on the raw API | 7,014 | 6,997 |
| and for `text` on the layer | 21,729 | 21,184 |

The three scenarios that still differ on every Node were not to be changed: a `Content-Length` that does not fit the
body, when `write()` returns `false`, and the `100 Continue` to a request that also asks for an upgrade.

## 1. Requests that the core refuses

140 requests that are wrong, strange or cut off were sent to `node:http`, to the layer and to a raw app, and the bytes
of the answers and the end of the connection compared. On the base 90 of the 140 came out the same, now 120 (121 on Node
22), the same ones on Node 22, 24 and 26.

What changed, besides the items that follow:

| request | before | now |
| --- | --- | --- |
| HTTP/1.1 without `Host` | `400`, `Connection: close`, no more | the `400` of Node, which is a response of its own: `Date`, and an empty chunked body except to HEAD |
| a request line that ends too early (`GARBAGE\r\n`) | taken for the beginning of one: no answer until the timeout | `400` at once, in whatever pieces it comes |
| a chunk with an extension of more than 16,384 bytes | read to its end | `413` |
| trailers of more than 16,384 bytes or 1000 fields | read and dropped | `431`, the limits of a head |
| `Content-Length` or `Transfer-Encoding` among the trailers, DEL in one | taken | `400` |

The second row was a mix-up of two CRs. The parser stops at the end of what it has, which it marks with a CR of its own
behind the bytes, and took a CR of the client in the request line for that one. It compares the position now, and not
the byte.

What stays different, 20 of the 140:

| request | `node:http` | uWS | why |
| --- | --- | --- | --- |
| two `Host` fields, also equal ones | the first counts | 400 | RFC 9112 3.2 wants the 400: a proxy in front may have taken the other |
| two spaces in the request line; `GET *`; two `Transfer-Encoding` fields | served | 400 | not what RFC 9112 allows, and read in two ways |
| no version in the request line, `HTTP/0.9`, `HTTP/2.0` | served, then closed | 400 | versions that uWS does not speak |
| the same `Content-Length` twice | 400 | served | RFC 9110 8.6 lets a server take it, and the length is clear |
| answers to HTTP/1.0, and a 417 | end with the connection; in chunks | have a `Content-Length` | uWS knows it. A client reads the same body |
| something behind `Connection: close`, and garbage behind a good request | 400 in place of the answer that is not sent yet | the answer, then, for the second, the 400 | no answer is lost ([http-protocol.md](http-protocol.md)) |
| a head of 70 kB | 431, then a reset | 431, then an orderly end | the same bytes, and a client can read them |
| `CONNECT` without `Host` | handed to `'connect'`, or closed | 400 | RFC 9112 3.2 asks for `Host` in every HTTP/1.1 request |
| a client that ends while an answer in front is pending | 400 in place of that answer | closed | what came behind it was not looked at yet |

## 2. A client that ends in the middle of a request

A client that announced 50 bytes, sent 5 and shut its side down can still read. Node tells it 400; uWS closed the
connection. Now the core asks the parser whether a request is under way (`HttpParser::isInsideRequest()`: a body with
bytes to come, or the beginning of a head that is more than empty lines), and sends the 400 that a malformed request
gets. If the response has begun it only closes, as Node does. For the application nothing changes: `onAborted`, or on
the layer `'aborted'`, the `ECONNRESET` error and `'close'`, as before.

Nothing of it runs before a client ends its side. Over TLS it does not help: there the end is a `close_notify`, at which
uSockets closes the connection without asking the core. `known.js` says so for the two scenarios.

## 3. CONNECT

`CONNECT example.com:443` names a host where other methods have a path. The parser refused that form. Now it takes it
for CONNECT alone, checks its characters as those of the host in an absolute URL, and gives such a request the path `/`,
so that `/*` matches it. `req.getFullUrl()` is the target as it came.

**Who gets it.** Only a route of `app.connect()` (or a `use()` in front of it), never one of `any()`. An app with
`any('/*', (res) => res.end('hello'))` would answer 200, and to the client of a proxy every 2xx says that the tunnel is
open: it would send the bytes meant for `example.com`, and uWS would read them as the next requests. So without a route
for it CONNECT gets its 400 as before. This is why a tunnel is told from `CONNECT /path`, which is routed like any
request, as it was. The flag costs no byte: the path of a tunnel is one constant of the class, and `isTunnel()` compares
the pointer.

**On the layer** the server has the `'connect'` event, `(req, socket, head)`, on the machinery of `'upgrade'`
([express-upgrade.md](express-upgrade.md)): `app.connect('/*')` hands the request to `src/express/upgrade.js`, which
takes the connection out of HTTP with `res.upgradeRaw()`. Neither the application nor the `'upgrade'` listeners see it,
also when it has an `Upgrade` field. Without a listener the connection is closed without a word. A proxy tunnel over it,
with bytes behind the request, in pieces, behind another request and with a body announced, is the scenario
`upgrade/connect`.

What differs from Node: CONNECT without `Host` or with two, and the targets `*`, `?x` and the empty one, are refused
with 400; and one that comes behind a request whose answer is pending waits for that answer, as everything that is
pipelined.

## 4. The trailers of a request

```js
res.onData((chunk, isLast, trailers) => { … });   // ['X-Checksum', 'abc123', …] with the last chunk, if any came
```

The decoder of chunked bodies checked the trailer section and dropped it. The parser now keeps where it began. Nearly
always it is the empty line alone, and then nothing else happens. If there is more, it is split into fields when its end
is here: from the buffer of the read itself, without a copy, if it came in one read, else from the string that also
collects a head that comes in pieces (the two never happen at once). The handler of the last chunk can ask for them
(`HttpResponse::getTrailers()` in C++), and the addon gives it the list as a third argument, in the order and spelling
of the client. Without trailers there is no third argument.

- **The limits are those of a head**: 16,384 bytes with the line ends and the empty line, and 1000 fields. More than
  that gets a 431, as a head does. Node has the same two numbers and counts only names and values.
- **`Content-Length` and `Transfer-Encoding` are refused with 400**, as by Node. A program that merges trailers into the
  headers must not find another length there. `docs/index.d.ts` warns of merging any.
- A bad field is found when the section is whole, not at its line.
- `Connection: close` as a trailer is data here; Node closes the connection after the answer.

On the layer `rawTrailers` is set from that list at the end of the body; `trailers` and `trailersDistinct` are made of
it when asked for. An object that somebody took from `req.trailers` before the end is filled then, as in Node.

## 5. The trailers of a response

```js
res.write(first);
res.endWithTrailers(last, `X-Checksum: ${sum}\r\n`);   // header lines, as writeHead() takes them
```

Trailers need chunks. `endWithTrailers()` sends the body in chunks for them, also one it is given whole, and leaves them
out where there can be none: the response has a `Content-Length`, the request is HTTP/1.0 or HEAD, the status is 204
or 304. Under Bun it ends the response without them, since `Bun.serve` has no way to send any.

On the layer `res.addTrailers()` is Node's own method, which checks the names and values and renders the lines. What was
missing is who decides on the chunks, and that is Node's rule with its odd sides: a body that `end()` gives whole has a
length and no trailers, unless the head was sent before, or a `Trailer` field announces them, or `Transfer-Encoding` is
set; and a `Trailer` field where no chunks can be throws `ERR_HTTP_TRAILER_INVALID`.

What differs: to HTTP/1.0 Node sends chunks, and trailers, if the application sets `Transfer-Encoding` itself; the core
never does. `addTrailers()` after `end()` is still sent while the end waits for a slow client. After a `writeHead(204)`
that threw for its `Trailer` field, a 500 sent in its place has its body; Node sends the head alone, and the client
waits for the rest.

## 6. The body of a request that asks for an upgrade

Node 26 reads the body that such a request announces into `req`, and emits `'upgrade'` at once, with what came behind
the body as `head`. Node 22 and 24 give everything behind the headers as `head`. The layer did the second on every
version, as `res.upgradeRaw()` gives the bytes as they come. On Node 26 they now pass a reader first (`bodyReader()` in
`src/express/upgrade.js`), if the request has a body: it takes a `Content-Length` or the chunks, hands them to `req`,
sets its trailers, and leaves the rest to the socket. `READS_BODY` is decided once, when the file is loaded, and the
file is loaded with the first request of this kind.

The reader is a generator, since the body can end in any byte of any read: it reads as if all bytes were there, and
`yield` waits for more. It has the limits of the core for a line and for all trailers (16,384 bytes), and takes the same
chunk extensions. 24,000 random bodies, a quarter of them damaged, in up to 60 pieces, were sent to it and, with a plain
POST, to the core: every body and trailer that both took was the same, and nothing was taken by the reader that the core
refused, but for a few bytes at the limit. It is stricter in one point, as Node is: a quote in an extension has to be
closed.

Two other ways were dropped. To read the body while the connection is still HTTP leaves the listener nothing to write to
until the body has come, and Node lets it answer at once. To decode in the raw socket of the core puts a second HTTP
body into code that is to know nothing of HTTP.

What differs: at chunks that are none the layer closes the connection; Node emits `'upgrade'`, never ends `req`, and
leaves the connection open and silent. While the body is incomplete Node gives the listener a `Duplex` of its own, the
layer always the socket.

## 7. Node 22

To Node 22 a response is finished as soon as nothing of it waits to be written, to Node 24 and 26 with its `'finish'`, a
turn of the loop later. It shows in three places: `writableFinished` is true right after `end()`, a second
`end(callback)` gets `ERR_STREAM_ALREADY_FINISHED` at once, and the response emits `'close'` before the request.
`finishesFirst` in `src/express/http.js` is a function that asks for TLS on Node 22, where the write takes longer and
the order is that of the later versions, and `() => false` on Node 24 and 26, which V8 inlines to nothing. It is asked
in `writableFinished` and when a request is destroyed. A large answer that is not all sent yet already counts as written
on Node 22, as uWS does not tell how much of it is left.

## 8. `rawHeaders` in the spelling of the client

The parser puts field names in lower case where they lie, 16 bytes at a time, and how the client had written them was
gone. To do so it works out which of the 16 bytes are capitals. Now it keeps that, for the first 64 characters of a
name, as the bits of one number beside it (`HeaderIterator::capitals()`): one store for each field, and nothing is
copied. A head that comes in more than one read is parsed again from its beginning, so the names of one that is not
whole yet get their capitals back first (`restoreCapitals()`).

```js
req.getHeadersWithCapitals();         // what getHeaders() returns, and one more item if a name is not written as Content-Type
req.getJoinedHeadersWithCapitals();   // what getJoinedHeaders() returns, behind the capitals of all names
```

The layer reads headers in these two ways, and both now bring the capitals along, because a program may ask for
`rawHeaders` long after uWS has dropped the request. `getHeaders()` looks every name up in a table of those it knows,
for the string it has of it; the table also has the capitals most clients write the name with, and only a request with
another spelling gets the extra item. `getJoinedHeaders()` looks nothing up, so there they always go along, 8 bytes for
each name. `req.rawHeaders` puts names and capitals together when somebody asks; everything else in the layer works on
the names in lower case, as before. The two old functions are unchanged.

Instructions per request, Node 26, median (min–max) of 14 starts of each, items 1 to 7 against all eight:

| | 1 to 7 | 1 to 8 | |
| --- | --- | --- | --- |
| raw API, hello world | 6,992 (6,988–6,996) | 6,998 (6,992–7,001) | +0.09 % |
| raw API, `post-json` | 25,411 (25,080–25,649) | 25,361 (25,121–25,517) | −0.2 % |
| layer, `text` (`res.send()`) | 21,785 (21,726–21,832) | 21,180 (21,159–21,229) | −2.8 % |
| layer, `write` (`res.write()` and `end()`) | 18,266 (18,227–18,486) | 18,357 (18,325–18,574) | +0.5 % |
| layer, `headers` (the handler reads them) | 36,103 (35,913–36,259) | 36,311 (36,093–36,460) | +0.6 % |
| the same from a proxy with HTTP/2 clients | 36,827 (36,787–37,153) | 37,317 (37,112–37,391) | +1.3 % |

The limit for this item was 0.2 % of the first line, 14 instructions, and the raw API stays below it. On the layer
`res.send()` saves 600 instructions, but a request answered by `res.write()` pays about 90, and one whose handler reads
the headers 200 to 500: more than those 14, if the limit is taken for the layer too.

- A first version cost 15 instructions for hello world (0.21 %). What made up for it is in the loop over the names:
  whether 16 bytes were all letters is passed on as that, where it was a length that had to be compared again, and the
  table that tells which bytes belong to the name holds the bit to set, which saves a constant and an operation.
- `text` gets cheaper by something that has nothing to do with spelling: `res.send()` has to know whether a request is a
  conditional one, and searched all of its headers for `if-`. `getJoinedHeadersWithCapitals()` goes through the names
  anyway and says whether one begins so.
- A proxy in front of HTTP/2 clients writes `Host` with a capital and the names of the client without, so nearly every
  request it sends has the extra item. At first that was set behind the finished array, taken off again in the layer and
  kept on the request, which cost such a request 2,500 instructions. Now it is in the array from the start and stays
  there, and its string is the one of the request before, if that was spelled alike.
- Two more fields in the constructor of the layer's requests cost 170 to 290 instructions for every one of them. What
  `rawHeaders` gave is therefore a field of only those that were asked.

What differs: of a name with more than 64 characters, the capitals behind those are not known.

## What it costs

The servers and the load generator of `benchmark/express` (100 connections, a core for each of the two), the base and
this tree in turn, every start of a server a new process: 0.9 s of warm-up and 1.2 s measured on the raw API, 1.5 s and
1.1 s on the layer. Median (min–max) of 20 starts of each, Node 26, gcc, all eight items.

| | | req/s | CPU per request, µs | instructions per request | |
| --- | --- | --- | --- | --- | --- |
| raw API, `text` | base | 112,240 (94,949–119,544) | 8.87 (8.34–10.44) | 7,014 (7,010–7,017) | |
| | now | 111,538 (104,335–119,870) | 8.93 (8.27–9.58) | 6,997 (6,992–7,000) | −0.25 % |
| raw API, `post-json` | base | 46,068 (41,681–49,063) | 21.61 (20.21–24.19) | 25,385 (25,108–25,601) | |
| | now | 45,077 (40,376–48,827) | 22.18 (20.48–24.76) | 25,378 (25,133–25,571) | −0.03 % |
| raw API, `write` | base | 103,893 (78,868–108,855) | 9.61 (9.18–12.78) | 10,050 (10,046–10,056) | |
| | now | 104,921 (86,587–110,212) | 9.53 (9.07–11.64) | 10,041 (10,036–10,045) | −0.09 % |
| layer, `text` | base | 55,596 (50,101–62,236) | 18.03 (16.06–19.95) | 21,729 (21,693–21,788) | |
| | now | 56,446 (49,840–59,920) | 17.86 (16.69–20.06) | 21,184 (21,147–21,272) | −2.5 % |
| layer, `post-json` | base | 21,326 (18,391–22,085) | 46.81 (45.68–54.36) | 59,164 (57,907–62,032) | |
| | now | 21,350 (19,992–22,846) | 46.61 (44.16–49.55) | 58,733 (58,112–59,640) | −0.7 % |
| layer, `write` | base | 63,850 (52,410–70,710) | 15.56 (14.14–19.08) | 18,235 (18,202–18,469) | |
| | now | 63,161 (31,705–70,217) | 15.86 (14.24–31.24) | 18,347 (18,315–18,554) | +0.6 % |

Requests per second and CPU time differ by less than from one start to the next. Items 1 to 7 alone, whose limit was
0.3 %: hello world 7,015 → 6,993, `text` on the layer 21,739 → 21,748. The rise of `write` on the layer is inside the
range of the base, but it came back in every measurement; 91 of the 112 instructions come with item 8.

A request pays for an item only where it uses it: the trailers hang on a chunked body, the 400 on a client that ends,
CONNECT on a pointer that `any()` compares, Node's version on constants.

The first version cost 34 instructions for hello world (+0.5 %) and 74 for `text` (+0.3 %), though nothing new ran for
either. Each had grown a function past what gcc inlines. What brought them back, found by comparing builds with symbols:

- The chunked half of `consumeBody()` is a function of its own that is not inlined (`consumeChunks()`), so that requests
  without chunks do not set up its frame.
- `internalEnd()` got no parameter for trailers; `endWithTrailers()` does its part before it.
- The check for a tunnel is at the handlers of `any()`, not in front of the router, where its flag took a register
  through the routing.
- `assumeCorked()` of the addon is forced inline: one more method that called it had put it out of line for all of them.

## Checked

- **Suites.** On Node 22, 24 and 26 the raw suites pass, Express's own tests (1261 of 1261), and the scenarios: 316 of
  319 as on Express over TCP and 308 over TLS, the others as `known.js` says, and 319 of 319 when `node:http` serves,
  with and without the addon. On Bun it is as before: 1251 of 1261 tests, and 198 scenarios as on Express over TCP, 196
  over TLS; the seven new ones are among the others there. The unit tests of the core pass, and the raw suites and
  Express's tests with a build by clang 18 too.
- **Sanitizers.** The addon built with ASan and UBSan ran the raw suites, Express's tests, the scenarios over TCP and
  TLS, and the other tests of `tests/express` on Node 26, without a report. One test of `tests/readfile.js` fails there,
  that memory does not grow: ASan holds back what is freed. With a small quarantine it passes.
- **The old parser against the new one.** Random and hostile requests went to both: pipelined, oversized, with chunked
  bodies and trailers, damaged at random places; whole, in random pieces, and one in seven of them cut at every byte.
  With the parser of items 1 to 7 that made 573,505 inputs and 20.1 million comparisons, with the final one 153,597 and
  5.4 million, both under ASan and UBSan. Everything that differed is one of the changes above, and nothing was read
  otherwise because it came in pieces.
- **Names.** In the same runs the capitals and the trailers of 41,000 requests were compared with what had been sent. On
  the layer, 7,000 random requests with 78,000 fields, read in six ways (in the handler, after the response, before
  `headers` and after), gave the same `rawHeaders`, `headers` and `headersDistinct` as Express on `node:http`, on Node
  22, 24 and 26.

## Reproduce

```bash
node tests/protocol.js && node tests/raw.js && node tests/request.js && node tests/engines.js
node tests/express/compat/run.js --only patterns/refused-requests      # and the other new ones, named at the top of this page
node tests/express/compat/run.js --only upgrade/connect                # and upgrade/request-body-forms; with --tls, --node-http
node benchmark/express/run.js --subjects uws,uws-express --scenarios text,post-json,write --rounds 1 --fresh
```
