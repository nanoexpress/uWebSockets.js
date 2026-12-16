# Bun adapter parity (`src/bun.js`)

What an application sees when the same uWS code runs on Bun (the adapter `src/bun.js` over `Bun.serve`)
and on Node (the native addon), what the adapter now does about it, and what it cannot do.

Six rounds. The first took the API as it was at `04b10e7f`. The second, on `d7fb6fd7`, took the
eight methods that the Express layer now sends nearly every response and reads every request through:
`respond()`, `writeHead()`, `writeInterim()`, `omitDate()`, `getHeaders()`, `getFullUrl()`,
`getBody()` and `etag()`. The adapter's side of them was written against the adapter as it was before
the first round. They now go through the same rules as `writeStatus()`, `writeHeader()` and `end()`:
one check of a status, one of a header value, one way to make the `Response`, one framing rule.
The third, on `f762d462` and then `a605ab3b`, followed the HTTP/1.1 items of the core (`http-protocol.md`)
and `uWS.readFile()`. The fourth (below, "Fourth round") is on `c1aa8cc5` with the tree `e64b7205` on
top of it (the addon's `res.respondWithETag()` and the layer's use of it, not a commit yet): the addon
now writes a lone surrogate as U+FFFD, sends CR, LF and NUL in a header value as spaces, throws a
RangeError for what is no status, checks the receiver and the arguments of every method
(`tests/api.js`), cuts a body to the length it announced, takes any token as a method and skips empty
lines before a request line. The known differences, the difference table and the native defects were
checked again against that addon, by the suites that test them and by the probes of the appendix; the
sections of the earlier rounds keep what they measured then, with a note where the addon has changed
since. The adapter follows the addon where Bun lets it, takes `respondWithETag()`, and the Express layer
gets its lines for Bun (`closesConnection()`, `beginWrite()`). The fifth (below, "Fifth round") is on `c1aa8cc5`
with the addon's patches of that time applied (`merged-all-on-c1aa8cc5.patch`, the submodule at `1ebb4ea` with
`merged-sub-on-1ebb4ea.patch`): what the addon gained since and the adapter did not have, `respondWithFile()`,
`pause()` and `resume()`, the server's lifetime (`us_listen_socket_ref()`, `closeIdleConnections()`) and
`getJoinedHeaders()`, and two questions about request bodies: what is left of one when its response ends, and
the bodies of up to 1 MiB that come in one piece. The sixth ("Sixth round", all of it below the known differences) is on
`c267d242` with the changes that were pending on it: the timeouts, request bodies as they come, a test that failed now
and then, and who decides each entry of `known.js`.

Tools: Bun 1.4.5 (`a7733435`), Node 26.15.0 (the suites also on 24.23.0 and 22.23.5), the addon built
from the tree of each round. Bun's sources for the claims about its router: `src/runtime/server/mod.rs` and
`packages/bun-uws/src/HttpRouter.h` of Bun 1.4.5.

## Known differences on Bun

For the user documentation: what `Bun.serve` decides and the adapter cannot change, one line each, as of
Bun 1.4.5 and the addon of `e64b7205`. Each was checked by an experiment (the tables below name it); the
ones checked again in the fourth round with `head-now.js` (appendix) say so. Those of the fifth round, about bodies,
files and the server, are against the addon of that round and name their probe.

Requests, decided by Bun before the application runs:

- The target is normalized: dot segments, `%2e` and backslashes are resolved (`/public/../admin` is served as `/admin`), and bytes over 0x7f are served percent-encoded (one that is no UTF-8 as `%EF%BF%BD`); the addon serves the target as sent, and answers 400 to such bytes (fourth round: `GET /\xff` gets 400 there, 200 on Bun).
- Methods: Bun takes the 36 methods it knows, in upper case. Any other token of letters and `-` (`FOOBAR`, `get`, `Post`) closes the connection without an answer, and one with other characters (`BAR!`, `X1`, `GET_PARAMETER`) gets 400; the addon hands every token to the application (fourth round: `BAR!` and `X1` reach `any()` there). `CONNECT host:443` gets 400 and the connection closed on both engines (Bun adds a `Date` and `Content-Length: 0`).
- Empty lines before a request line get 400; the addon skips them (fourth round).
- A DEL (0x7f) in a header value is taken; the addon answers 400 (fourth round).
- An absolute URL (`GET http://host/path`) is routed on its path as on the addon, but `getFullUrl()` is that path and query: Bun puts the Host header's host in place of the target's.
- A request pipelined behind one whose answer is not sent yet closes the connection without an answer to it or to those behind it, and an empty line there gets 400; the addon answers them in order. Behind a body of more than 1,460 bytes the answer is never sent in time, as the adapter looks at such a body a turn later (sixth round).
- A connection has 10 seconds (8 to 12) until its first request is there, whatever `open` and `head` of `setTimeouts()` say, and gets no 408 then; the head of a later request has what is left of `idle`. One that has sent nothing is never closed once its server has stopped (sixth round).
- HTTP/1.0 is served, but `isAncient()` is always false, the connection closes after every answer (also with `Connection: keep-alive`), a 1.0 request with `Expect: 100-continue` gets `100 Continue`, and a chunked 1.0 body gets 400.
- A head of more than 198 header lines gets 431; the addon takes 1000. Both answer 431 above 16,384 bytes.
- `OPTIONS *` gets 400; the addon serves it with `getUrl()` `*`.
- Two `Host` headers are served, the URL with the first, `getHeader('host')` with both joined by `, `; the addon answers 400. An absolute URL whose host has a character a host may not have (`http://exa<mple.com/`) is served; the addon answers 400.
- `HTTP/1.2`, `HTTP/2.0`, a bare LF as a line end and a request line with a space too many get 505; the addon answers 400.
- `Transfer-Encoding: gzip, chunked` gets 400; the addon takes it.
- A chunked body with trailers is answered before the trailers are read, which then get a 400 of their own, also those the addon refuses before the handler.
- A GET, HEAD or TRACE request has no body: Bun drops it, and `onData()` gets one empty last chunk (the adapter warns once).
- `forEach()`, `getHeaders()` and `getJoinedHeaders()` give the headers in Bun's order, and a header sent twice as one value joined by `, ` (`; ` for `Cookie`), which `getHeader()` gives too; the addon gives each line in order, `getHeader()` the first.
- `getBody()` gives `undefined` for a request with a body until `onData()` reads it: Bun reads every body after the head.
- What is left of a body when its response ends is dropped: `Bun.serve` reads no body after its response (a read fails with "The connection was closed." as soon as the response is handed over; Bun reads the rest and drops it, and the connection stays open). `onData()` gets no more of it and no last chunk, `onAborted()` is not called, as the response has ended, and so a `pause()` ends with the response. The addon reads on and hands it over (fifth round: an 8 MB upload answered one tick after its head, `late-body-probe.js`).

Responses, written by Bun:

- The reason phrase is Bun's: `writeStatus('202 Accepted Thing')` sends `202 Accepted`, an unknown code Bun's text (`299 HM`).
- Header names that Bun writes are in lower case, all headers are in Bun's order, and several values of one name go as one line joined by `, `, except `Set-Cookie`.
- A body without a `Content-Type` gets Bun's (`text/plain;charset=utf-8` for a string, `application/octet-stream` for bytes); the adapter sends pages (a body that starts with `<`) and bodies in parts without one, as the addon does.
- The framing is Bun's: a `Transfer-Encoding` of the application is dropped from a body given whole, which goes with its length (a coding such as gzip that the application applied is then not announced), and a `Content-Length` of the application from a body written with `write()`, which goes chunked (`tryEnd()` with the total keeps a length). A body begun with `beginWrite()` that ends without data goes with `Content-Length: 0`; the addon sends an empty chunked body.
- A `Content-Length` of the application that is not the length of the body is replaced by that length; the addon sends it as given (fourth round: `Content-Length: 3` and `end('hello')` send 3 and five bytes there).
- An answer to GET without a body (`endWithoutBody()`, `endWithoutBody(n)`, `respond(status, lines)`) says `Content-Length: 0`; the addon sends the length it is given, or none and keeps the connection (fourth round: `endWithoutBody(5)` sends 5 there, 0 on Bun).
- Every answer to HEAD says a length or `Transfer-Encoding: chunked`. The adapter says `Transfer-Encoding: chunked`, which promises no length, where none is known (`endWithoutBody()`, `respond(status, lines)`, a body in parts), and Bun says `Content-Length: 0` for `end()` without a body; the addon then says neither (fourth round).
- A 204 drops a `Content-Length` of the application, also the one `endWithoutBody(n)` gives; the addon sends it, which RFC 9110 does not allow on a 204.
- `writeInterim()` sends nothing: `Bun.serve` cannot write a 1xx ahead of the response.
- `omitDate()` works on HEAD only: Bun writes a `Date` on every other answer (one of the application's replaces it).
- A request that asks to close (`Connection: close`, HTTP/1.0) is closed after its answer, which does not say `Connection: close` (the addon's `respond()` and `writeHead()` say it); for HTTP/1.0 no form of the request tells the adapter. The Express layer says it where it has read the request's headers.
- `close()` resets the connection (ECONNRESET) where the addon ends it with a FIN; to HEAD, which Bun answers without a look at the body, no answer goes and the connection is closed after up to 4 seconds, Bun's shortest timeout.
- The head goes out with the first part of the body, not before: `writeHead()` and an empty `write()` send nothing until there is data or an end (the addon sends the status line and the headers so far).
- `respondWithFile()` hands the file to Bun (`Bun.file()`, which Bun sends with `sendfile` over TCP) and returns false, with nothing written, where Bun would not send the head as written: without a `Content-Type` (Bun takes one from the file's name and makes a part of a file 206), with a type to which Bun adds a `Content-Disposition` of its own unless the lines have one (all but `text/`, `image/`, `audio/`, `video/` and `font/` types and `application/json`, `application/geo+json` and `application/wasm`, in lower case: 766 of the 1015 types of mime-db), and to a request with a `Range`, unless the status is 206 (Bun applies it to a whole file). The `Content-Length` is Bun's, in lower case. Bun tells nothing of how far the file is or of its end (`request.signal` tells of a client that leaves while it is sent, not of the end): the callback is called with true before the method returns, a client that leaves later is not reported, and `close()` does not stop the file; what is left of the request's body is dropped, as after any response. Bun opens the path again to send it, so what is at the path then is sent (the addon sends the file it opened in the call). Through the Express layer a large file of `res.sendFile()` or `express.static()` has so ended (`'finish'`, the callback) once Bun has it, a client that leaves gets no `ECONNABORTED`, and `destroy()` does not cut the file; the layer streams it instead where the response has a timeout or the request's body is still coming (`known.js`, `patterns/large-files`). Fifth round: `bunfile-probe.js`, `disposition-probe.js`, `signal-probe.js`, `tests/sendfile.js`.

WebSocket:

- A message over the size limit gets a close frame 1009 from Bun (the addon drops the connection, 1006), and its fragments are dropped with it, not closed one by one.
- `dropped()` is called for `send()` but not for a message of `publish()`, which Bun publishes natively.
- During the subscription events of a closing socket, `numSubscribers()` no longer counts it; a message published right before a hard `close()` is delivered (the addon drops it); the reason text of a 1006 close is Bun's (`""`).

Files (`uWS.readFile()`), decided by Bun's `fs`:

- The nanoseconds of the four times in the stat are taken from Bun's milliseconds, which is all Bun gives: they are within about 0.12 µs of the addon's. The other numbers are the same.
- An error is the one Bun's `fs` gives for the step (stat, open, read): the addon's `code`, `errno` and `syscall`, but the properties in Bun's order and no `stack`; the empty path and a read that fails have no `path`, and a path longer than 4,096 bytes gets `ENAMETOOLONG` from `open`, without a `syscall`.
- Async hooks see no `uWS.readFile` resource, as Bun runs no async hooks; `AsyncLocalStorage` keeps the store of the call, as on the addon.

TLS (`SSLApp`):

- No `addServerName()`, `removeServerName()` or `missingServerName()`, and `domain()` gives the app itself, one router for every name: `Bun.serve` takes its certificates when it starts, `reload()` takes none, and nothing is told of a name it has no certificate for.
- No `getX509Certificate()`, and a client certificate is not asked for: `Bun.serve` gives a handler no certificate of the client, so asking for one (Bun's `requestCert`) would give the application nothing.
- `ssl_prefer_low_memory_usage` is ignored. Bun's `lowMemoryMode` is the same OpenSSL mode, but nothing a client or the application sees tells it, so it is not passed on untested.

The server:

- `closeIdleConnections()` closes what the addon closes (connections that have their answer and have not begun another request), but returns the number of requests in flight, each on a connection that is left: Bun counts no connections, so there is no `getConnections()` and no `closeAllConnections()` (fifth round: `idle-probe.js`).
- `us_listen_socket_unref()` lets the process end although connections are open, as Bun's `unref()` of a server does; on the addon they keep it going until they close (`unref-probe.js`).
- The `close()` of an app stops its servers with Bun's `stop(true)`, which closes every connection at once: an answer that has ended but is not all sent yet is cut. So the `close()` of the Express layer's server, which closes the app once no request is in flight, cuts such an answer on Bun, where Express on node:http lets it arrive (`tests/express/lifecycle.js`, "close() while a large answer is sent: it arrives whole").
- `idle` and `stall` of `setTimeouts()` are 251 seconds at most, and `request` holds for a request whose body is read; the 408 has a `Date` and `Content-Length: 0`. On a unix socket none of them does anything, by Bun's source (sixth round).

Not on Bun: `H3App`, `filter`, `addServerName`/`removeServerName`/`missingServerName`/`domain` (one router), `adoptSocket`, app descriptors, and values shared between threads (`setString()` and the like).

Left to Bun on purpose, for their cost (the adapter could change them):

- An untyped string or bytes body that is not a page keeps Bun's `Content-Type`: sending every untyped body without one costs +55 % per request (a direct stream).
- A request body of up to 1,460 bytes with a `Content-Length`, which fits into a packet, comes in one `onData()` call once complete, and an upload aborted before its end delivers none of its data: `Bun.serve` hands over both as they come, but in parts such a body costs 53 to 86 % more CPU per request (fifth round). Longer ones come as on the addon (the sixth round has what else could be done, and what it costs).
- The Express layer leaves out `Connection: keep-alive` and `Keep-Alive: timeout=5`, which it sends on Node: 5 % more CPU per request on Bun (sixth round).
- `respond()` and `writeHead()` do not say `Connection: close` to a client that asked to close: reading its header makes Bun build the request's `Headers` for every answer, +14 to +17 % per `respond()`. The Express layer, which reads them for most answers anyway, says it on Bun where it has.

Kept on purpose for other reasons (the adapter could change them):

- Body chunks (`onData()`) and a body collected whole (`collectBody()`) can still be read after the callback; the addon detaches them when it returns (a collected body only when it came in one piece), so a chunk kept without a copy reads as empty there. Detaching them on Bun too would turn that missing copy into lost data on both.

No longer differences (fourth round; each has an engine check): a lone surrogate goes as U+FFFD on both, and
`etag()` of such a string is the same (the addon wrote WTF-8 before); CR, LF and NUL in a header value go as
spaces on both; what is no status throws the addon's RangeError on both; an empty `write()` begins no body on
both, so a body given to `end()` after it goes with its length (the adapter started chunks).

## Sixth round

The base is `c267d242` with the changes that were pending on it then (the connection object, the timeouts of the addon,
tracing), `uWebSockets` at `269eb93` with its own; "before" is that tree on Bun, "now" this delivery on it. Bun 1.4.5
(`a7733435c`), Node 26. It took a test that failed now and then, and the differences from Express that the adapter
decides and not `Bun.serve`: the timeouts, request bodies as they come, and what else of `known.js` is its doing.

### The test that failed now and then

`tests/tls.js`, "a client that goes away in the middle of an answer by chunks, with close_notify": `0 aborted` in some
runs. Three causes, the second of them the adapter's:

1. **The answer was too short to be in the middle of.** The kernel takes 6.3 to 8.4 MB for a client that does not read
   (what the server may send and what the client may receive), and the answer had 8.39 MB. When the server wrote once
   more before it read that the client was gone, all of the answer was with the kernel: it was complete, and nothing was
   aborted. Answers of 4, 5 and 6 MiB ended so in 60 runs of 60, longer ones in none of 60 on an idle core; with three
   busy processes on it 6.5, 7 and 7.5 MiB did in 5, 6 and 1 of 60.
2. **The adapter lost an abort.** `tryEnd()` said that the answer was done as soon as Bun had its last part, also while
   that part waited for the client, and nobody was told of a client that left then. The addon says so when the part is
   written. Now `tryEnd()` is done when the last part is through, and an application whose `onWritable()` has nothing
   left to offer gets its end all the same (`_allTried`, `_drained()`).
3. **The two cases beside it raced a timer.** Their client left 5 ms after its request, and the server answered after
   20 ms: on a busy core the answer was out first.

The test now waits for what it is about: the answer is 256 MiB, which no kernel takes, and the request that is left
pending is never answered, and left once the server has it. `tests/engines.js` has the abort that was lost, which fails
on the adapter as it was.

It was made to fail with busy processes on the same cores (`taskset`):

| | runs | failed |
| --- | ---: | ---: |
| all of `bun tls.js` as found, on six cores with two runs and four busy processes each | 204 | 90 |
| the same, test and adapter as they are now | 204 | 0 |
| the case alone, on one core with three busy processes: the test and the adapter as found | 1,000 | 13 |
| the test as found, the adapter as it is now | 1,000 | 7 |
| the test as it is now, with either adapter | 1,000 each | 0 |
| the test as found with the addon on Node, beside 0, 3 and 5 busy processes | 1,000 each | 0 |

Of the 90 the reported case failed in 6, its two neighbours in 43 and 61.

### Timeouts

What Bun has is `server.timeout(request, seconds)`: whole seconds up to 255, looked at every 4, for the connection from
then until its next request; it has no effect once the response has ended. With it the adapter now has `setTimeouts()`,
`setStall()` and `omitKeepAlive()`, and the layer's `keepAliveTimeout`, `requestTimeout` and `timeout` do on Bun what
they do on Node:

| | before | now |
| --- | --- | --- |
| an idle connection | closed after 10 s | after `keepAliveTimeout`, 251 s at most; 0: never |
| an upload that pauses for 13 s | cut | goes on |
| a body that does not come within `requestTimeout` | closed | 408, then closed |
| 24 MB for a client that stops reading for 16 s | cut at 12 s, after 2,614,080 bytes | all of it; the idle connection closed 12 s later |

`Bun.serve` decides the rest (`api/timeouts` and `api/timeouts-none` in `known.js`): a connection has 10 s (8 to 12)
until its first request is there, which neither `idleTimeout` nor anything else changes, and the head of a later request
what is left of the idle time, so `headersTimeout` does nothing and a silent connection gets no 408. Bun adds a `Date`
and `Content-Length: 0` to the 408 of the adapter. A `keepAliveTimeout` that is set after `listen()` comes after Bun's
server has started with the 10 s, so the adapter sets the time for each answer; that does not show (`text` through the
layer 40.52 (38.50–43.14) → 41.22 µs (37.28–45.45), +0.4 % instructions, `post-json` 82.16 (79.78–88.14) → 80.72
(78.60–85.66), −0.2 %).

`Connection: keep-alive` and `Keep-Alive: timeout=5`, which node:http and the addon send, are there on the raw API
(`setTimeouts({ keepAlive })`). The layer leaves them out on Bun: whether an answer has to have them makes Bun build the
`Headers` of every request, +18.7 % CPU (`text`) and +13.6 % (`post-json`) on the raw API, +5.7 % and +4.5 % through the
layer.

On a unix socket `server.timeout()` does nothing, by Bun's source (not tried, as the machine did not let a test connect to
one): an answer that takes longer than 8 to 12 s may be cut there, as before. `idleTimeout: 0` for `listen_unix()` would
end that, and the closing of idle connections with it.

### Request bodies as they come

The adapter read a body with a `Content-Length` of up to 1 MiB whole (`request.arrayBuffer()`), so an aborted upload
handed over nothing and two pieces came as one. Now:

| a body | is read | |
| --- | --- | --- |
| of up to 1,460 bytes, which fit into a packet; `collectBody()` up to 1 MiB | whole, by the handler, as before | nothing comes of one that is aborted; a request behind it in the same packet is answered |
| of up to 1 MiB | a turn of the loop later: whole if it is here, else as it comes | what came before an abort is handed over; a request behind it in the same packet is not answered |
| longer, or in chunks | as it comes, as before | |

Reading every body in parts had cost 53 to 86 % more for a small JSON POST (fifth round), for the stream. The second way
does without one for a body that is here:

- Bun hands over what came with the head after the handler has returned and its microtasks have run, and tells nobody.
  At the next `setImmediate()` it is there, all of it if the client sent it so.
- Nothing public tells whether a body is whole, and one that `arrayBuffer()` has taken cannot be read in parts any
  more. But a copy can be asked: `Bun.peek.status(request.clone().arrayBuffer())` is `fulfilled` for a body that is
  whole, and gives its bytes; where it is not, `request.body` still has all parts (`_arrive()`).
- The requests of a turn share one `setImmediate()`, 16 at a time (`arrived()`). Their bodies are then read and
  answered one after the other in one callback, where each had one of its own. Each is read in the `AsyncLocalStorage`
  context of its own request.

**Why not for all bodies.** Bun reads on behind a body in the same turn. What a client sends there before it has its answer
is served if the answer is out by then, which takes a body that was asked for in the handler. Else Bun closes the
connection at the second request, or answers 400 to a line end:

| answers, of those expected (`express.json()`, `res.json()`): a line end behind the body / two requests in one write | Express | before | now |
| --- | ---: | ---: | ---: |
| POST of 200 bytes, answered at once | 1 / 2 | 1 / 2 | 1 / 2 |
| POST of 3,000 bytes, answered at once | 1 / 2 | 1 / 2 | **0 / 0** |
| any of them, or a GET, answered a turn or 5 ms later | 1 / 2 | 0 / 0 | 0 / 0 |

`tests/request.js` ("two requests in one packet") asks for that with bodies of 3 and 5 bytes, and it is why small ones are
read as before: asked for in the handler, a body comes whole from `arrayBuffer()` or in parts from a stream, and no third
way was found in Bun's source. A body that fits into a packet comes in parts only from a client that sends it so.
Longer ones lose what is sent behind them (`patterns/pipelining-bodies`, in `known.js`). That concerns clients that do
not wait for the answer to a POST, which RFC 9112 9.3.2 tells them to, and applications that answer without waiting for
anything: all others had it before.

**What is left to decide.** With `PACKET = 0` in `src/bun.js` all bodies are read the second way. A JSON POST of 200 bytes
then takes 44 % less CPU time than before at 100 connections, as one callback answers several: 34.86 µs (34.39–40.15) →
19.47 (19.24–19.88) on the raw API, 81.06 (78.49–82.36) → 45.49 (44.09–48.45) through the layer, 2 and 7 % more at two
connections; and `patterns/abort-upload`, `abort-upload-json` and `events-order` agree as far as bodies go. The price is
the first line of the table above, and that assertion of `tests/request.js`.

CPU time of the server per request (µs; "Cost" below says how it was measured), `onData()` on the raw API and
`express.json()` in the layer:

| JSON POST | raw API: before | now | layer: before | now |
| --- | ---: | ---: | ---: | ---: |
| 200 bytes | 36.07 (35.15–36.63) | 36.81 (35.30–37.18), +2.1 % | 80.90 (78.31–82.90) | 79.96 (78.89–81.54), −1.2 % |
| 2 kB | 40.91 (40.57–45.54) | 27.51 (25.79–29.22), −32.8 % | 88.34 (87.15–95.99) | 56.85 (54.25–58.52), −35.7 % |
| 8 kB | 52.67 (49.24–54.90) | 39.51 (38.55–41.20), −25.0 % | 96.48 (94.61–104.66) | 75.42 (71.16–78.81), −21.8 % |
| 20 kB | 59.38 (58.65–60.01) | 56.67 (55.36–59.87), −4.6 % | 113.99 (112.13–118.92) | 107.91 (104.58–110.74), −5.3 % |
| 64 kB | 102.12 (100.19–105.16) | 125.57 (124.71–133.55), +23.0 % | 214.45 (211.68–224.09) | 278.42 (253.36–329.13), +29.8 % |
| 100 kB | 130.65 (128.23–133.69) | 162.23 (154.36–166.08), +24.2 % | 266.96 (249.35–277.16) | 386.93 (383.76–406.78), +44.9 % |
| 250 kB, 32 connections | 278.54 (266.72–320.70) | 355.97 (334.01–419.13), +27.8 % | — | — |
| 1 MB, 8 connections | 1,083.73 (1,034.26–1,334.09) | 1,496.57 (1,415.72–1,888.43), +38.1 % | — | — |

Up to 20 kB the one callback for several bodies gains more than the copy and the wait cost. Larger bodies are out of the
processor's caches when they are read a turn later. `express.json()` takes 100 kB at most, so the layer was not
measured beyond. At two connections no callback answers several, and what is left is the cost: 2 kB 45.65 (45.35–45.89) →
51.49 µs (50.66–51.94), 8 kB 48.85 (47.81–51.41) → 55.17 (54.60–57.27), and through the layer 87.85 (87.09–89.37) → 93.85
(92.54–94.26) and 95.42 (94.03–96.63) → 101.59 (100.66–105.36): 6 µs for a POST of more than a packet.

What else was tried, for a whole body of 200 bytes on the raw API (36 to 39 µs per request as found, in each call):

| | µs | |
| --- | ---: | --- |
| a turn later, the stream read with `for await` | 29.9 | |
| a turn later, the stream read with `readMany()` | 28.1 | |
| **a turn later, the copy asked** | **21.1** | |
| a turn later, `arrayBuffer()` without a look | 18.9 | an aborted upload hands over nothing |
| `Bun.inspect(request)` to tell a whole body | +12 % | four times the instructions |
| one `setImmediate()` for each request | +28 to 33 % | layer +60 % |
| at most 4, 8, 16, 32 in one go, against no limit | +12, +4.5, +0.3, +0.1 % | layer +14, +8.7, +1.1, +3.6 % |

And for larger ones, against the base: read as a stream from the handler, 20 kB +58 %, 64 kB +38 % (layer +35 %), 1 MB
+47 %; as a stream a turn later without a look, 20 kB +30 %, 64 kB +40 % (+26 %), 250 kB +69 %, 1 MB +53 %. A look that
finds only a part is not lost: bodies in two halves 1 ms apart cost less with it on the raw API (64 kB +41 against
+50 %, 1 MB +33 against +55 %) and more in the layer (64 kB +32 against +16 %).

In the layer, the end of a response that waits for the rest of a body (`waitsForBody()`) now has that body come also where
nobody reads on: before, it came whole in any case (`patterns/early-answer-unread`).

### The Bun entries of `known.js`

Of the 44 entries on the base, each sorted by who decides it. What is said of Bun was checked against a server of
`Bun.serve` alone (`serve-alone.mjs`, appendix: run it with a later Bun to see which entries can go) and in Bun's
source where that says more.

| entries | decided by | what became of them |
| --- | --- | --- |
| An upload that is aborted hands over none of its body; a body sent in two pieces comes in one `'data'` event | `src/bun.js` | fixed for bodies over 1,460 bytes (`software/tus-upload` is out); the entries now say "of up to 1,460 bytes", see above |
| `write()` returns false later than with node:http | `src/bun.js` (a mark of 256 kB) | fixed, gone: the mark is 64 kB, as Node's |
| The timeouts of the server do nothing but `timeout` | `src/bun.js` | fixed but for what Bun decides, which is the entry now: "The head of a request has no time of its own" |
| CONNECT gets 400 | `src/bun.js`, as the addon | kept: Bun would hand it over, but the raw API does the same on both engines |
| `Connection: close` asked for is not said where the headers were not read | `src/bun.js` and the layer, for its cost | kept (+14 to 17 % per `respond()`, fourth round) |
| Pipelined requests | `Bun.serve`: it closes the connection before the adapter is told | reason corrected |
| What follows a body of more than a packet (new) | `src/bun.js` and `Bun.serve` | see above |
| One socket object per request; the state of a socket; `getConnections()`; a connection that sent nothing; `closeAllConnections()` over TLS | `Bun.serve`: a server has no event and no count of connections, only `requestIP()` | reasons of the first and fourth corrected: two requests share an address and a port, as may the next connection; once its server has stopped, Bun never closes a connection that sent nothing |
| `close()` closes a busy connection after its answer | the layer's listener for Bun (`_closeConnections()`) | reason corrected: it was said to be Bun |
| No `'upgrade'` event (28 scenarios) | `Bun.serve`: `upgrade()` makes WebSockets only, and nothing gives the socket | kept |
| `writeContinue()`, `writeProcessing()`, `writeEarlyHints()` | `Bun.serve` has no interim answers | kept |
| HEAD without a length; the length of a body left out; a `Content-Length` that does not match; 204 with a length or a coding | `Bun.serve` writes the framing: one of the two to every HEAD, the length of the body to all else, none to a 204 | kept |
| A body without `Content-Type`; the reason phrase; fields joined, in a response | `Bun.serve` | kept (a stream sends no type, for +55 %) |
| A connection the application destroys is reset | `Bun.serve`: an answer ends early only so | kept |
| The normalized target; `OPTIONS *`; HTTP/1.0; unknown methods; the body of a GET; fields joined, in a request; no `Host`; trailers; a body cut short by a half-close | `Bun.serve`, before the application runs | kept |
| An upload of more than 1 MB, or in chunks, answered before it has come | `Bun.serve` gives nothing of a body after its response; the layer waits for up to 1 MB | reason corrected: the layer keeps what is not read on |
| A large file has ended once Bun has it | `Bun.serve` tells nothing of a `Bun.file()` on its way | kept |
| JavaScriptCore's messages; the type of a Web `Response`; graphql-yoga and h3; serverless-http; `undici.stream()` | Bun, not its server | kept |
| `addTrailers()`; over TLS the order of `'close'` and of the second `end()`, `maxRequestsPerSocket` | the layer, the same on Node | kept |

### `lifecycle.js` and Express's own tests

`bun tests/express/lifecycle.js` compares with Bun's own node:http, which is the odd one out in many cases. Compared with
Express on Node, the layer on Bun does the same in 35 of the 58 cases. None of the 23 others is the adapter's:

- **`Bun.serve`** (8): the backlog; a connection that has not asked yet; what the server is; `getConnections()`; `close()`
  in an `'upgrade'` listener; `unref()` with a connection open and with an upgraded one; `close()` with an upgraded
  connection of another process.
- **The layer's listener for Bun and Windows**, `src/express/uws-listener.js` (8): `0:0:0:0:0:0:0:1` is not shortened;
  `ipv6Only`; what `listen()` throws; `signal`; `listen()` right after `close()`; `reusePort`; the order of `close()`; an
  idle and a busy connection.
- **The fields of the engine's error objects** (4): an address that is taken; `listen()` twice on any address, and on a
  server that listens; `close()` of one that never listened.
- **The test cannot run on Bun** (3): a file descriptor (`net._createServerHandle()`); the errors of `listen()`; a name
  with several addresses.

`bun tests/express/run.js` fails the 10 it failed, all Bun's: five get the target with `..` resolved, one sends the body
of a GET, and four send an empty body in chunks, for which Bun writes `Content-Length: 0`, however it is given (13 ways).

### Cost

`benchmark/express` (its scenarios, server and load generator) with the starts of the servers in turn, as one start is up
to 10 % slower than the next of the same build: seven starts for each side, 2.5 s of warm-up and 2 times 1.5 s measured
in each, `benchslot`, 100 connections (for the sizes of a body five starts and 2 times 1 s). CPU time (user and system)
and instructions per request, the median and the range of the starts.

| | | before, µs | now, µs | instructions |
| --- | --- | ---: | ---: | ---: |
| raw API | `text` | 13.42 (12.87–13.88) | 13.79 (13.02–15.34) | +0.6 % |
|  | `post-json` | 37.19 (35.74–38.49) | 37.59 (36.45–42.08) | +0.3 % |
|  | `write` | 22.97 (22.33–25.62) | 22.91 (22.41–24.42) | +0.3 % |
|  | `static` | 58.54 (57.92–60.00) | 58.88 (56.60–62.75) | +0.1 % |
| layer | `text` | 38.46 (35.80–40.32) | 37.55 (36.53–40.17) | +0.2 % |
|  | `post-json` | 80.90 (78.31–82.90) | 79.96 (78.89–81.54) | +0.2 % |
|  | `write` | 43.56 (41.94–46.55) | 43.68 (42.47–45.97) | +0.1 % |
|  | `static` | 141.99 (136.32–146.81) | 139.66 (137.08–159.11) | −0.9 % |

All of it is within the spread of the starts.

### Checks

| | before | now |
| --- | --- | --- |
| `runtests bun` | pass, 10 checks of `flow.js` among them | pass, 52 of `flow.js` |
| Express's own tests on Bun | 1,251 of 1,261 | the same |
| the harness on Bun | 198 of 312 as Express, 114 as `known.js` says | 200 of 314, 114 |
| the same over TLS | 196, 116 | 198, 116 |
| the same on `node:http` (`--node-http`, without `known.js`) | 255 of 312 | 257 of 314 |
| `security.js` | 72 passed, 7 known | the same |
| `tracing.js` | 16 passed, 2 skipped | the same |
| `node-server.js` | 423 checks, 2 differences | the same |
| `lifecycle.js` | 17 of 58 failed | the same |
| `node-headers.js`, `node-prototypes.js`, `uws-app.js`, `socket-io.js`, `engines.js`, the typings | pass | pass |
| Node 26: `runtests node` | not run | pass |
| Node 26: the harness, and over TLS | 302 and 296 of 312, by `docs/express.md` | 304 and 298 of 314, the others as `known.js` says |

New in `tests/engines.js`, on both engines: the abort and the end of a last part that waits, the halves of a body of 2,000 and
of 100,000 bytes as they come and up to an abort, `collectBody()` of a body in halves, and the `AsyncLocalStorage` of 40
requests. In `tests/flow.js`: the timeouts that Bun lets the adapter set, over TCP and TLS. Scenarios:
`patterns/early-answer-unread` and `patterns/pipelining-bodies`.

Over TLS five scenarios gave a handshake and a request 20 or 30 ms to arrive, or 31 MB 200 ms, which a busy machine does
not keep. They wait for the event now: `patterns/abort-upload-json` (4 of 30 runs had failed, with either version),
`middleware/compression-stream-flush`, `middleware/morgan-aborted`, `patterns/abort-before-response` and
`patterns/large-files` (with a load of 45 to 66 on 36 threads, 19 of 32 runs had failed with either version; now 0 of 32).
The client of `patterns/keepalive-unread-body` sent its last request into the middle of its own chunked body, for which
both sides answer 400 unless one of them is slow; it sends all of the body first now, and both answer 404.

The adapter as found and as it is now, in one process, got the same 25,002 random exchanges (10,001 over TCP, the others
over TLS): bodies of 0 to 2 MB whole, in up to five pieces, in chunks and cut by an abort, read by `onData()`, `onDataV2()`,
`collectBody()` or not at all, with pauses, and answers of 0 to 1.5 MB given in nine ways. The answers were the same (the `Date`
aside, and the chunks joined) and the app got the same bytes: in more pieces in 3,368 of them, with more of the body before an
abort in 1,083, never with less. In 4,244 the answer was given before the body had come, and the two race each other: 3,953
clients got it with either.

## The difference table

Status: **removed** (the test in `tests/engines.js` that covers it, passes on both engines, fails on the
adapter as found), **cannot** (the experiment that shows it), **layer** (diff below), **native**
(reproduction below), **addon bug** (the addon is wrong, the adapter right).

### From the raw comparison (section 1 of the task)

| Difference | Status | Evidence |
|---|---|---|
| `content-type` added by Bun | partly removed: pages (body starting with `<`) and bodies in parts go out untyped; other untyped bodies keep Bun's type | `wire: a page without a content-type has none`, `wire: a page in bytes`. Untyped on every body costs +55 % per request (a direct stream; below) |
| status text | removed for the code (100–999, was: 200–599 only, then a throw); the text is Bun's: cannot | `wire: the status ${code}`. Experiment: `statusText` in the init, `Response.json(null, s)`, a clone with a new init: Bun writes its own phrase in every form |
| framing (length/chunked) | removed where it was wrong (lost length of parts, wrong `Content-Length: 0` on HEAD); the rest: see the rule | `wire: write() and end()`, `wire: beginWrite() and end()`, `wire: tryEnd() in parts has the length`, `wire: tryEnd() with another total has all parts`, `wire: HEAD has a date, and no length it was not given` |
| header order, spelling | cannot | `Headers` in every form (record, pairs, `Headers`) is reordered and lower-cased by Bun; `Content-Length`/`Date` are written by Bun's C++ |
| duplicate headers joined (response) | cannot (except `Set-Cookie`) | `Headers.append` joins; pairs and records the same |
| duplicate headers joined (request), `getHeader()` of a header sent twice | cannot | `request.headers` (and `toJSON()`, `entries()`, `getAll`) only exposes the joined value; `getAll` is `Set-Cookie`-only |
| `forEach` order | cannot | as above: no form keeps the order received |
| `Connection: close` echoed | removed: `end(body, true)` wrote it also where the client had said `Connection: close`, where the addon leaves it out (uWS: a request `connection` header of 5 characters) | `wire: Connection: close where the client has not said it`; raw class `connection header added` 86 → 0 |
| `close()` resets the connection | cannot after the head was sent; before it: FIN on both | Bun ends a stream with an error by RST; `controller.end()` sends a well-formed end; there is no half-close. `wire: close() on HEAD` |
| the empty topic throws | removed | `ws: the empty topic` |
| the 1006 close reason | cannot | the reason text is Bun's (`""`) |
| `onAborted` only on the adapter (37 seeds) | removed: answers in parts that have no body (HEAD, 204, 304) reported an abort when Bun cancelled their stream | `wire: an answer without a body is not aborted`; raw classes `nothing / aborted` 339 → 9, `aborted / nothing` 138 → 43 (races of clients that close) |
| 9 upgrade sessions answered differently | removed: header values Bun refuses threw out of `upgrade()` (connection reset) | `ws: a line end in a header value of the upgrade` |
| 249 requests: the addon closes, the adapter answers 404 | mostly removed: unknown and lower-case methods (`FOOBAR`, `get`) reached the adapter as `GET` through a second registration of a `ws('/*')` route, and are now closed by Bun as the addon closed them then; the 24 left by the first round are removed in the second ("The 24 requests" below). Since `c1aa8cc5` the addon hands every token to the application, so these are answered there and closed on Bun: cannot (known differences, "Methods") | raw class `no answer on the addon (FIN), answered on the adapter` 1,276 → 24 → 0; compat `patterns/methods-invalid` 30 → 17. Related addon defect: native repro 10, fixed since |
| a Host header that is not a host changed the path: with `Host: ?`, `GET /public/xx/admin` ran the handler of `/admin` (security review R2) | removed: the path is the whole of `request.url` where Bun gives the path alone; served where the addon answers 400 (listed) | `wire: a Host header does not change the path`. All Host forms: below the appendix's `bl-raw-target.js` |
| the target normalized: `/public/../admin`, `/%2e%2e/admin`, `/public\..\admin` reach `/admin` (R3) | cannot | `bl-raw-target.js`: `request.url` is `http://x/admin` for all four; no form of the request gives the target as sent, except a Host that is no host and `node:http` on Bun (+92 % per request) |
| R10: a `maxPayloadLength` per WebSocket route; `collectBody()` reading all of a large body before its 413; `pause()`/`resume()` doing nothing | removed (before the review reached this tree) | `ws: each route has a limit of its own`, `wire: collectBody() over the limit`, `wire: a body that pauses for 13 seconds`. The same three sent by a raw client to both engines: 1 MB to a 1024 route is not delivered on either engine (the addon closes 1006, the adapter 1009); a 100 MB upload to `collectBody(1024)` gets its 413 after 2.6 MB (addon) and 6.5 MB (adapter), rss +1 MB on both; no data while paused on both |
| `PROPFIND`/`QUERY` etc. dropped where `any('/*')` and other routes are both registered (also on the adapter as found) | removed | `wire: any('/*') is for rare methods, too`. Cause: Bun registers the fetch fallback only for the methods that have no route, and only knows nine; the adapter gives `/*` a function route, which Bun registers for every method it knows |
| a body with HEAD, with 204 | addon bug, fixed in the third round | native repro 6 |
| `getMethod()` lower-cases in place | addon bug, fixed in `c1aa8cc5` | native repro 4 |
| `getQuery(key)` decodes in place | addon bug, fixed in `c1aa8cc5` | native repro 5 |
| `WebSocket.getRemoteAddressAsText()` empty | addon bug, fixed in `c1aa8cc5` | native repro 11 |
| an empty `write()` before `end(body)` (found in the third round: 230 requests): the addon ignores it and sends the body with its length, the adapter of the third round started chunks | removed in the fourth round: the layer begins its bodies in parts with `beginWrite()` (applied, "Needs the layer"), and the adapter ignores an empty `write()`, as the addon and the adapter of `c1aa8cc5` do | `wire: an empty write(), then end() with a body` (a guard: `end()` in a later tick, where Bun has the head); raw class `framing: length / chunked`, all 230 with only empty writes before `end()` |
| a body chunk of `onData()`, or a body `collectBody()` got in one piece, read after the callback (found in the third round) | not removed, a decision: the addon detaches them when the callback returns, the adapter keeps them; detaching them would make a missing copy lose data on Bun too. The addon detaches the last chunk too, where its documentation asks for a copy only of the others: native repro 16 | `c16-detach.js` (appendix); raw class `body`, 22 of 43 |

### From the Express layer on Bun (section 2)

| # | Difference | Status | Evidence |
|---|---|---|---|
| 1 | bodies in parts lose their `Content-Length` (10 scenarios) | removed | compat: all express-session scenarios, passport-local, lusca, connect-flash now equal; `wire: tryEnd() in parts has the length` |
| 2 | HEAD without `Date`, `Content-Length: 0` on a streamed HEAD | removed (date); a streamed HEAD says `Transfer-Encoding: chunked` (cannot: Bun sends one of the two) | `wire: HEAD has a date, and no length it was not given`; compat `patterns/head-requests` 9 → 2 differences |
| 3 | default `Content-Type` on untyped bodies | partly removed (pages, parts); see row above | compat `express-fileupload`, `on-headers-order`, `passport-callback`, `proxy-events-errors`, `end-twice` keep it: plain-text bodies |
| 4 | reason phrases | cannot | compat `response-helpers`, `statuses-forms` (31 → 9), `cors-dynamic`, `on-headers` |
| 5 | several values joined | cannot | `response-helpers`, `route-chaining`, `set-cookie-forms` |
| 6 | socket destroyed after the head: ECONNRESET | cannot | `errorhandler`, `finalhandler`, `errors-in-streams` |
| 7 | bodies up to 1 MB whole; an aborted upload delivers nothing | not removed, for cost: the `WHOLE_BODY_LIMIT` decision of the earlier report (reading every upload in parts is slower); the abort is reported | `abort-upload`, `abort-upload-json` |
| 8 | target normalized | cannot | `url-forms`, `path-raw-bytes`. `request.url` is normalized in Bun's C++ before JS |
| 9 | request header order | cannot | `proxy-basic` |
| 10 | a throw in a data listener: unhandled rejection | removed | `wire: an error thrown in onData()` |
| 11 | JavaScriptCore's `JSON.parse` messages | cannot (the engine) | `builtin-parsers`, `keepalive-after-errors` |

### From the author of the Express core (section 3) and the second message

| Case | Addon | Adapter as found | Adapter now | Status / Express tests |
|---|---|---|---|---|
| `writeStatus('700 Custom')` | `700 Custom` | RangeError, no answer or a dead process | `700 HM` | removed (code), text cannot. Won back: `res.status` "should set the response status code to 700", "… 800", "… 900" |
| every throw after a state change (`end`, `tryEnd`, `write`, `endWithoutBody`, `upgrade`, `close`, stream callbacks, `onData` handlers) | answer or error to the caller | request left without answer; `upgrade()` reset | the `Response` is made before any state changes; refused header values are sent with spaces for CR/LF/NUL (a name Bun refuses is left out with one warning); a throw in `onData` is reported as uncaught, as on the addon | `wire: the status ${code}`, `wire: a line end in a header value`, `ws: a line end in a header value of the upgrade`, `wire: an error thrown in onData()`, `wire: what is no data is refused` |
| dot segments | raw URL | normalized | normalized | cannot (above). Express tests left: `express.static` ×4, `downloads` "GET /files/../index.js should respond with 403" |
| GET with a body | `got: hello` | empty, silent | empty, one warning | cannot: Bun gives no body for GET/HEAD/TRACE (`request.body` is `null`, the bytes are discarded). Left: `middleware.basic` "should behave like connect" |
| `write()` then `end()` | chunked | `Content-Length: 2` | chunked | removed. `wire: write() and end()` |
| `Transfer-Encoding` written by the app | sent together with `Content-Length`, body not chunk-framed (invalid); since the third round the header alone, the body in chunks | dropped | dropped, Bun's framing | addon bug (native repro 7), fixed; Bun's framing of a whole body stays (known differences). Won back: `res.send` "when Transfer-Encoding header is present should still generate an ETag". Left: `res.send` "should not add Content-Length header if Transfer-Encoding header is equal to chunked/compress/deflate/gzip": cannot: Bun sends `Content-Length: 0` for every empty body, a stream included, also after `flush()` (a direct stream that writes nothing, flushed or not, then ends) |

Express's own suite on Bun: 1245 passed / 16 failed as found, 1249 / 12 now; no test lost. The 12 left:
the 5 dot-segment tests, `middleware.basic`, the 4 Transfer-Encoding tests above, and
`acceptance/cookie-sessions` ×2, which fail on Node in this tree too (the layer).

Fourth round, on the tree `e64b7205`: 1247 passed / 14 failed with the adapter of `c1aa8cc5`, 1251 / 10
with this one, 1261 / 0 on Node 26. Won back: `res.status` 700, 800 and 900 (the status above 599) and
`res.send` "when Transfer-Encoding header is present should still generate an ETag". The 10 left are all
Bun's: the 5 dot-segment tests (Bun normalizes the target), the 4 Transfer-Encoding tests (Bun sends
`Content-Length: 0` for a stream that ends without data) and `middleware.basic` (Bun drops the body of a GET).

### The eight methods (second round, base `d7fb6fd7`)

"As found" is the adapter of `d7fb6fd7`: the first round's fixes, and the eight methods as they were
written against the adapter before it. Tests are in `tests/engines.js`, under "respond(), writeHead(),
writeInterim() and omitDate() answer as writeStatus(), writeHeader() and end() do".

| Method, input | Addon | As found | Now | Status, evidence |
|---|---|---|---|---|
| `respond()` with status 600, 700, 999 | the code | a `RangeError` from `new Response()`, no answer | the code (Bun's text) | removed: `respond: the status ${code}` |
| a value with CR, LF or NUL in the lines | sent as written (a lone LF splits the line); since `c1aa8cc5` as spaces | Bun refuses it: a throw, no answer | a space, as `writeHeader()` does | removed: `respond: values in Latin-1, a NBSP kept, a CR, LF or NUL in a value does not end the head` |
| a value that ends in NBSP (0xa0) | kept | cut (`trim()`) | kept: Bun trims only spaces and tabs | removed: same test |
| status and lines as bytes, bytes over 0x7f | as they are | as they are | as they are | guard: `respond: status and lines as bytes` |
| a call that throws: a body that is no data, a line beyond Latin-1 | throws, nothing taken | the status and the lines are kept and sent by the next call; `{}` as a body was sent as `[object Object]` | throws, nothing taken: status, lines and body are read before any is kept | removed: `respond: a call that throws takes nothing` |
| HEAD, lines with `Content-Length`, no body | that length, a `Date` | that length, no `Date` | that length, a `Date` | removed: `respond: HEAD keeps the length it is given, and has a date`. In the merge, `endWithoutBody()` added `Transfer-Encoding: chunked` beside it, and Bun then drops the length: it now adds that only where the app gave neither |
| `omitDate()` | no `Date` | ignored | no `Date` on HEAD; on other answers cannot (Bun's) | guard: `respond: omitDate() on HEAD` |
| HEAD with a body | the length and the body (defect 6) | the length | the length | guard: `respond: HEAD with a body has its length` |
| 204 without a body; 304 with the application's length | no length; that length | the same | the same | guards: `respond: 204`, `respond: 304 keeps its length`. A 204 with the application's `Content-Length: 0`: Bun leaves it out (cannot) |
| a GET answered without a body | neither length nor chunks, the connection kept: the client waits | `Content-Length: 0` | `Content-Length: 0` | addon bug (defect 14); respond pass of the raw comparison: `framing: none / length` |
| `closeConnection` | `Connection: close` once, closed | the same | the same | guards: `respond: closeConnection says it once and closes`, `… with a Connection field of the app` |
| a request with `Connection: close` | `Connection: close` in the answer, closed | closed, not said | closed, not said | not removed, for its cost: reading the request's `Connection` makes Bun build the request's `Headers` for every answer, +14 to +17 % per `respond()` (Timings); the layer says it for Express where it has read the request's headers (applied in the fourth round). Guard: `respond: a request that asks to close is closed` |
| `writeHead(…, true)`, then `end(…, true)` | `Connection: close` once | `Connection: close, close` | once | removed: `writeHead: closeConnection, then end() told to close` |
| an HTTP/1.0 request | `Connection: close`, closed | closed, not said | closed, not said | cannot: no form of the request tells the version |
| `write()` after `writeHead()` | chunked | `Content-Length` (Bun's framing of a whole body) | chunked | removed: `writeHead: then write() and end()` |
| `tryEnd()` in parts after `writeHead()` | the length | chunked | the length | removed: `writeHead: then tryEnd() in parts has the length` |
| `writeInterim()` | sent | not sent, the arguments checked as the addon checks them | the same | cannot; guard: `writeInterim: what it refuses, and the response after it` |
| a status after a status or a header; `respond()` after either | the first stays (a header has sent 200) | the last | the first | removed: `writeStatus: the first status stays, a header or a head writes 200`. Also for `writeStatus()`/`writeHeader()` |
| HEAD: `write()`, then `close()`, in one callback after the handler returned | nothing sent, closed | the head sent, closed after up to 4 s | nothing sent, closed after up to 4 s | removed (the head); the delay cannot. `wire: close() after write() on HEAD, in a later tick`. The 24 requests below |
| `getHeaders()`: a name sent twice, bytes over 0x7f | each line in order, Latin-1 | Bun's order, joined, Latin-1 | the same | guard for names, values and joins: `getHeaders: a name sent twice, values in Latin-1`; the order and the lines cannot (`request.headers` keeps neither) |
| `getBody()`: a body that came with the head | the body | `undefined` | `undefined` | cannot: Bun reads bodies asynchronously. Guard: `getBody: a body that came with the head is all there, or not known yet` |
| `getBody()`: a body after the head; no body; a target that is no view | `undefined`; empty, 0; `TypeError` | the same | the same | guards: `getBody: a body that comes after the head is not known yet`, `getBody: no body` |
| `getBody()` of a GET with a body | the body | empty | empty, with the warning `onData()` gives | cannot: Bun drops the body |
| `getFullUrl()` | as sent | normalized | normalized | cannot (R3) |
| `etag()` | | | | the same tag for strings, bytes, views, `ArrayBuffer` and `SharedArrayBuffer` (`tests/respond.js` on both engines), and since `c1aa8cc5` for a string with a lone surrogate too (native defect 13, fixed: U+FFFD on both, `wire: a lone surrogate goes as U+FFFD, in a header value and in a body`) |

Respond pass of the raw comparison: the plan of the same 400 seeds, with every `writeStatus()` +
`writeHeader()` + `end()` answer made by `respond()` and every head by `writeHead()`. Of 60,000
requests, 4,874 have no difference as found and 6,662 now. No server died either time. What is left
is the same set of rows as in the first round's raw comparison, plus `framing: none / length`
(defect 14).

### The protocol items (third round, base `f762d462`)

The items of `http-protocol.md`, each as the addon of `f762d462` now does it and as the adapter does
it on Bun. "As found" is the adapter of `f762d462`: the one the second round started from, plus
`isAncient()`. The tests named are in `tests/engines.js` (the last block of `engineParity()`: 6
checks, 5 of which fail on the adapter as found) and `tests/protocol.js` on Bun. The experiments are described in the
appendix ("Experiments of the third round"). At `a605ab3b` the submodule and the addon's HTTP code are
the same; the native reproductions give the same output on its addon, and the raw comparison was run
again against it (Evidence).

| Item, input | Addon now | Adapter | Status, evidence |
|---|---|---|---|
| 01 a head in two reads with `Content-Length: 0`; requests behind `Connection: close` | answered once; nothing behind it read | the same | agree: `protocol.js` on Bun |
| 01 a chunked body with a trailer | answered once the trailer is in | answered, then the trailer read as a request: 400 | cannot: Bun's parser |
| 02 a request behind one whose answer is not sent yet | answered in order | the connection closed, no answer to any | cannot: a plain `Bun.serve` does the same ("pipelining"); the 7 such cases of `protocol.js` are Bun's. Requests answered at once, in one packet: in order on both |
| 03 HTTP/1.0 | served; kept open on `keep-alive` where the length is known; no chunks, no 1xx; `isAncient()` true | served; closed after every answer; `isAncient()` false; `100 Continue` sent; a chunked 1.0 body 400. A body in parts goes without chunks, ended by the close, as on the addon | the version cannot: no form of a request on Bun tells it. As found, a 1.0 request without Host was routed on a wrong path (Bun gives its url as the path alone): removed, `getUrl: HTTP/1.0 without Host` |
| 04 the size of the head | 431 above 16,384 bytes or 1000 header lines | 431 above 16,384 bytes (the same byte) or 198 header lines | the size agrees; the count cannot, `Bun.serve` has no option for it ("limits") |
| 05 an absolute URL | routed on its path; `getUrl()` the path, `getFullUrl()` the target as sent | routed on its path; `getUrl()` and `getQuery()` the same; `getFullUrl()` the path and query | `getUrl()`: agree, `getUrl: the path of an absolute URL, any value of Host` (as found: a wrong path where the Host is no host). `getFullUrl()` cannot: Bun puts the Host header's host into `request.url` in place of the target's ("targets") |
| 05 `OPTIONS *`; an absolute URL with `<` in its host | served (`getUrl()` `*`); 400 | 400; served | cannot: Bun's parser |
| 06 any value of Host (`http://example.com`, `a b,c@d?e#f`, empty) | served, `getHeader('host')` as sent | the same | agree: `protocol.js` on Bun and the test above |
| 06 two `Host` headers | 400 | served, the URL with the first, `getHeader()` both joined | cannot ("targets") |
| 07 HEAD, `end(body)` or `tryEnd(body, total)` | the length of the body, no body | the same, `content-length` in lower case | agree. Raw class `a body sent with HEAD`: 7,555 against the addon of the second round, 0 now (the addon's fix) |
| 07 HEAD, `write()` first | no framing header; the head is ended only by `end()` | `transfer-encoding: chunked`; as found, the head went out at `write()` | the header cannot: Bun sends a length or chunks to every HEAD, and `0` would be wrong. The head: removed, it now waits for `end()` (the 31 requests below) |
| 07 HEAD, the application's `Content-Length` or `Transfer-Encoding`, then `write()` | that header alone | as found `transfer-encoding: chunked` in place of the length; with the second round's file also `chunked, chunked` (the adapter's value joined to the application's) | removed: `wire: HEAD with its own framing, then write()` |
| 07 HEAD, `end()` without a body | no length | `content-length: 0` | cannot: Bun |
| 07 `tryEnd()` in parts to HEAD, 204 or 304 | `[true, true]` at the first part, which ends the answer; HEAD says the total | `[true, false]`; the last part ended it | removed: `wire: tryEnd() without a body ends with its first part, HEAD says the total` |
| 07 1xx, 204, 304 with a body | no body; the application's `Content-Length` kept | no body; a 204 drops the application's `Content-Length: 0` | agree but for the 204: cannot ("framing") |
| 07 the application's `Content-Length`, then `end(body)` | the application's | the length of the body: the same unless the application's is wrong | cannot for a wrong one: Bun frames a whole body itself |
| 07 the application's `Content-Length`, then `write()` | the application's, the parts as they are | chunked, the application's dropped | cannot: Bun drops a length from a stream ("framing"); `tryEnd()` with the total keeps one |
| 07 the application's `Transfer-Encoding`, then `end(body)`; then `write()`; to HTTP/1.0 | chunked; chunked; left out, with the length | the length of the body; chunked; the length | the first cannot: Bun frames a whole body with its length and drops the header; the others agree |
| 07 `respond()` or `writeHead()` with `Content-Length` or `Transfer-Encoding` in the header lines | the lines and its own framing too: `Transfer-Encoding: chunked` with `Content-Length: 5` and the body unchunked; two `Content-Length` | one framing, Bun's | addon bug: native repro 15 (item 07 covers `writeHeader()`, not the lines) |
| 08 a listen socket closed twice, or after `close()` of its app | nothing done; `us_socket_local_port()` -1 | as found: `stop()` again; the port 0 | removed (`closedServers`): `listen: a socket closed twice, or with its app, has no port`; the case taken out of `notOnBun` in `protocol.js` |
| 08 `H3App()` without options | an app | no `H3App` on Bun | cannot |
| 09 answers that a client does not read | fewer than a quarter of 40,000 served | the same | agree: `protocol.js` on Bun |
| 10 request framing: Content-Length forms (`5a`, `+5`, `5,5`), two lengths, a length with chunked, `xchunked`, `chunked, chunked`, `chunked, identity`, two Transfer-Encoding, bad chunk sizes and line ends, a CR alone | 400 before the handler, closed | the same, from Bun's parser | agree: `protocol.js` on Bun |
| 10 `Transfer-Encoding: gzip, CHUNKED`; bad trailers | taken; 400 before the handler | 400; the request answered, then 400 | cannot: Bun's parser |
| `isAncient()` | true for HTTP/1.0 | always false; throws once the handler has returned, as all of the request | guard: `isAncient: HTTP/1.1, and after the handler` |

`tests/protocol.js` on Bun left 30 of its 98 checks out as found, each with what `Bun.serve` does
instead. One was the adapter's: a listen socket closed twice. It now passes and is taken out, so the
test checks 69 on Bun. The other 29 are Bun's (all in the table and the list above): 7 pipelining,
5 HTTP/1.0, `HTTP/1.2` and `HTTP/2.0`, 2 header counts, 2 `OPTIONS *`, the `<` in a host and two
Hosts, 5 trailers, `gzip, CHUNKED`, the bare LF, the 505 to a bad request behind a good one, `H3App`.

Fourth round: `protocol.js` has 105 checks on Node (78 byte for byte as `node:http`, 23 different on
purpose). On Bun 71 are checked and 34 left out: the 29 above and 5 that came with the addon of
`c1aa8cc5`, all Bun's: two cases of empty lines before a request line (Bun answers 400, the addon skips
them), two of a DEL in a header value (Bun takes it, the addon answers 400), and a method token
`node:http` does not know (Bun closes the connection without an answer; the addon answers it). The last
is the one added here: no form of a route makes `Bun.serve` hand such a request over with its method (a
route of methods, as the adapter of `c1aa8cc5` had for `any()`, has it answered as a GET; "Methods" in the
known differences).

The addon also fixed what the first two rounds listed as its defects 6 (a body to HEAD, 204 and 304),
7 (the application's `Transfer-Encoding` beside a `Content-Length`, for `writeHeader()`) and 12 (the
crash of `close-all-connections`): see "Needs native code".

### `uWS.readFile()` (third round, base `a605ab3b`)

`a605ab3b` added `uWS.readFile(path, maxSize, callback)`: the stat of a file and, when it is a regular
file of at most `maxSize` bytes, its bytes (`src/FileReader.h`, one job on libuv's thread pool). The
adapter's version came with it: the same steps on Bun's `fs` (stat; then open without blocking,
fstat, read, close), each a trip to Bun's thread pool. "As found" is that version. The comparison
below makes the same 20,256 calls of both on the same files (appendix, "The readFile comparison");
`tests/readfile.js` checks each engine against its own `fs` (125 checks on Node, 122 on Bun, both
passing as found and now).

| Input | Addon | As found | Now | Status, evidence |
|---|---|---|---|---|
| `this` in the callback | the callback (the addon calls it as its async resource) | `globalThis` (`undefined` in strict code) | the callback | removed: `readFile: three arguments, the callback as this` (fails as found) |
| regular files of 0 B to 1 MB + 7 B, `maxSize` 0, the size ± 1, ± 0.5, `Infinity`, 2^53, 2^64, `Number.MAX_VALUE`, `-0`, `1e-300`; directories, symbolic links (to a file, to a directory, relative), FIFOs, `/dev/null`, `/dev/zero`, files of `/proc` (size 0: an empty `ArrayBuffer`); names beyond ASCII, with a newline, of 255 bytes, with a lone surrogate (both send U+FFFD) | | the same | the same | agree: the same bytes, the same 13 numbers of the stat that do not move with a read (all but the access time), on every call |
| the nanoseconds of the times (`stat[14..17]`) | from the system | from Bun's milliseconds | the same | cannot: Bun gives the times in milliseconds only (a double: to about a quarter of a microsecond today); the largest difference measured is 121 ns. `tests/readfile.js` allows 1 µs on Bun |
| a path, `maxSize` or callback of the wrong type (32 argument sets: `Buffer`, `URL`, `String` objects, symbols, `NaN`, `-1`, `-1e-300`, `'10'`, `10n`, `null`, a missing callback, a NUL byte, and their order) | a `TypeError` | the same message, in the same order | the same | agree |
| a missing file, a dangling link, a path through a file, a name of 256 bytes, a loop of links, a file that may not be read, a directory that may not be searched | the error of Node's `fs` for the step (`stat` or `open`) | the error of Bun's `fs` for the step | the same | the same `code`, `errno`, `syscall`, `path` and `message`; the own properties in Bun's order (`code, path, syscall, errno`) and no `stack`: cannot, Bun's errors, which `tests/readfile.js` asks for |
| the empty path; a path of more than 4,096 bytes | `stat ''` with `path: ''`; `ENAMETOOLONG` of `stat` | `stat` without a path; `ENAMETOOLONG` of `open`, no `syscall`, the path cut in the message | the same | cannot: Bun's `fs.stat()` gives these |
| a read that fails (a file of `/sys` that refuses: `/sys/class/net/lo/speed`, `EINVAL`) | the path in the message and as `path` | no path (Bun's `fs.read()`), and an `fd` | the same | cannot, as the rule above: Bun's error for the step. Node's own `fs.read()` has no path either |
| `AsyncLocalStorage` | the store of the call | the same | the same | agree: `tests/readfile.js` on both |
| async hooks | a `uWS.readFile` resource, `before`/`after` around the callback | none: Bun does not run async hooks | the same | cannot (Bun); the check is Node's only in `tests/readfile.js` |
| an exception of the callback; `process.exit()` or a worker's end with reads in flight; a FIFO put at the path after the stat; 100,000 calls (descriptors, memory) | uncaught; no callback after the end; not opened blocking, told by its own stat; none left, no growth | the same | the same | agree: `tests/readfile.js` on both |

Bun's `readFile()` takes five trips to the thread pool where the addon takes one: that is its speed,
not its results (the Express timings below have the two file scenarios that use it).

### TLS (`SSLApp`, third round, from the orchestrator's `tests/tls.js`)

`uWS.SSLApp` against `node:https` in `tests/tls.js`, in the tree since `c1aa8cc5` (415 checks on Node). On
Bun it leaves 31 of its cases out with the adapter of `c1aa8cc5`, and 28 with this one, which checks 82
there: the three without a Host that is a host (the last row) pass now. Each item as it was reported,
checked here where it could be:

| Item | Addon | Adapter | Status, evidence |
|---|---|---|---|
| `addServerName()`, `removeServerName()`, `missingServerName()`; `domain()` | a context and a router for each name (SNI), a callback for a name it does not know | none; `domain()` gives the app | cannot as the addon does it: `Bun.serve` takes its certificates when it starts (`tls`, an array with `serverName`), `reload()` changes routes and handlers only, and an unknown name is not reported. Names added before `listen()` could be passed in that array: left, as a router per name (`domain()`) would still be one |
| `getX509Certificate()`; a client certificate asked for with `ca_file_name` | the certificate; asked | none; not asked | cannot: `Bun.serve` gives a handler no certificate of the client. Bun's `requestCert` would ask for one that nothing could read |
| `ssl_ciphers` | the suites of TLS 1.2 a client may agree on | ignored | removed: passed as Bun's `tls.ciphers`. `SSLApp: ssl_ciphers, the suites of TLS 1.2` (with the option, a client that offers only another suite is refused on both engines; without it, either suite is agreed on). It fails on the adapter as found |
| `ssl_prefer_low_memory_usage` | OpenSSL's `SSL_MODE_RELEASE_BUFFERS` | ignored | left: Bun's `lowMemoryMode` sets the same mode, but no client or application can tell it, so no test shows it |
| `pause()` and `resume()` do nothing, `getBody()` gives no body | | | the same as over TCP, both in the list above: a body of up to 1 MB with a `Content-Length` comes whole, in one `onData()` call (a decision for its cost), so there is nothing to pause; `getBody()` gives `undefined` while Bun has not read the body |
| a request without a Host that is a host (HTTP/1.0 without Host, `Host:` empty, `Host: a b,c@d?e#f`) gets 404 where the app has routes besides `any('/*')` | served | 404 with the adapter of `c1aa8cc5`, which makes a URL of the Host | removed by the first round's `_parse()` (R2 above: the path is all of `request.url` where Bun gives the path alone), over TLS as over TCP: the three cases are out of `notOnBun` in `tests/tls.js` and pass on Bun. HTTP/1.1 without a Host gets 400 from both |

### The 24 requests the addon closes and the adapter answered

The first round left 24 requests in the raw class "no answer on the addon (FIN), answered on the
adapter" (of 1,276). They are one kind. Each is a HEAD request whose handler, in a later tick
(a timer or a microtask) and inside `cork()`, writes a status and headers, starts a body with
`write('part')` and then calls `close()`. There were 18 such requests on one route of seed 17
(status `500 Oops`) and 6 on routes of seeds 226 and 375.

- Addon: the head is still in the cork buffer when `close()` comes. Nothing is sent, and the
  connection gets a FIN at once.
- Adapter: `write()` handed the `Response` to Bun. A HEAD answer is all head, so the client got a
  complete answer (`500 Internal Server Error`, `transfer-encoding: chunked`), and the connection
  was closed 4 seconds later.

The addon is right. The application aborted the response, and a client must not take it for a
complete one. (Without `cork()` the addon would have sent the head before `close()` too.)

The adapter now hands the head of an answer without a body (HEAD, 204, 304) to Bun once the code
that wrote it has run, in a microtask, and only where the handler has returned already. A `close()`
in the same callback therefore sends nothing. The connection still closes after up to 4 seconds,
where the addon closes it at once. That delay cannot be removed: see `close()` in the known
differences. After the change the class held none of them (the second round's final raw run: 0 of
60,000). They are now in "no answer: FIN / timeout", with the 526 other requests that call `close()`
on HEAD: 550 in all.

Third round: are they requests pipelined behind an unfinished response? No. The raw comparison opens
a connection for each request and sends that one request on it; it never pipelines. The 24 are what
is described above, and on the addon of `f762d462` they are still closed without an answer, as on the
adapter (they stay in "no answer: FIN / timeout").

The new addon put 31 others of a related kind into the class (1,307 against the adapter as found, 31
against the second round's file): an answer without a body, to HEAD (11) or with status 304 (18) or
204 (2), whose handler writes a head and `write('part')`, then calls `close()` 5 ms later, in a
callback of its own. The addon of `f762d462` sends the head of such an answer without the empty line
that ends it, and ends it in `end()` (experiment "bodiless write"): with `close()` first, the client
never has a whole answer. The adapter had handed Bun the whole head at `write()` (the second round
held it back only to the end of the callback that wrote it). Now `_begin()` keeps the head of an
answer without a body until `end()`, so a `close()` before that sends no answer, whichever callback
it is in. In the final raw run the class holds 0 of 60,000.

## The framing rule on the wire (Bun 1.4.5)

Bun writes `Content-Length` when the whole body is there by the time it starts to send:

| Body given to `Response` | Wire |
|---|---|
| string, bytes, `Blob`, `null`, `''` | `Content-Length` (`0` for none) |
| a `ReadableStream` already complete (enqueued and closed in `start`) | `Content-Length` |
| a direct stream that writes and ends inside its first `pull`, below its `highWaterMark`, without `flush()` | `Content-Length`, one piece |
| a direct stream that flushes, passes the mark, or whose `pull` waits | `Transfer-Encoding: chunked` |
| any stream that ends without data, `flush()` or not | `Content-Length: 0` |
| any of these with a `content-length` header from the app | the header is dropped where Bun streams; a whole body gets its own length, whatever the header says |
| any of these with a `transfer-encoding` header from the app | dropped, Bun's own framing |
| no body, to HEAD | the app's `content-length` as given, else `content-length` of what a GET would get (`0` for `null`); with both a length and `transfer-encoding`, the length is dropped |
| no body, status 204 / 304 | 204: no length, an app's `Content-Length: 0` dropped; 304: the app's length kept |

Measured with `bj-framing.js` and `bp-bun-head.js` (appendix), and with a direct stream that ends
without data, with and without `flush()`. That last experiment also found a Bun defect the adapter
must not reach: a direct stream that calls `flush()` with nothing written, then waits, then ends,
sends the status line and nothing more. The adapter flushes only after a write of data. The adapter
therefore: sends `end(body)` as a whole body;
starts a direct stream on the first `write()`/`beginWrite()` and flushes each part (chunked, as the
addon); holds the parts of `tryEnd(chunk, total)` up to 1 MB for up to 100 ms and sends them in one
piece with their length (as the addon's `Content-Length`), and streams them chunked when the last part
is late or the total is larger. An answer without a body (HEAD, 204, 304) has no stream: written in
parts, its head waits for `end()`, as the addon ends such a head only there, and `tryEnd()` ends it with
its first part, as the addon does. HEAD: a declared total is sent as `content-length`; otherwise
`transfer-encoding: chunked`, because Bun writes one of the two and `0` would be wrong, unless the
application gave a `Content-Length` or `Transfer-Encoding` itself, which then goes as given (by
`writeHeader()` or in the lines of `writeHead()` and `respond()`).
`respond()` is `writeHead()` and then `end(body)`, or `endWithoutBody()` where there is no body, so it
frames as they do.

## What changed in `src/bun.js`

- `end()`: the `Response` is built before any state changes (`_make`), so a throw leaves the response
  open and is raised to the caller. Statuses 100–999 go through a template made by `Response.json(null, s)`,
  which Bun accepts for any code; what is no status becomes 500.
- Header values: strings outside ASCII and bytes are sent as their bytes (latin1 of the UTF-8, as the
  addon); CR, LF and NUL are sent as spaces where Bun refuses them; a refused name is left out with one
  warning (`appendAll`, `appendRefused`, `headerValue`). Same for `upgrade()`.
- Bodies: `write()` streams chunked; `tryEnd()` holds parts up to 1 MB to send them with their length
  (and no longer loses held parts when the total changes); pages and bodies in parts go out untyped;
  HEAD answers get a `Date` and no length they were not given; `SharedArrayBuffer` is data, `undefined`
  is empty, other values are refused with the addon's message.
- `end(body, true)` leaves `Connection: close` out where the client has said it, as the addon.
- Requests: `declaredLength()` reads `Content-Length` once for `onData`/`onDataV2` (a header sent twice
  read `"5, 5"`: a throw, then the last chunk twice); bodies of GET/HEAD/TRACE warn once; an abort is
  reported only while a response is open.
- Routes: `any('/*')` is a function route on Bun (`_everyMethod`), so methods outside Bun's nine reach
  it; the 404 page is a typed `Blob` (labelled `text/html;charset=utf-8`, cloned as cheaply as before);
  a Host header that is not a host no longer changes the path (`_parse()`).
- WebSocket: `dropped` and `subscription` handlers (with counts across the ports of the app), the empty
  topic, ping/pong data, a limit per route, the close handler's remote address.
- Added `getParts()` (a port of the addon's multipart parser; 300,000 random bodies give the same parts).

Second round, the eight methods of `d7fb6fd7` (merged three-way with the first round):

- `respond()` reads the status, the lines and the body before it keeps anything, then is `writeHead()`
  and `end()` (or `endWithoutBody()`), with `closeConnection` passed on: one way to make the
  `Response` (`_make()`), whichever methods the application calls.
- `writeHead()` and `respond()` write their status through `writeStatus()` and their header lines
  through the same pairs as `writeHeader()`, so a value Bun refuses is sent as `writeHeader()` sends
  it. The lines are no longer `trim()`med (Bun trims spaces and tabs, `trim()` also took a NBSP).
- The first status stays, as on the addon, where a header written before it counts as a `200`
  (`writeStatus()`; `_status` is 0 until a status is written).
- `Connection: close` as the addon writes it (`_writeHead()`, `_closes`): a head says it where the
  connection is to close (told so, by this or an earlier head), unless its lines have a `Connection`
  field; `end(body, true)` then does not say it again. Not where only the request asked to close: see
  the decisions.
- `omitDate()` leaves out the adapter's `Date` on HEAD (`_dateless`); on other answers it is Bun's.
- `endWithoutBody()` on HEAD adds `transfer-encoding: chunked` only where the application gave no
  `Content-Length` or `Transfer-Encoding`.
- The head of an answer without a body (HEAD, 204, 304) goes to Bun once the code that wrote it has run,
  where the handler has returned already: a `close()` in the same callback sends nothing (`_begin()`).
- `getBody()` checks its target first and warns once where Bun dropped a declared body, as `onData()` does.

Third round, on `f762d462` and then `a605ab3b` (the addon's HTTP/1.1 items, and `readFile()`; the
second round's file merged three-way with the new `isAncient()`, which is kept as it came: false, and a
throw once the request is gone, and then with the new `readFile()`):

- A listen socket that is closed, by `us_listen_socket_close()` or by `close()` of its app, is
  remembered (`closedServers`): closing it again does nothing and `us_socket_local_port()` gives -1, as
  the addon now does. It gave the port 0 of a stopped server and stopped it again.
- HEAD: `write()` adds `transfer-encoding: chunked` only where the application gave no `Content-Length`
  or `Transfer-Encoding`. With one of them it sent `chunked, chunked` or dropped the length.
- `tryEnd()` of an answer without a body (HEAD, 204, 304) ends it with its first part and gives
  `[true, true]`, as the addon; for HEAD the total is its length. It held the parts until the total.
- The head of an answer without a body written in parts waits for `end()` (`_begin()`), as the addon
  ends such a head only there: a `close()` before `end()` sends no answer. The second round sent it
  once the callback that wrote it had returned.
- `readFile()` (new in `a605ab3b`, merged three-way and kept as it came) calls back with the callback
  as `this`, as the addon does, which calls it as its async resource; it called it as a plain function.
- `SSLApp`: `ssl_ciphers` is passed to Bun as `tls.ciphers`; it was ignored.

Fourth round, on `31eae702`, then `c1aa8cc5` with the tree `e64b7205` (the third round's file moved forward
each time with a three-way merge):

- `tests/api.js` runs on Bun with all but four of its checks (204 of 208), as the adapter now does what it
  asks of the addon: a length that is no whole number from 0 to 2^53 - 1 throws the addon's RangeError
  (`lengthOf()`), `tryEnd(chunk, undefined)` takes the length of the chunk, a body is cut to the length
  `tryEnd()` announced, `writeStatus('hello')` throws, a header whose name is no token is left out with
  one warning, a response and its WebSocket give the same `getRemoteAddress()`, `any('/*', null)` takes
  the handlers off, and the arguments of `onData()`, `onAborted()`, `collectBody()`, `listen()`, `ws()`,
  `upgrade()` and of a declarative response are checked as the addon checks them.
- `respondWithETag(status, lines, body, weak, closeConnection)`: `respond()` with the entity tag of the
  body as the last header line, the head read before the body, as the addon reads them; it returns the
  tag (`etag()`). The layer's `res.send()` now leaves the tag to it on Bun too.
- `beginWrite()` begins a body in parts itself (`_beginParts()`), and an empty `write()` begins none, as
  on the addon, so a body given to `end()` after it goes with its length.
- `CONNECT host:port` gets 400 and the connection closed (`badRequest()`), as from the addon; Bun hands it
  over, and it got the 404 page.
- `headerLines()` leaves out the space after the colon of a line: Bun takes white space off a value by
  copying it, which cost 245 ns a response of six lines (Timings). Only one space, as `trim()` would take a
  NBSP too.

Fifth round, on `c1aa8cc5` with the addon's patches of the round (what the addon gained, and the notes of its
authors):

- `respondWithFile(status, lines, path, offset, length, closeConnection, callback)`: the response of
  `respond()` with `Bun.file(path).slice(offset, offset + length)` as its body, which Bun sends from the page
  cache with `sendfile` over TCP (`Bun.file(fd).slice()` sends nothing useful in Bun 1.4.5, so the path is
  given: `bunfile-probe.js`). The arguments and the file are checked in the call as the addon checks them, with
  its errors: the RangeErrors of offset, length and a file that ends before offset + length, the TypeErrors of
  path and callback, and the error of `fs.openSync()` for a file that cannot be opened, `EISDIR` for a directory
  and `EINVAL` for a device, a FIFO or a socket, which are not opened. It returns false, with nothing written, where
  the addon does (the body has begun, a `Transfer-Encoding` was written) and where Bun would not send the head as
  written (see the known differences). The type of the head is the only one: Bun gives the body the type of the
  file's name, which is taken off. HEAD, 204 and 304 have no body, as with `end()`. callback is called with true
  once Bun has the response, before the method returns.
- `pause()` and `resume()` hold back the body as on the addon: no chunk is handed over between them, and Bun is
  not asked for more meanwhile (`_readParts()`: a chunk that was on its way waits too). The end of the response
  ends a pause as Bun ends it: what is left of the body is dropped. Reading on there would let Bun read a request
  pipelined behind the body while the response is sent, and Bun closes the connection then (a 32 MB answer arrived
  as 2.6 MB, `pause-probe.js`).
- `us_listen_socket_ref()` and `us_listen_socket_unref()` (the patch of the author of the lifecycle work, as it
  came): `ref()` and `unref()` of the Bun server. Bun's `ref()` of a stopped server does nothing, so it needs no
  guard (`ref-probe.js`).
- `app.closeIdleConnections(port)`: Bun's `closeIdleConnections()` of each server (of the port), which closes the
  connections that have their answer and have not begun another request, and not one that has not asked yet, one
  with half a head or one that is served (`idle-probe.js`), as the addon. It returns the requests in flight.
- `req.getJoinedHeaders()`: the list of `getHeaders()` joined by NUL, so that the raw API is the same on both
  engines. The layer keeps the list on Bun (`keepHeaders()`), as it did: there the string would be that list joined,
  to be split again when asked for.

## Evidence

### Fifth round (base `c1aa8cc5` with the addon's patches of the round)

The base is `c1aa8cc5` with `merged-all-on-c1aa8cc5.patch`, `uWebSockets` at `1ebb4ea` with
`merged-sub-on-1ebb4ea.patch`, the addon built from it; "before" is that tree, "now" this delivery on it. Under Bun:

- `runtests bun`: every suite passes. api 228 checks (225 before: `getJoinedHeaders()` taken off a request,
  `closeIdleConnections()` and `us_listen_socket_ref()`/`unref()`, the last two on both engines), flow 10 (4), sendfile
  102 (skipped before: "no file responses here"), request with `getJoinedHeaders()` on Bun too, tls 83 (82: that
  bodies were paused is checked on Bun now); the others as before.
- `runtests node`: every suite passes, as before. api 241 (239: the two new checks that run on both engines), flow 189
  (187: a paused body whose response ends, then a request), sendfile 863 (863). `send.js` and `serve-static.js` of
  `tests/express/lib` on Node: as before, with `.mp4` in place of `.bin` in their kernel checks (`send.js`: 139, 80 of
  Express, 26 of the kernel; `serve-static.js`: 92, 90, 11; the differential runs of 4,000 requests the same, 120
  aborted downloads leave no descriptor).
- Express's own suite: 1251 of 1261 pass, as before, and the 10 that fail are the same 10 (Bun's: "From the author of
  the Express core").
- The compatibility scenarios: 157 of 208 the same and 51 only as `known.js` says; over TLS 156 and 52; `run.js`
  passes both. (On the tree this went into, which has 96 more scenarios: 196 of 304 and 108, over TLS 193 and 111;
  `software/media-player` is one more of the new entry for large files.) Before: 156 and 52 both ways, and over TLS `run.js` failed ("2 known differences gone":
  `patterns/body-echo-read-late` behaved the same there already). That scenario is the same now without TLS too, as
  `pause()` holds the body back, and its entry is out of `known.js`. `patterns/large-files` differs on Bun as its new
  entry says: a large file has ended once Bun has it (`'finish'` and the callback when Bun takes it, no `ECONNABORTED`
  for a client that leaves, `destroy()` does not cut it). Its upload, whose body was lost when the file went to Bun
  before the body was whole, gets the file streamed now (`_sendFile()`, see "Needs the layer"). Over TLS the entry for
  `closeIdleConnections()` and `closeAllConnections()` is down to `closeAllConnections()`: the first closes the idle
  connection now. The reasons of the two entries for bodies read whole say that `src/bun.js` decides them, for cost
  (`parts-probe.js`).
- `tests/express/security.js`: 70 passed, 0 failed, 5 known (67 / 0 / 8 before): the three marks "pause() does nothing"
  are out, and the bound of a body held back is 4 MB on both engines.
- `tests/flow.js`: 10 passed (4 before). `tests/express/lifecycle.js`: 33 of 49 pass (25 before). `tests/sendfile.js`:
  102 passed, plain and over TLS (skipped before). The helpers of `tests/express/lib`: each passes, as before;
  `send.js` and `serve-static.js` take the kernel path under Bun for `.mp4` files (26 and 11 checks), and their
  differential runs leave Bun's framing of a file out.
- The probes of the appendix show each thing Bun decides: `parts-probe.js` (a body in parts as it comes, and up to an
  abort, from `Bun.serve`; in one piece from the adapter), `pause-probe.js` and `bun-cut-probe.js` (reading on after
  a response that is pending cuts it), `late-body-probe.js` and `hold-probe.js` (the body after its response),
  `idle-probe.js` (`closeIdleConnections()` of Bun), `ref-probe.js` and `unref-probe.js` (`ref()` of a stopped Bun
  server, and connections that do not keep an unreferenced one going), `bunfile-probe.js` (what Bun does with a
  `Bun.file()`), `disposition-probe.js` (the types Bun adds a disposition to), `signal-probe.js` (nothing tells of the
  end of a `Bun.file()`), `floor-check.js` (the floor of the benchmark).

### Fourth round (base `c1aa8cc5`, tree `e64b7205`)

On the tree `e64b7205` (the addon's `respondWithETag()` and the layer's use of it on `c1aa8cc5`), the addon
built from it for Node 22, 24 and 26:

- `runtests all`: PASS on Node 26, 24 and 22, on Bun and for the C++ tests. On Node: api 208, protocol 105
  (78 byte for byte as `node:http`, 23 different on purpose), tls 415, the engine checks. On Bun: api 204,
  protocol 71 checked and 34 left out, tls 82 checked and 28 cases left out, the engine checks.
- `tests/engines.js`: 129 checks, all passing on Node and on Bun. Five are new: a lone surrogate as U+FFFD
  in a header value and a body; what is no status, or no interim one, refused; `respondWithETag()`; an
  empty `write()`, then `end()` with a body; `CONNECT` to a host and port. All but the empty `write()`
  fail on the adapter of `c1aa8cc5` (a throw for the surrogate in a header value, a status taken, no
  `respondWithETag`, the 404 page). The empty `write()` is a guard: that adapter, the addon and this one
  send the body with its length; the third round's adapter sent chunks.
- `tests/api.js` on Bun, with the guards of what the adapter did not have taken out: 204 checks, all
  passing. The adapter of `c1aa8cc5` fails 42 of them (211 in its count, as some handlers throw). Left
  out, all Bun's: empty lines before a request line (2: Bun answers 400), CR and LF in a status (Bun
  writes its own reason), `endWithoutBody(undefined)` to GET (Bun says `Content-Length: 0`).
- `tests/respond.js` and `tests/express/lib/etag.js` take `respondWithETag()` on Bun too: their
  exemptions are out, and their 1,008 byte-for-byte cases and 48,396 cases pass there.
- The compatibility scenarios (`tests/express/compat/run.js`): on Bun 155 of 205 the same and 50 more only
  as `known.js` says (136 and 69 on the head); on Node 194 and 11, as on the head. `known.js` is a
  regression test now, so the entries this adapter makes untrue went, and those it changes were given the
  lines it shows: 41 entries before, 36 now, 31 of them name Bun. Gone: "An answer to HEAD has no Date",
  "A body written in parts goes chunked, without the application's Content-Length", "A status above 599
  gets no answer, and an uncaught exception", "CONNECT gets the 404 page of src/bun.js", "A throw in a
  request's 'data' listener is an unhandled rejection". Narrowed: the HEAD framing entry (now "An answer
  to HEAD without a length says Transfer-Encoding: chunked", four lines), the unknown methods (now
  "closed without a response"), and `Connection: close` asked for by the request, which is left only
  where the application has not read the request's headers (`patterns/head-method-changed`, one line).
  "CONNECT gets 400 Bad Request" names Bun beside Node now: the adapter answers it as uWS does.
- Express's own suite: on Bun 1251 passed / 10 failed (1247 / 14 on the head), on Node 26 1261 / 0. The
  10 are Bun's ("From the author of the Express core" above).
- `tests/express/security.js` on Bun: 66 passed, 0 failed, 5 known and skipped (65 / 6 on the head). Two
  marks went or shrank: "a Host header does not change the path" runs on Bun (the first round's R2 fix),
  and "a handler that reads slowly holds back a fast client" is marked for Node only. One was added:
  "a method in other case does not pass where its name is checked" is skipped on Bun, which closes the
  connection to `get` before any handler sees it. On Node 68 / 0 / 3, but for "an upload that is echoed
  arrives whole" (64 MB): it stalls in about one run of four when run alone on a loaded machine, on
  `c1aa8cc5` (2 of 12), on `e64b7205` (3 of 12) and with this delivery (6 of 24, its two copies in
  rotation) alike: on Node the layer's lines here run the code they ran before.
- `node-headers.js`, `node-prototypes.js`, `uws-app.js` and the 30 checks of `tests/express/lib/` pass on
  both engines.
- The native reproductions (`bh-native.js`, `c16-detach.js`) on the addon of `e64b7205`: "Needs native
  code".
- The known differences were checked again with `head-now.js` and `tokens.js` (appendix) on both engines.

### Third round (base `a605ab3b`)

Both columns were run on this tree with the addon of `a605ab3b` built for Node 22, 24 and 26: the left
one with `src/bun.js`, `tests/engines.js` and `tests/protocol.js` of `a605ab3b`, the right one with
this change. Node runs the addon, which this change does not touch; the raw comparison compares the
addon under Node with the adapter under Bun, by the same seeds. The checks were first run on
`f762d462` (before `next` moved) and gave the same counts where the trees agree.

| Check | `a605ab3b` as found | Now |
|---|---|---|
| `runtests all` | PASS: node, node24, node22 418 lines each, bun 326, cpp 8,577 | PASS: node, node24, node22 496 lines each, bun 404, cpp 8,577. Every line of the logs as found is in these, but for addresses, durations, the count of unread answers of the C++ test, the memory figure of `tests/readfile.js`, and the summary of `tests/protocol.js` on Bun |
| `tests/protocol.js` on Node 26 / 24 / 22 | 98 checked, 72 byte for byte as `node:http`, 22 different on purpose, 0 failed | the same |
| `tests/protocol.js` on Bun | 68 checked, 30 left out, 0 failed | 69 checked, 29 left out, 0 failed (the listen socket closed twice no longer left out) |
| `tests/readfile.js` on Node 26 / 24 / 22, Bun | 125 checks each, 122 on Bun, all passing | the same |
| `tests/engines.js` | 46 checks | 124 checks on Bun and on Node (45 added in the first round, 25 in the second, 8 in this one). Of this round's 8, 7 fail on the adapter as found (each statement run alone with a time limit, and the `ssl_ciphers` check with the file before that change); `isAncient` is a guard |
| `tests/request.js` on Bun / Node | 61 / 82 checks | 61 / 82; 71 / 82 with the `forEach()` diffs |
| `tests/respond.js` on Bun / Node | 48 / 65 checks | 48 / 65; 61 / 65 with the diff in "Needs the tests" |
| compat, Bun vs Express | 120 / 202 equal | 138 / 202: 18 won, 0 lost. 139 with the layer diff (`patterns/connection-close`), none lost |
| compat, Node vs Express | 170 / 202 | 170 / 202, none won or lost (also with the layer diff) |
| Express suite on Bun | 1245 passed, 16 failed | 1249 passed, 12 failed: 4 won, 0 lost |
| Express suite on Node 26 | 1259 passed, 2 failed | the same 2 (`acceptance/cookie-sessions` ×2, the layer's) |
| raw comparison, plain (400 seeds × 150 requests and 264 WebSocket sessions) | 6,607 of 60,000 without a difference, no server died | 8,465, no server died |
| raw comparison, respond pass (the same plan through `respond()` and `writeHead()`) | 5,918 of 60,000 | 7,660 |
| `readFile()` against the addon: 20,258 records, 20,256 calls on the same files (256 chosen, 20,000 random) | 33 records alike: every call that called back had another `this` | 15,899 alike; the other 4,359 are the calls that end in an error, which differ only in Bun's error object (the `readFile()` table) |

Two runs of the same adapter code differ in 125 of the 60,000 requests, two runs of the addon in 248:
races of clients that close and of uploads, the noise of the raw counts.

The last change, `ssl_ciphers` passed to Bun, came after these runs. It is read by `SSLApp` only, which
no run but the suites uses; `runtests all` was run again with it (the counts above), and its logs differ
from those of the runs before it in that one check alone (and the addresses). The timings below are of
the file before it.

Compat scenarios won on Bun, as in the second round: `api/settings-etag`, `middleware/compression-conditional`,
`middleware/compression-encodings`, `middleware/connect-flash`, `middleware/express-session-file-cookie-parser`,
`middleware/lusca`, `middleware/passport-local`, `middleware/response-time`, `middleware/serve-favicon`,
`middleware/session-basic`, `middleware/session-cookie-options`, `middleware/session-expiry`,
`middleware/session-regenerate-destroy`, `middleware/session-rolling-resave`, `middleware/session-touch-store`,
`patterns/errors-uncaught`, `patterns/redirects`, `patterns/static-files`. The Express tests won on Bun:
`res.send` "when Transfer-Encoding header is present should still generate an ETag" and `res.status`
"should set the response status code to 700", "… 800", "… 900". The 12 left: the 5 dot-segment tests
(`express.static` ×4, `downloads`), `middleware.basic` (a GET with a body), the 4 `Transfer-Encoding`
tests of `res.send` (Bun sends `Content-Length: 0` for an empty body), `acceptance/cookie-sessions` ×2.

Raw comparison, plain, counts per class against the addon of `a605ab3b`, with the second round's file
against its own addon (`d7fb6fd7`) for the rows the addon moved:

| Class (addon / adapter) | Second round, addon of `d7fb6fd7` | `a605ab3b` as found | Now |
|---|---|---|---|
| content-type added (Bun labels an untyped body) | 26,926 | 23,178 | 26,984 (more requests are answered) |
| status text (Bun's reason phrase) | 18,689 | 17,871 | 18,727 |
| header order / spelling | 12,926 / 9,872 | 11,752 / 9,636 | 12,923 / 9,182 |
| date missing | 0 | 7,825 | 0 |
| a body sent with HEAD (addon defect 6, fixed in the addon of `f762d462`) | 7,555 | 0 | 0 |
| bytes after the answer (the addon of `d7fb6fd7`) | 2,061 | 0 | 0 |
| several values of a header joined | 7,278 | 7,278 | 7,277 |
| `forEach` values (UTF-8 on the addon) | 4,043 | 3,529 | 4,053 |
| log: an API call that threw on one engine only (statuses, header values, `pause()`, `resume()`, `close()`, `cork()` after the end, `null` or a number as a body, uncaught errors) | 0 | 4,213 | 0 |
| log: offset N | 0 | 2,568 | 0 |
| answered on the addon, no answer on the adapter (timeout) | 0 | 2,449 | 0 |
| no answer on the addon (FIN), answered on the adapter | 0 | 1,307 | 0 |
| `close()`: no answer on either, FIN on the addon, reset on the adapter | 2,368 | 1,651 | 2,395 |
| `close()` on HEAD: no answer on either, FIN on the addon, the adapter's after up to 4 s | 550 | 0 | 561 |
| `close()` after a complete answer: FIN / ECONNRESET | 298 | 305 | 310 |
| `endWithoutBody()` on GET: the addon's answer incomplete, the connection kept (defect 14) | 2,090 / 1,656 | 1,812 / 1,656 | 1,816 / 1,656 |
| framing: none / length (`endWithoutBody()` without a length: none on the addon, defect 14; `Content-Length: 0` from Bun) | 1,063 | 1,061 | 1,061 |
| length differs (`endWithoutBody(n)` on GET: the addon says n, Bun 0) | 760 | 1,192 | 767 |
| framing: length / none (`endWithoutBody(n)` with 204: the addon says `Content-Length: n`, which RFC 9110 does not allow on a 204; Bun none) | 2,433 + 351 HEAD | 142 + 23 HEAD | 143 + 23 HEAD |
| framing: length / chunked (an empty `write()` before `end(body)`: the addon ignores it and sends the length, the adapter starts chunks) | 230 | 1,207 | 230 |
| framing: chunked / length | 0 | 1,711 | 0 |
| HEAD, `write()`: no framing on the addon, `transfer-encoding: chunked` on Bun | 223 | 783 | 1,015 |
| HEAD, `end()` without a body: no length on the addon, `content-length: 0` on Bun | 0 | 833 | 629 |
| HEAD: length / chunked | 94 | 381 | 0 |
| framing: chunked / none; two lengths / length (the addon of `d7fb6fd7`) | 292; 256 | 0 | 0 |
| a final 1xx (`connection: open / timeout`, the addon of `d7fb6fd7`) | 263 | 0 | 0 |
| header value (a CR, LF or NUL in a value: the addon sends it as written, defect 3, the adapter a space; two empty values joined) | 477 | 383 | 478 |
| status code (a status that is no code: the addon's text, the adapter's 500) | 475 | 0 | 475 |
| header missing (a name Bun refuses, left out) | 442 | 0 | 442 |
| date (the addon sends its own `Date` beside the application's, Bun the application's) | 307 | 308 | 307 |
| body (22: a body that `collectBody()` got in one piece is detached on the addon once the callback returns, and the handler that reads its length later reads 0; the rest are uploads cut short, races) | 319 | 466 | 43 |
| other handlers ran (seeds whose `use()` middleware picks another route, also as found) | 458 | 462 | 458 |
| connection header added | 0 | 86 | 0 |
| WebSocket frames / the logs of WebSocket handlers | 125 / 237 | 144 / 924 | 124 / 237 |
| no answer on either, the adapter's reset after a status line (`close()` while the body still comes) | 1 | 0 | 4 |

The respond pass has the same rows, with `framing: none / length` at 2,390 (defect 14: `respond()`
without a body) and `header missing` at 2,520: the `Connection: close` the adapter leaves out of the
answer to a request that asked (2,080, a decision), a header line cut by a CR LF in a value (282, defect
3) and a name Bun refuses (158).

### Second round (base `d7fb6fd7`)

Both columns were run on this tree, the left one with `src/bun.js` of `d7fb6fd7` before the merge, the
right one with this file. Node runs the addon, which this change does not touch.

| Check | `d7fb6fd7` as found | Now |
|---|---|---|
| `runtests all` | PASS: node, node24, node22 286 lines each, bun 200, cpp 8,570 | PASS: node, node24, node22 356 lines each, bun 270, cpp 8,570. Every line of the logs as found is in these |
| `tests/engines.js` | 46 checks | 116 checks (45 added in the first round, 25 in this one), the same output on Bun and Node. Of the 70 added, 55 fail on the adapter as found and 15 are guards that pass on it; of this round's 25, 12 fail as found. Each statement was run alone with a time limit, as the adapter as found ends the process at the first status 600 |
| `tests/request.js` on Bun / Node | 61 / 82 checks | 61 / 82 |
| `tests/respond.js` on Bun / Node | 48 / 65 checks | 48 / 65. With the diff in "Needs the tests" 61 on Bun, of which the adapter as found fails one (`writeHead then parts: chunked`) |
| compat, Bun vs Express | 120 / 202 equal | 138 / 202: 18 won, 0 lost. 139 with the layer diff (`patterns/connection-close`) |
| compat, Node vs Express | 165 / 202 | 165 / 202, every scenario result identical (also with the layer diff) |
| Express suite on Bun | 1245 passed, 16 failed | 1249 passed, 12 failed, 0 lost |
| Express suite on Node 26 | 1256 passed, 5 failed | 1256 passed, 5 failed, the same failures |
| raw comparison, plain (400 seeds × 150 requests) | 5,586 of 60,000 without a difference, no server died | 7,249, no server died |
| raw comparison, respond pass (the same plan through `respond()` and `writeHead()`) | 4,874 of 60,000 | 6,447 (6,662 with the read of the request's `Connection`: the 2,086 answers that leave out `Connection: close` now) |

Compat scenarios won on Bun: the 17 of the first round, and `patterns/static-files`. The Express tests
won on Bun: `res.send` "when Transfer-Encoding header is present should still generate an ETag", and
`res.status` "should set the response status code to 700", "… 800", "… 900". The 5 failures on Node are
the layer's: 3 of `res.redirect` (no `Content-Type` on the redirect body) and `acceptance/cookie-sessions`
×2; on Bun the first 3 pass, as Bun labels an untyped body.

Raw comparison, plain, counts per class (the same seeds; the addon against the adapter):

| Class | As found | Now |
|---|---|---|
| content-type added | 23,128 | 26,926 (more requests are answered) |
| status text | 17,842 | 18,689 |
| header order / spelling | 11,750 / 10,454 | 12,926 / 9,872 |
| date missing | 7,836 | 0 |
| a body sent with HEAD (addon bug) | 7,248 | 7,555 |
| several values of a header joined | 7,279 | 7,278 |
| `forEach` values (UTF-8 on the addon) | 3,551 | 4,043 |
| log: offset N | 2,565 | 0 |
| answered on the addon, no answer on the adapter (timeout) | 2,448 | 0 |
| framing: chunked / length | 1,708 | 0 |
| framing: length / chunked | 1,207 + 466 (HEAD) | 230 + 0 |
| length differs | 1,182 | 760 |
| no answer on the addon (FIN), answered on the adapter | 1,268 | 0 |
| no answer: FIN on the addon, timeout on the adapter (`close()` on HEAD) | 0 | 550 |
| a status or header value that threw and left the response unusable (log classes) | 2,456 | 0 |
| `pause()`, `resume()`, `close()`, `cork()` after the response: the addon throws, the adapter took them | 834 | 0 |
| `null` or a number as a body: the addon throws, the adapter sent it | 473 | 0 |
| an error thrown out of the adapter as uncaught | 91 | 0 |
| `Connection: close` added where the client had said it | 84 | 0 |
| a status that is no code: the addon's text, the adapter's 500 | 0 | 475 |
| a header name Bun refuses, left out | 0 | 442 |
| a final 1xx: no client reads it on either engine | 0 | 263 (`connection: open / timeout`) |

The respond pass has the same rows; it adds `framing: none / length` (2,393 on both: defect 14) and
`header missing` (2,081 as found, 2,525 now: `Connection: close` to a request that asked, and refused names).

### First round (base `04b10e7f`)

| Check | As found | Now |
|---|---|---|
| `runtests bun` | PASS, 86 lines | PASS, 131 lines |
| `runtests node` | PASS, 134 lines | PASS, 179 lines (the new cases; Node loads nothing changed) |
| `tests/engines.js` | 46 checks | 91 checks, same output on Bun and Node. Of the 45 checks added, 43 fail on the adapter as found; 2 are guards that pass on it (`listen: a port that is not shared`, `wire: tryEnd() with another total has all parts`). The first report said 51, 48 and 3, a miscount: `listen: port` was there before, and a recount by name (the checks of the file as found against those of this one, each statement run on the adapter as found with a time limit) gives these |
| compat, Bun vs Express | 120 / 202 equal | 137 / 202: 17 won, 0 lost |
| compat, Node vs Express | 157 / 202 | 157 / 202, every scenario result identical |
| Express suite on Bun | 1245 passed, 16 failed | 1249 passed, 12 failed, 0 lost |
| raw comparison | 60,000 requests, 5,522 without a difference | 60,000 requests, 7,137 without a difference (7,140 and 7,145 in the runs before the last edits: races); 264 WebSocket sessions; no server died |

Compat scenarios won on Bun: api/settings-etag, middleware/compression-conditional,
compression-encodings, connect-flash, express-session-file-cookie-parser, lusca, passport-local,
response-time, serve-favicon, session-basic, session-cookie-options, session-expiry,
session-regenerate-destroy, session-rolling-resave, session-touch-store, patterns/errors-uncaught,
patterns/redirects. `patterns/methods-invalid` 30 → 17 differences.

Raw comparison, counts per class (400 seeds × 150 requests, the same seeds):

| Class | Before | After |
|---|---|---|
| content-type added | 23,167 | 26,986 (more requests now get an answer) |
| status text | 17,856 | 18,719 |
| header order / spelling | 11,775 / 10,460 | 12,953 / 9,881 |
| date missing | 7,836 | 0 |
| a body sent with HEAD (addon bug) | 7,248 | 7,555 |
| several values joined | 7,297 | 7,296 |
| log: offset N | 2,836 | 3 |
| answered on the addon, timeout on the adapter | 2,448 | 0 |
| framing: chunked / length | 1,713 | 0 |
| framing: length / chunked | 1,674 | 324 |
| length differs | 1,227 | 767 |
| no answer on the addon (FIN), answered on the adapter | 1,276 | 24 |
| incomplete answer | 1,814 | 2,097 (1xx statuses are now sent: no client reads them on either engine) |
| statuses / header values that threw and left the response unusable | 2,295 | 0 |
| aborted on one side only | 477 | 52 (races of clients that close) |
| connection header added | 86 | 0 |

Two runs of the adapter differ in 168 of 60,000 requests, all races of unread uploads.
Other differential checks: 300,000 random multipart bodies (`getParts`, two runs), an argument matrix of every
method against strings, bytes, `SharedArrayBuffer`, numbers, `undefined`, `null`; 300 seeds of a pub/sub
fuzz (24 lines differ, all in the rows "cannot" above); a stress run with vanishing clients and
`app.close()`: no error on either engine.

## Timings

### Fifth round (base `c1aa8cc5` with the addon's patches of the round)

Method as in `express-sendfile.md` and `benchmark/express/run.js`: `benchslot`, the server on one core, the
generator (`benchmark/express/load.c`) on another and its sibling; keep-alive connections, one request in flight on
each; every server first gets 3 s of load, then 7 rounds in which each subject gets 1 s of warm-up and 3 s measured,
the order turning by one from a round to the next; the server's CPU time (user + system, `/proc/<pid>/stat`) and its
instructions in user space (`perf_event_open`) per response; median (min–max) over the rounds. Bun 1.4.5, files on
tmpfs.

**`respondWithFile()` through the layer.** `express.static()` of a file of 1 MB and one of 32 MB (`video/mp4`, a
type Bun sends without a `Content-Disposition`, so that the layer takes the method); "before" is the package at the
base, where the layer streams; beside them `Bun.serve()` answering with a `Bun.file()` of the same file
(`files-bench.js`, appendix):

| file | | before: the layer's stream | now: `respondWithFile()` | `Bun.serve()` and `Bun.file()` |
| --- | --- | ---: | ---: | ---: |
| 1 MB, 100 connections | CPU µs per request | 1,866 (1,792–2,073) | 306.8 (300.6–316.2) | 183.7 (179.6–185.3) |
| | instructions per request | 781,542 (643,400–857,887) | 106,373 (105,133–157,139) | 19,638 (19,442–19,702) |
| | requests/s | 534 (482–556) | 3,241 (3,152–3,314) | 5,390 (5,374–5,512) |
| 32 MB, 8 connections | CPU µs per request | 26,937 (26,696–28,846) | 4,107 (4,035–4,298) | 3,715 (3,676–3,838) |
| | instructions per request | 9,872,864 (9,368,910–10,137,135) | 210,866 (129,897–343,728) | 36,888 (30,582–43,814) |
| | requests/s | 37 (35–37) | 241 (232–247) | 242 (214–265) |

6.1 and 6.6 times less CPU per request, each outside the spread. What is left above `Bun.file()` alone is the
layer (Express's routing, `send`'s stat and head) and the adapter's check of the file (a stat, an open and an fstat
per response, as the addon does it).

**Memory with clients that do not read.** As in `express-sendfile.md`: 1,000 clients ask for a file of 8 MB and
read nothing for 6 seconds, then all of it; the resident memory of the server (`VmRSS`) after 20 downloads and a
collection (`Bun.gc(true)`), and the most while the 1,000 wait; one run, in one `benchslot` call
(`files-memory.js`, appendix):

| | before, MB | while they wait, MB | for each client | all of it read in |
| --- | ---: | ---: | ---: | ---: |
| now: `respondWithFile()` | 34 | 49 | 15 kB | 4.8 s |
| before: the layer's stream | 37 | 490 | 463 kB | 7.0 s |
| `Bun.serve()` and `Bun.file()` | 24 | 29 | 5 kB | 4.6 s |

Every client had the whole file in all three. On Node the same test gave 10 kB for each client with the kernel and
244 kB with the stream (`express-sendfile.md`).

**A request body in parts.** The adapter reads a body with a `Content-Length` of up to 1 MiB with
`request.arrayBuffer()`, in one piece once it is whole. Read in parts as larger ones are (`request.body`,
`_readParts()`), it would come as Bun hands it over: as it arrives, and up to an abort. A JSON POST through the raw
API (`collectBody()`, `JSON.parse()`, one field echoed) and through the layer (`express.json()`); "parts" is the
adapter with the shortcut taken out (`body-bench.js`, appendix):

| body | | raw: whole | raw: parts | layer: whole | layer: parts |
| --- | --- | ---: | ---: | ---: | ---: |
| 200 B, 100 connections | CPU µs per request | 33.0 (32.3–33.7) | 61.4 (61.1–63.1), +86 % | 71.5 (70.7–73.7) | 109.4 (106.6–111.9), +53 % |
| | instructions per request | 35,497 | 93,511 | 78,307 | 161,131 |
| 64 kB, 100 connections | CPU µs per request | 85.4 (82.7–86.2) | 119.8 (116.0–122.0), +40 % | 151.0 (138.2–169.2) | 187.9 (181.3–210.9), +24 % |
| | instructions per request | 134,480 | 192,168 | 210,459 | 296,556 |
| 1 MB, 8 connections | CPU µs per request | 900.6 (872.6–940.5) | 1,056 (1,021–1,155), +17 % | 1,349 (1,273–1,458) | 1,610 (1,534–1,857), +19 % |
| | instructions per request | 1,719,604 | 1,961,031 | 1,928,003 | 2,551,222 |

Every difference is outside the spread. Taken apart, for 200 B on the raw API in another call (the same seven
rounds): `request.arrayBuffer()` 35.9 µs (34.0–36.7), the stream with `for await` 65.1 (62.2–69.8), a reader whose
`read()` stops at the declared length, so that no read waits for the end of the stream, 59.8 (57.9–62.0), +67 %, and
Bun's `readMany()` 60.5 (59.5–62.6). The cost is in making the stream and its reader and in the promise of each read,
which a body that is whole when the handler asks for it pays too: nothing public of Bun tells whether a body is whole
before it is read, and a body that `arrayBuffer()` has taken can no longer be read in parts. The shortcut stays as it
was; whether to pay 67 to 86 % for a small JSON POST on the raw API (53 % through the layer, 17 to 40 % for 64 kB to
1 MB) for parts as they come and what came before an abort is the owner's decision. (The sixth round found a
way without that price for bodies of more than a packet.)

### Fourth round (base `c1aa8cc5`, tree `e64b7205`)

The open costs of the third round's delivery against the head were +4.9 to +5.4 % in CPU time for the
Express scenario `static` on Bun, +5.6 % for `any('/*')` hello and +4.7 % for the raw json case. Each was
measured again, taken apart with variants of `src/bun.js`, and traced to the fixes it pays for.

Method: `benchslot`, the variants interleaved in one call, the order reversed every other round, 10 to 12
rounds of 2 s; per response, the server's CPU time (user + system) and its instructions; the median, the
range, and the median of the per-round ratios with its range and the rounds where the second is lower.
`head2` is the adapter of `c1aa8cc5` with the layer of `e64b7205`, `mine2` this delivery. Only the
instruction counts lie outside the spread for the raw cases; there the CPU time moves within it.

| Scenario | Rounds | CPU ns, head2 → mine2 | CPU | Lower | Instructions | Instructions | Lower |
|---|---|---|---|---|---|---|---|
| Express `static` | 10 | 154,250 (148,434–159,450) → 158,011 (155,739–163,185) | +2.6 % [+1.8 … +5.8] | 0/10 | 184.7k → 192.1k | +4.5 % [+3.2 … +7.1] | 0/10 |
| Express `text` | 10 | 39,490 (38,246–41,731) → 39,766 (38,448–42,149) | +1.9 % [−7.1 … +8.2] | 4/10 | 49.4k → 46.6k | −5.8 % [−6.1 … −5.4] | 10/10 |
| Express `json` | 10 | 44,630 (41,880–46,537) → 43,110 (40,778–44,218) | −2.8 % [−10.4 … +3.7] | 8/10 | 54.7k → 50.0k | −8.7 % [−9.1 … −1.5] | 10/10 |
| raw hello | 11 | 11,279 (11,096–12,573) → 11,624 (11,214–11,753) | +1.7 % [−6.5 … +5.0] | 3/11 | 11.1k → 11.3k | +1.8 % [+1.6 … +1.9] | 0/11 |
| raw json | 11 | 14,891 (14,440–15,245) → 15,093 (14,814–15,948) | +2.1 % [−2.2 … +10.4] | 2/11 | 15.5k → 16.2k | +4.3 % [+3.9 … +4.8] | 0/11 |
| raw late | 11 | 14,548 (13,947–17,521) → 14,975 (14,290–16,741) | +2.1 % [−5.1 … +9.6] | 4/11 | 14.9k → 15.4k | +3.4 % [+3.3 … +3.5] | 0/11 |
| raw `any('/*')` | 11 | 11,203 (11,026–11,763) → 11,616 (11,448–12,074) | +3.7 % [−0.4 … +7.8] | 2/11 | 10.8k → 11.1k | +3.3 % [+3.1 … +3.5] | 0/11 |

`text` and `json` are cheaper: `res.send()` leaves the ETag to `respondWithETag()` on Bun now, whose SHA-1
is Bun's native one.

Where the rest comes from, each part with the fix it is the price of:

- **Every answer: +0.2k instructions (+1.8 %, raw hello).** Spread over the request and the response
  path; no function stands out in the profiles (in `static` the functions that differ add up to about
  0.9 µs, the rest is not attributable at that level).
- **Header values: 3.0 of the 4.4 points of the raw json case.** Its three `writeHeader()` calls each test
  that the value is ASCII (`headerValue()`), about 170 instructions a value. That is the price of the
  first round's fix that sends a value outside ASCII as its UTF-8 bytes, as the addon does, where Bun
  would send Latin-1 (`café` as `caf\xe9`) or throw (a character above U+00FF). The test costs the same
  written as an anchored or a searching regular expression, a loop or `Buffer.byteLength()` (10 to 35 ns
  a call in a micro-benchmark, inside its noise), so it stays. `_headOut()` (no header once the body has
  begun, as `docs/index.d.ts` says of the addon) costs nothing measurable:

  | Variant, raw json, 11 rounds | CPU ns | CPU | Lower | Instructions | Lower |
  |---|---|---|---|---|---|
  | head2 | 13,941 (13,375–14,609) | | | 15.5k | |
  | mine2 | 14,489 (13,982–14,959) | +2.6 % [−0.5 … +11.8] | 2/11 | 16.2k, +4.4 % [+4.3 … +4.6] | 0/11 |
  | without the ASCII test | 14,150 (13,688–15,531) | +1.1 % [−4.4 … +11.4] | 5/11 | 15.7k, +1.4 % [+1.2 … +1.5] | 0/11 |
  | without it and `_headOut()` | 14,390 (13,819–15,081) | +5.0 % [−5.1 … +7.7] | 3/11 | 15.7k, +1.4 % [+1.2 … +1.5] | 0/11 |

- **`any('/*')`: 1.5 of its 3.3 points** (without `_everyMethod`: +1.8 %, as hello), about 160
  instructions a request. The
  function route that Bun registers for every method it knows is the price of PROPFIND, QUERY and the other
  methods outside Bun's nine reaching `any('/*')` with their names where other routes exist (`wire:
  any('/*') is for rare methods, too`), and of an unknown token no longer reaching the app as a GET.
- **A late answer: 2.3 of the 3.4 points of raw late** (without the timer: +1.1 %). `_idle()` calls
  `server.timeout()` twice for an answer that comes after the handler has returned: 38 ns a call in a
  loop, about 330 ns of user time a late answer on the wire. The price of a connection that waits for the
  application not being closed by Bun's idle timeout (`wire: an answer after 13 seconds`, `wire: a body
  that pauses for 13 seconds`). Keeping the state on the response as an own field (`_lifted`) made no
  difference measurable; nine methods were optimized again once, nothing more.
- **`static`: four parts, each smaller than the noise alone, together all of it.** The file comes from
  `uWS.readFile()` and is sent by `respond()` after the handler has returned, under Express's `any('/*')`.
  On `31eae702`, 10 to 12 rounds each:

  | Variant of mine | CPU | Lower | Instructions | Lower |
  |---|---|---|---|---|
  | mine (five runs) | +2.1 to +4.4 % | 0 to 2 of 10–12 | +3.6 to +7.0 % | 0 to 1 |
  | without the four parts below | −1.3 % [−10.9 … +4.7] | 8/12 | −0.3 % [−4.2 … +3.2] | 6/12 |
  | the head's `respond()` | +1.9 % and +2.6 % | 1/12, 2/12 | +1.8 % and +2.5 % | 1/12, 2/12 |
  | without the idle timer, or the readFile `this`, or `_everyMethod` | +1.4 %, +2.6 %, +2.4 % | 4, 1, 1 of 10 | +4.0 %, +4.5 %, +4.4 % | 1, 0, 0 of 10 |
  | the head, with a loop of about 1 µs in `respond()` | +2.3 % [−0.1 … +5.9] | 1/12 | +7.8 % [+5.1 … +10.4] | 0/12 |

  `respond()` as `writeHead()` and `end()` is 3 to 4.5 of the points in instructions: the price of the
  second round's fixes (status, lines and body read before anything is kept, statuses 600–999, values Bun
  refuses sent as spaces, the first status stays, one way to make the `Response`). The idle timer (the
  answer is late), the readFile callback called with itself as `this` (third round) and `_everyMethod`
  are the other 2 together. The loop of about 1 µs shows the scale: what this delivery adds is about half
  of it. Leaving out the space after a header line's colon (`headerLines()`, this round) took 0.8 to 0.9
  points of CPU time and 1.3 to 1.8 of instructions off (two runs): Bun copies a value it takes white space off, 1,162 ns for a `Response` of 1 kB with six
  headers against 1,407 ns with the space (a micro-benchmark).

### Third round (base `a605ab3b`)

Against the adapter of `a605ab3b` as found, whose `src/bun.js` is that of `d7fb6fd7` with `isAncient()`
and `readFile()`. Both files were copied out of the tree before the first call. Each call goes through
`benchslot`, the two files interleaved in every round (the order reversed every other round), 9 rounds
of 2 s with 16 connections after a 1.2 s warm-up. The numbers are CPU ns per request of the server; the
change is the median of the per-round ratios.

| Scenario | req/s, as found → now | CPU ns per request, as found → now | Change | Range | Rounds lower |
|---|---|---|---|---|---|
| hello | 89,933 → 90,230 | 11,116 → 11,079 | +0.6 % | −6.6 … +4.2 % | 2 of 9 |
| json (three headers) | 74,475 → 71,254 | 13,420 → 14,028 | +4.7 % | +0.4 … +8.7 % | 0 of 9 |
| created (status and a header) | 71,033 → 72,415 | 14,070 → 13,797 | −0.7 % | −9.9 … +3.7 % | 5 of 9 |
| late (the answer from a microtask) | 70,956 → 67,505 | 14,055 → 14,806 | +4.0 % | −3.7 … +25.5 % | 2 of 9 |
| post (1 KB upload) | 40,529 → 40,625 | 24,667 → 24,596 | −0.5 % | −4.3 … +1.9 % | 7 of 9 |
| stream (`write()` twice, then `end()`) | 38,005 → 50,175 | 26,303 → 19,923 | −23.5 % | −33.8 … −22.4 % | 9 of 9 |
| parts (`tryEnd()` twice) | 33,713 → 37,673 | 29,645 → 26,494 | −10.2 % | −12.8 … −3.1 % | 9 of 9 |
| notfound | 64,617 → 66,523 | 15,455 → 15,055 | −2.3 % | −11.3 … +0.0 % | 8 of 9 |
| `any('/*')` hello | 91,034 → 86,156 | 10,985 → 11,601 | +5.6 % | −3.1 … +9.8 % | 1 of 9 |
| `respond()` with a status, three lines and JSON | 60,000 → 61,200 | 16,661 → 16,333 | −1.6 % | −6.8 … +1.3 % | 7 of 9 |
| `respond()` hello | 86,106 → 83,106 | 11,610 → 12,051 | +3.0 % | +0.5 … +6.7 % | 0 of 9 |
| `respond()` 201 with a line and JSON | 61,352 → 64,551 | 16,296 → 15,487 | −5.1 % | −9.4 … −3.2 % | 9 of 9 |

The first two of these three calls (hello to `respond()` with JSON) ran while the final checks of this
round ran on other cores. Both files of a round saw that load, but it widens the spread.

The function level: the route function of the adapter called directly with one `Request` and a stub
server, 100,000 calls a sample, the median of 15 samples a run, 7 runs of each file interleaved, in one
call. ns per call, the median of the 7 runs (min–max):

| Scenario | As found | Now |
|---|---|---|
| hello | 198 (196–205) | 219 (216–225) |
| one header | 436 (416–446) | 472 (461–497) |
| json (three headers) | 736 (712–762) | 823 (803–846) |
| ten headers | 3,397 (3,340–3,539) | 3,568 (3,526–3,671) |
| created | 592 (570–646) | 605 (568–648) |
| notfound | 435 (421–442) | 422 (392–483) |
| `respond()` with a status, three lines and JSON | 1,647 (1,532–1,902) | 1,650 (1,574–1,691) |
| `respond()` hello | 221 (214–230) | 232 (230–242) |
| `respond()` 201 with a line and JSON | 983 (972–1,178) | 918 (904–1,301) |
| `respond()` of the layer's 404 page (three lines, 146 bytes) | 1,936 (1,904–1,956) | 2,033 (1,988–2,096) |

The late answer again, three ways in one call (9 rounds): the adapter as found, this change, and this
change without the two calls of Bun's idle timer in `_idle()`; hello beside it, which makes no such call,
as a control. CPU ns per request, the change against the adapter as found (range, rounds lower):

| Scenario | As found | Now | Now without the two calls |
|---|---|---|---|
| late | 14,145 | 15,181: +6.5 % (+0.6 … +10.5 %, 0 of 9) | 14,651: +3.5 % (−0.8 … +6.1 %, 2 of 9) |
| hello | 11,195 | 11,619: +2.1 % (−8.6 … +8.7 %, 3 of 9) | 11,463: +2.5 % (−6.7 … +7.6 %, 3 of 9) |

The two calls cost about 530 ns a late answer, half of its cost; hello moves within its spread.

`readFile()`, whose one change is the `this` of the callback: one call at a time on one file, 1,000 calls
a sample, the median of 15 samples a run, 7 runs of each interleaved in one call; µs per call, the median
of the runs (min–max), with the addon under Node 26 beside it:

| File | As found | Now | The addon |
|---|---|---|---|
| 1,000 bytes | 123.3 (121.5–125.7) | 123.7 (121.3–127.4) | 57.2 (56.0–58.1) |
| 65,536 bytes | 144.9 (142.2–157.2) | 147.3 (143.3–149.2) | 104.2 (102.6–111.3) |

No change outside the spread. One call at a time, Bun's five trips to its thread pool take 2.2 times as
long as the addon's one job for a small file, and 1.4 times for 64 kB.

Express on Bun: `benchmark/express` with `--target` a build of this tree, the layer of `a605ab3b` on the
adapter as found and on this one, 5 alternations of 2 rounds of each in one `benchslot` call a scenario.
CPU µs and instructions per request of the server, medians (min–max), and in how many of the 10 rounds
this change was lower:

| Scenario | CPU µs per request, as found → now | Change | Lower | Instructions per request, as found → now | Change | Lower |
|---|---|---|---|---|---|---|
| text | 38.87 (36.18–40.78) → 37.51 (36.80–41.70) | −3.5 % | 6 of 10 | 46.9k (46.8–47.2) → 47.2k (47.2–47.3) | +0.8 % | 0 of 10 |
| json | 41.37 (40.59–45.00) → 43.20 (40.90–48.08) | +4.4 % | 3 of 10 | 50.4k (50.3–50.5) → 50.8k (50.6–50.9) | +0.8 % | 0 of 10 |
| headers | 47.97 (45.97–50.48) → 47.44 (47.05–49.05) | −1.1 % | 5 of 10 | 70.0k (69.9–70.2) → 70.3k (70.1–70.4) | +0.3 % | 0 of 10 |
| cookies | 46.35 (44.16–48.46) → 46.11 (44.01–48.88) | −0.5 % | 5 of 10 | 61.2k (61.1–61.3) → 61.5k (61.2–61.7) | +0.4 % | 1 of 10 |
| post-json | 75.44 (74.21–80.31) → 77.63 (76.12–78.67) | +2.9 % | 2 of 10 | 79.7k (79.5–80.0) → 80.7k (80.5–80.8) | +1.2 % | 0 of 10 |
| conditional | 44.67 (44.05–44.97) → 43.95 (43.53–45.17) | −1.6 % | 8 of 10 | 50.3k (50.2–50.5) → 50.1k (50.0–50.3) | −0.4 % | 10 of 10 |
| not-found | 37.51 (36.67–39.37) → 37.53 (36.54–38.09) | +0.1 % | 6 of 10 | 52.0k (51.8–52.0) → 52.8k (52.7–52.8) | +1.6 % | 0 of 10 |
| write | 48.38 (47.02–49.96) → 36.84 (36.62–37.42) | −23.8 % | 10 of 10 | 54.6k (54.4–54.9) → 40.7k (40.6–40.8) | −25.6 % | 10 of 10 |
| static | 115.61 (113.17–119.50) → 121.81 (118.35–127.21) | +5.4 % | 0 of 10 | 110.4k (107.6–119.4) → 118.4k (117.8–122.1) | +7.2 % | 1 of 10 |
| static-64k | 346.18 (337.36–355.53) → 350.35 (336.70–367.87) | +1.2 % | 3 of 10 | 196.3k (189.5–209.1) → 200.4k (188.1–225.6) | +2.0 % | 3 of 10 |

How many times the adapter's `_idle()` runs (a counter in a copy, 5 requests each): twice a request in
post-json, static and static-64k, whose answers come after the handler has returned (after the body,
after `readFile()`), never in the others. static again, four ways in one call (10 rounds of each), to
find its cost:

| static | CPU µs per request | Change | Lower | Instructions per request | Change | Lower |
|---|---|---|---|---|---|---|
| as found | 117.06 (113.22–128.24) | | | 108.5k (107.7–115.7) | | |
| now | 122.77 (118.08–134.70) | +4.9 % | 2 of 10 | 118.0k (112.7–126.7) | +8.8 % | 1 of 10 |
| now without the two idle-timer calls | 122.47 (117.41–127.46) | +4.6 % | 2 of 10 | 117.6k (113.0–121.0) | +8.4 % | 0 of 10 |
| now, `readFile()` calling back as a plain function | 121.36 (118.83–129.19) | +3.7 % | 2 of 10 | 117.3k (112.6–125.0) | +8.1 % | 1 of 10 |

The adapter's methods that the layer calls for it are the same in number on both files (counted: one
each of `getFullUrl()`, `getUrl()`, `getHeaders()`, `onAborted()`, `cork()`, `respond()`, `end()`).
The answer the layer gives for such a file, at the function level (as above, 20,000 answers a sample;
`onAborted()`, then `cork()` and `respond()` with six header lines and 1,000 bytes): 5,684 (5,600–5,863)
→ 6,062 ns (5,948–6,181) where it comes after the handler returned, 3,848 (3,754–3,903) → 4,144 ns
(4,047–4,367) where it comes in it. That is some 300 to 400 ns of the 5 to 6 µs.

Decisions:
- **json +4.7 %** (0 of 9 rounds lower; +87 ns a call): kept, as in the first two rounds. It is the safe
  `end()`, which keeps the process alive on a status of 700, keeps answers that have a header value Bun
  refuses, and keeps non-ASCII header values from being corrupted (first round).
- **`any('/*')` +5.6 %** (1 of 9 rounds lower; +4.6 % in the second round, +0.7 to +3 % in the first):
  kept. `any('/*')` is a function route, so methods outside Bun's nine reach it; without that, `PROPFIND`
  and `QUERY` got no answer where other routes exist. The path is also taken from the whole URL where a
  Host header is no host; that fixes a security defect (R2).
- **late +4.0 %** (2 of 9 rounds lower; +6.5 %, 0 of 9 lower, in the three-way run): kept. About half
  of it is the two calls of Bun's idle timer (`server.timeout()`) that an answer pays which comes after
  its handler returned: the timer is lifted while the application works on it and set again when it is
  done, some 530 ns. Without them Bun closes a connection whose answer takes longer than 10 seconds, and
  the answer is lost (`wire: an answer after 13 seconds`, `wire: a body that pauses for 13 seconds`, both
  failing on the adapter as found). The other half is that of `end()`, as for hello. The calls could be
  saved where an answer comes within a few seconds, by one timer per app that lifts the timeout only of
  answers still open after some seconds: not done in this round (a decision).
- **`respond()` hello +3.0 %** (0 of 9 rounds lower; +11 ns a call): kept. `respond()` is now
  `writeHead()` and `end()`. It checks the status and the values as the other methods do, and leaves
  nothing half-written when it throws (second round). `respond()` with a status and lines is as fast as
  before or faster (−1.6 %, −5.1 %).
- **Express on Bun**: the CPU time stays within its spread in eight of the ten scenarios, and `write` is
  23.8 % faster (as `stream` above). The instructions grow by 0.3 to 1.6 % where the answer is given at
  once, the most for the not-found page (its `respond()` costs +97 ns at the function level), and by
  1.2 % for post-json, which pays the two idle-timer calls. **static is +4.9 to +5.4 % in CPU time (0 and 2 of 10 rounds lower) and +7 to +9 % in
  instructions, and its cause was not found in this round**: neither the timer calls nor the `this` of
  `readFile()`, with the same calls into the adapter, and a function level that explains 300 to 400 ns of
  it. static-64k moves within its spread. An open item: the next step is to take the adapter as found and
  this file apart against each other on this scenario.

### Second round (base `d7fb6fd7`)

Against the adapter of `d7fb6fd7`, 9 rounds a scenario, CPU ns per request, the median of the
per-round ratios (rounds lower in brackets): hello +2.0 % (2 of 9), json +7.0 % (0 of 9), created
+0.6 % (4 of 9), late +6.9 % (1 of 9), post −1.6 % (7 of 9), stream −24.8 % (9 of 9), parts −9.9 % (9
of 9), notfound −1.9 % (8 of 9), `any('/*')` hello +4.6 % (0 of 9). `respond()` with the read of the
request's `Connection` header (to say `Connection: close` where the client asked): +5.4 %, +17.3 % for
a hello and +6.7 % for a 201; without it −1.4 %, +3.4 % and −1.7 % (in one call, three-way): the read
was dropped (decisions). In the Express layer on Bun the not-found page first cost +3.4 % in
instructions, the check for an application's `Content-Type` on every `end()` with a body; it now
compares the length of the name first (`isType`). The third round's numbers above, against
`a605ab3b`, whose adapter is that of `d7fb6fd7` with `isAncient()` and `readFile()`, take the place of
these.

### First round (base `04b10e7f`)

Through `benchslot`, before = the adapter as found, interleaved per round, CPU ns per request, medians:

| Scenario | Rounds | After vs before | Range | Rounds lower |
|---|---|---|---|---|
| hello | 9 | +0.6 % | −10.6 … +6.2 % | |
| json (three headers) | 13 | +4.1 % | −0.7 … +11.7 % | 1 of 13 |
| created (status + header) | 9 | −0.2 % | | |
| late (answer from a microtask) | 9 | +5.3 % | −4.3 … +26.1 % | |
| post | 9 | +0.5 % | | |
| stream | 9 | −24.1 % | | 9 of 9 |
| parts (`tryEnd` in parts) | 9 | −8.7 % | | 8 of 9 |
| notfound | 11 | −1.1 % | −10.1 … +90.3 % | 7 of 11 |
| `any('/*')` hello / read / late | 13 / 13 / 9 | +0.7 / +1.1 / +0.6 % | base against itself −1.0 / −0.0 / −0.6 % | |
| `any('/*')` hello, the Host fix alone | 9 | +1.2 % | −2.7 … +6.2 % | 4 of 9 (noise) |

In that last run the adapter as found was 3.1 % faster than the current file without the Host fix (9 of 9
rounds), where the 13-round run above gave +0.7 %. The two runs disagree; the cost of the current file
on `any('/*')` is somewhere between +0.7 % and +3 %.

The final file against the adapter as found, one call, 7 rounds:

| Scenario | After vs before | Range | Rounds lower |
|---|---|---|---|
| hello | +1.6 % | −1.0 … +4.3 % | 3 of 7 |
| json | +5.0 % | −3.8 … +10.4 % | 1 of 7 |
| notfound | −2.0 % | −4.0 … +4.1 % | 4 of 7 |
| `any('/*')` hello | +2.1 % | −3.8 … +17.6 % | 2 of 7 |
| post (1 KB upload) | +1.6 % | +0.2 … +5.9 % | 0 of 7 |

hello, notfound and `any('/*')` are inside the noise. json and post are not: see the decisions.

Function level (the route function of the adapter called directly with one `Request` and a stub
server, 100,000 calls per sample, the median of 15 samples per run, 7 runs of each file interleaved; ns
per call of the handler and the `Response`): hello 202 → 222,
one header 425 → 485, json 684 → 766, ten headers 3,302 → 3,522, created 578 → 575, notfound 423 → 430.

Decisions:
- **json +4 to +5 %**: kept. The cost is spread over the safe `end()` (template for every status, the
  `Response` made before state changes, header values checked); variants without the ASCII check,
  without the per-header `try` and without the markup check measured +3.5 % to +5.3 % in the same run,
  so no single piece can be dropped for it. These fix a process that dies (status 700), answers lost on
  a header value Bun refuses, and corrupted non-ASCII header values.
- **post +1.6 %** (0 of 7 rounds lower; +0.5 % in an earlier 9-round run): kept. The upload path reads
  `Content-Length` with `declaredLength()`, which fixes a throw and a last chunk delivered twice when the
  header comes twice.
- **The 404 page** cost +3 % with a `content-type` header; a typed `Blob` gives the label at the cost
  of the original (430 vs 423 ns).
- **Untyped bodies** (leaving out Bun's `Content-Type` everywhere) dropped: a direct stream per answer
  costs +55 % on a 100-byte page. Kept only for pages and parts.
- **`node:http` on Bun** as the base (for raw targets and header order) dropped: +92 % per request;
  Bun's internal `onNodeHTTPRequest` form answered 403 or crashed.

## Needs the layer (`src/express/**`)

Applied in the fifth round, these lines only (two other tasks change `http.js` and `server.js` meanwhile: the
'upgrade' event, and the body of a request that was answered early):

- `src/express/http.js`, `keepHeaders()` (lines 373-376): on Bun the list of the headers is kept, elsewhere the string
  of `getJoinedHeaders()`. It chose by whether `getJoinedHeaders` is there, which the adapter now has: on Bun the list
  would be joined, to be split again when asked for.
- `src/express/http.js`, the comment of `MAX_UNPAUSED_BODY` (lines 675-676) and `onBody()` (line 690): the half for
  Bun and its `isBun` condition go, as `pause()` holds a body back on Bun too.
- `src/express/http.js`, `_sendFile()` (lines 1546-1555): on Bun not where the response has a timeout, which asks
  `getWriteOffset()` whether the file goes on (`timedOut()`), and Bun does not tell, nor while the body of the request
  is still coming, which Bun would drop once it has the response (`patterns/large-files`, the upload: its body never
  came); the comment says where the method returns false on Bun.
- `src/express/uws-listener.js`, `closeIdleConnections()` (lines 209-212): the app's `closeIdleConnections(port)`
  where it has one (the adapter now, and the addon on Windows, which was not run), else all connections when none
  has a request, as before.
- Not the layer: `benchmark/express/uws.js`, `sendStatic()` (lines 48-52), the floor of the Express benchmark, reads a
  file where `respondWithFile()` returns false. It did not look at what the method returned, and under Bun, where the
  method now refuses the `application/octet-stream` of the benchmark's files (Bun would add a `Content-Disposition`),
  `static-1m` got no answer: the handler returned without one, an uncaught error (`floor-check.js`); its README says
  so.

Applied in the fourth round to the `src/express/http.js` of the tree `e64b7205`, these lines only (two
other tasks change other parts of the file):

- `beginChunked()` goes: the adapter's `beginWrite()` begins the body in parts as on the addon, where
  the layer's `write('')` did on Bun. One path on both engines, no change on the wire. With it the
  adapter can ignore an empty `write()` as the addon does: that item of the third round waited for this
  diff and is done (`wire: an empty write(), then end() with a body`).
- `closesConnection()` also says close on Bun where the request said close and the application did not
  set `Connection`, as Node decides it. uWS closes such a connection and says `Connection: close`
  without being told; Bun closes it too, but says so only when told, and the adapter does not read the
  request's header for it (see the decisions). The layer tells it where it has read the request's
  headers already: `res.send()` has, for `req.fresh` on GET and HEAD, and so have most middlewares.
  Reading them for the purpose costs where nothing else does. The second round's form of this diff read
  them on both engines: an answer written with `res.write()` then cost on Node, where it changes
  nothing, +21.6 % in instructions and +7.9 % in CPU time (0 of 10 rounds lower); read on Bun only, it
  cost there +18.3 % and +12.0 % (2 of 10 lower). `renderHead()` keeps its own reading of the header.
- `sendsTagged()` no longer asks whether `uws.respondWithETag` is a function: the adapter has it now, so
  `res.send()` leaves the ETag to it on Bun as on the addon (Timings, fourth round: −5.8 % and −8.7 % in
  instructions for the text and json scenarios).

The idle timer of a late answer (`_idle()`) does not wait for the layer: it is the adapter's alone.

Checked with the compatibility scenarios on the tree `e64b7205`: on Bun 155 of 205 the same and 50 only
as `known.js` says (136 and 69 with the adapter and layer of `c1aa8cc5`), on Node 194 and 11, as before;
`patterns/connection-close` is the same on both engines. The second round measured the cost of the two
first changes: none. The layer as it was against the layer with the diff, 5 alternations of 2 rounds in
one `benchslot` call an engine: on Node text −3.0 % in CPU time (5 of 10 rounds lower) and −0.1 % in
instructions, write −4.1 % (6 of 10) and +0.5 %; on Bun text +1.0 % (3 of 10) and +0.1 %, write −2.1 %
(5 of 10) and +0.2 %. On Node all three changes run the code they ran before.

```diff
--- a/src/express/http.js
+++ b/src/express/http.js
@@ -749,12 +749,19 @@ const KEEP_ALIVE = /(?:^|\W)keep-alive(?:$|\W)/i;
 const CHUNKED = /(?:^|\W)chunked(?:$|\W)/i;
 
 /* Whether the connection closes after the response, as Node decides it: the application said close in
- * Connection or, saying nothing there, answered 204 or 304 with a chunked Transfer-Encoding */
+ * Connection or, saying nothing there, the request said close or the answer is 204 or 304 with a chunked
+ * Transfer-Encoding. uWS closes a connection whose request said close, and says so, untold. Bun closes it
+ * too but says so only when told: the layer tells it where it has read the request's headers already, as
+ * reading them costs where nothing else does (res.write()) */
 function closesConnection(res) {
     const headers = res._headers;
-    if (headers === null) return false;
-    const connection = headers.connection;
+    const connection = headers === null ? undefined : headers.connection;
     if (connection !== undefined) return CONNECTION_CLOSE.test(connection);
+    if (isBun && res.req !== undefined && res.req._headers != null) {
+        const asked = res.req._headers.connection;
+        if (asked !== undefined && CONNECTION_CLOSE.test(asked)) return true;
+    }
+    if (headers === null) return false;
     const code = res.statusCode;
     return (code === 204 || code === 304) && headers['transfer-encoding'] !== undefined && CHUNKED.test(headers['transfer-encoding']);
 }
@@ -797,7 +804,7 @@ function writeEnd(res, chunk, encoding) {
     } else if (res._headers !== null && res._headers['transfer-encoding'] !== undefined) {
         /* chunked, even when empty; uWS writes the Transfer-Encoding */
         writeHead(res, uws);
-        beginChunked(uws);
+        uws.beginWrite();
         if (chunk) uws.write(bodyOf(chunk, encoding));
         uws.end();
     } else {
@@ -829,7 +836,7 @@ function respond(res, uws, body) {
 /* res.send() can leave the ETag of Express to uWS, which makes it of the body as it writes it, in the call that
  * sends the response: the body is written once, whatever its length. Only for a response of uWS that goes out
  * whole, in one respond() with a body, and that nothing sees go: end() and writeHead() as they are, and no
- * conditional request, whose freshness needs the tag before the status is chosen. Bun has no respondWithETag */
+ * conditional request, whose freshness needs the tag before the status is chosen */
 const NOT_TAGGING = 0;
 const WEAK_TAG = 1;
 const STRONG_TAG = 2;
@@ -839,7 +846,7 @@ function sendsTagged(res) {
     const uws = res._uws;
     const req = res.req;
     const code = res.statusCode;
-    if (uws === undefined || typeof uws.respondWithETag !== 'function' || res._aborted || res._uwsDone) return false;
+    if (uws === undefined || res._aborted || res._uwsDone) return false;
     if (res.end !== ServerResponse.prototype.end || res.writeHead !== ServerResponse.prototype.writeHead) return false;
     if (code < 200 || code > 999 || code === 204 || code === 205 || code === 304) return false;
     if (res._headers !== null && res._headers['transfer-encoding'] !== undefined) return false;
@@ -1361,13 +1368,7 @@ function beginParts(res) {
     const uws = res._uws;
     writeHead(res, uws);
     res._stream = newStream(-1);
-    beginChunked(uws);
-}
-
-/* Sends the head and begins a chunked body. src/bun.js has no beginWrite: a write, even empty, does there */
-function beginChunked(uws) {
-    if (isBun) uws.write('');
-    else uws.beginWrite();
+    uws.beginWrite();
 }
 
 function writeAfterEnd(res, callback) {
```

The layer no longer calls `writeHeader()`, so the first round's note on non-ASCII values passed to it
is void: `respond()` and `writeHead()` take the head in Latin-1 on both engines.
`closeIdleConnections()` in `src/express/server.js` (l. 290–292) still closes the whole app when no
request is running, not the idle connections.

## Needs the tests of the package (`tests/respond.js`, `tests/request.js`)

`tests/respond.js` leaves 19 checks out on Bun. 13 of them pass there now; the diff runs them on both
engines (respond.js on Bun: 48 checks as it is, 61 with the diff; on Node it is unchanged, 65). The 6
still left out cannot pass on Bun: the values of a name sent as one line, a 204's `Content-Length: 0`
(Bun leaves it out), `Connection: close` in the answer to a request that asked to close (see the
decisions), the two checks of interim responses, and a GET answered without a body (Bun sends
`Content-Length: 0`). Both files are as they were in `d7fb6fd7`; the diffs of this section were
applied again on `f762d462` and on `a605ab3b` with the final file and give the same counts.

Fourth round: on the tree `e64b7205` `respond.js` checks 68 on Node and 51 on Bun as it is, its 1,008
byte-for-byte cases of `respondWithETag()` included, whose exemption for Bun this delivery takes out. Its
other guards for Bun are those the diff below takes out; the diff was not applied again on this tree.

```diff
--- a/tests/respond.js
+++ b/tests/respond.js
@@ -228,8 +228,8 @@
     check('respond: length of the body', r.field('content-length')[0], String(BODY.length));
     check('respond: body', r.body.toString(), BODY);
     check('respond: kept open', r.closed, false);
+    check('respond: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
     if (!bun) {
-        check('respond: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
         check('respond: fields in order, Date and length last', r.fields.map(([name]) => name).join(','), 'content-type,x-latin,x-twice,x-twice,date,content-length');
     } else {
         check('respond: Latin-1 value of a string', r.field('x-latin')[0], 'caf\xe9');
@@ -252,27 +252,23 @@
 
     r = await request('/respond-empty');
     check('respond without a body: status', r.status, 'HTTP/1.1 204 No Content');
-    if (!bun) {
-        check('respond without a body: the length of the application only', r.field('content-length').join(','), '0');
-        check('respond without a body: nothing after the head', r.raw.length, r.head.length);
-    }
+    /* Bun leaves out a Content-Length of a 204 */
+    if (!bun) check('respond without a body: the length of the application only', r.field('content-length').join(','), '0');
+    check('respond without a body: nothing after the head', r.raw.length, r.head.length);
 
     r = await request('/respond-close');
     check('respond closing: Connection: close once', r.field('connection').join(','), 'close');
-    if (!bun) check('respond closing: closed', r.closed, true);
+    check('respond closing: closed', r.closed, true);
 
     r = await request('/respond-close-own');
     check('respond closing, own Connection field: as it is, once', r.field('connection').join(','), 'Close');
-    if (!bun) {
-        check('respond closing, own Connection field: spelled as given', r.head.includes(Buffer.from('Connection: Close\r\n')), true);
-        check('respond closing, own Connection field: closed', r.closed, true);
-    }
+    check('respond closing, own Connection field: spelled as given', r.head.includes(Buffer.from('Connection: Close\r\n')), true);
+    check('respond closing, own Connection field: closed', r.closed, true);
 
-    if (!bun) {
-        r = await request('/respond-asked', 'Connection: close\r\n');
-        check('respond to a request that closes: Connection: close', r.field('connection').join(','), 'close');
-        check('respond to a request that closes: closed', r.closed, true);
-    }
+    r = await request('/respond-asked', 'Connection: close\r\n');
+    /* Bun closes it without saying so */
+    if (!bun) check('respond to a request that closes: Connection: close', r.field('connection').join(','), 'close');
+    check('respond to a request that closes: closed', r.closed, true);
 
     r = await request('/respond-later');
     check('respond from a later tick: field', r.field('x-later')[0], 'yes');
@@ -286,21 +282,17 @@
 
     r = await request('/head-parts');
     check('writeHead then parts: body', r.body.toString(), 'abcd');
-    if (!bun) {
-        check('writeHead then parts: chunked', r.field('transfer-encoding')[0], 'chunked');
-        check('writeHead then parts: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
-    }
+    check('writeHead then parts: chunked', r.field('transfer-encoding')[0], 'chunked');
+    check('writeHead then parts: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
 
     r = await request('/head-close');
     check('writeHead closing: body', r.body.toString(), 'abcd');
     check('writeHead closing: Connection: close once', r.field('connection').join(','), 'close');
-    if (!bun) {
-        check('writeHead closing: the declared length', r.field('content-length')[0], '4');
-        check('writeHead closing: closed once the body is out', r.closed, true);
-    }
+    check('writeHead closing: the declared length', r.field('content-length')[0], '4');
+    check('writeHead closing: closed once the body is out', r.closed, true);
 
     r = await request('/omit-date');
-    if (!bun) check('omitDate: the Date of the application only', r.field('date').join(','), 'Thu, 01 Jan 2026 00:00:00 GMT');
+    check('omitDate: the Date of the application only', r.field('date').join(','), 'Thu, 01 Jan 2026 00:00:00 GMT');
     check('omitDate: body', r.body.toString(), BODY);
 
     r = await request('/interim');
@@ -316,12 +308,11 @@
     check('writeInterim once the response began: not written', r.interim.length, 0);
     check('writeInterim once the response began: the response', r.body.toString(), 'late');
 
-    if (!bun) {
-        r = await request('/without-body-close');
-        check('endWithoutBody without a length, closing: no length', r.field('content-length').length, 0);
-        check('endWithoutBody without a length, closing: Connection: close', r.field('connection').join(','), 'close');
-        check('endWithoutBody without a length, closing: closed', r.closed, true);
-    }
+    r = await request('/without-body-close');
+    /* Bun sends a length with every answer to GET */
+    if (!bun) check('endWithoutBody without a length, closing: no length', r.field('content-length').length, 0);
+    check('endWithoutBody without a length, closing: Connection: close', r.field('connection').join(','), 'close');
+    check('endWithoutBody without a length, closing: closed', r.closed, true);
 
     uWS.us_listen_socket_close(token);
     if (failures) {
```

`tests/request.js` checks on Bun that `forEach()` gives what `getHeaders()` gives, a character per byte.
The addon's `forEach()` decodes the values from UTF-8, so a value with bytes over 0x7f differs. The adapter
can decode them too, at no cost to any other path (the layer reads headers with `getHeaders()`), but
that changes what 6 checks of `tests/request.js` expect on Bun, so it is not in this change: a
decision. With the two diffs below, `request.js` passes on both engines (on Bun 71 checks, 61 as it is; on
Node 82, as it is), and `forEach()` gives the same values on both.

```diff
--- a/src/bun.js
+++ b/src/bun.js
@@ -634,11 +634,12 @@
         return queryValue(this._query, key);
     }
 
+    /* the values decoded from UTF-8, as the addon gives them; getHeader() and getHeaders() give a character per byte */
     forEach(cb) {
-        this._live().headers.forEach((value, key) => cb(key, value));
+        this._live().headers.forEach((value, key) => cb(key, ASCII.test(value) ? value : Buffer.from(value, 'latin1').toString('utf8')));
     }
 
-    /* what forEach gives, in one array: the values as the runtime gives them, not converted */
+    /* the headers in one array, the values a character per byte, as getHeader() gives them */
     getHeaders() {
         const headers = [];
         this._live().headers.forEach((value, key) => headers.push(key, value));
```

```diff
--- a/tests/request.js
+++ b/tests/request.js
@@ -148,8 +148,9 @@
         ['X-Unicode', Buffer.from('a café ✓ b', 'utf8').toString('latin1')], ['X-Latin1', 'x été x'], ['Connection', 'close']];
     const [r] = await send([Buffer.from(head('GET', '/a/b?x=1&y=%20z', headers), 'latin1')]);
     if (isBun) {
-        /* as the runtime gives them */
-        check('getHeaders gives what forEach gives', JSON.stringify(r.headers), JSON.stringify(r.each));
+        /* in the runtime's order, forEach decoding from UTF-8 what getHeaders gives a character per byte */
+        const decoded = r.headers.map((item, i) => (i % 2 === 0 ? item : Buffer.from(item, 'latin1').toString('utf8')));
+        check('forEach gives the values of getHeaders decoded from UTF-8', JSON.stringify(r.each), JSON.stringify(decoded));
     } else {
         const names = ['host', 'x-custom', 'accept', 'x-custom', 'cookie', 'cookie', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site',
             'empty', 'x-unicode', 'x-latin1', 'connection'];
@@ -203,13 +204,9 @@
         const value = highTrimmed(bytes);
         const each = r.each[r.each.indexOf(key) + 1];
         const all = r.headers[r.headers.indexOf(key) + 1];
-        if (isBun) {
-            check(`getHeaders of ${name} with bytes from 0x80 up is what forEach gives`, all, each);
-        } else {
-            check(`getHeader of ${name} with bytes from 0x80 up, Latin-1`, r.high[key], value.toString('latin1'));
-            check(`forEach of ${name} with bytes from 0x80 up, UTF-8`, each, value.toString('utf8'));
-            check(`getHeaders of ${name} with bytes from 0x80 up, Latin-1`, all, value.toString('latin1'));
-        }
+        check(`getHeader of ${name} with bytes from 0x80 up, Latin-1`, r.high[key], value.toString('latin1'));
+        check(`forEach of ${name} with bytes from 0x80 up, UTF-8`, each, value.toString('utf8'));
+        check(`getHeaders of ${name} with bytes from 0x80 up, Latin-1`, all, value.toString('latin1'));
     }
 
     /* the Express layer: as node:http, one character per byte (on Bun: as the runtime gives them) */
```

## Needs native code

What the addon of `e64b7205` still does that the adapter does not copy. Run with `node bh-native.js <dist>`
and `node c16-detach.js <dist>` (appendix):

| # | Defect | Wire / result |
|---|---|---|
| 14 | `endWithoutBody()` and `respond(status, lines)` without a body, on a GET | neither `Content-Length` nor chunks, the connection kept: the client waits for the close. `docs/index.d.ts` now says that no length is written |
| 15 | `respond()` and `writeHead()` with `Content-Length` or `Transfer-Encoding` in the header lines | the addon's framing as well: `respond('200 OK', 'Transfer-Encoding: chunked\r\n', 'hello')` sends `Transfer-Encoding: chunked`, `Content-Length: 5` and `hello` unchunked; `Content-Length: 5` in the lines sends two `Content-Length`; with `writeHead()` and `write()`, `Content-Length: 5` and `Transfer-Encoding: chunked` with a chunked body. Item 07 of the addon looks at `writeHeader()` only (the Express layer leaves both out of its lines where uWS frames) |
| 16 | `onData()` detaches every chunk when the handler returns, the last one too; `collectBody()` detaches a body that came in one piece, not one that came in parts | `c16-detach.js` (appendix): a chunk kept from `onData()` reads 0 bytes later, also the last one, which the documentation of `onData()` ("You MUST copy the data of chunk if isLast is not true") lets the application keep; a body of `collectBody()` in one piece reads 0 bytes, one in three pieces stays whole. Either the documentation says to copy every chunk, or the last is not detached |

Fixed in the addon, and no longer reproduced on `e64b7205` (the same scripts): 1 (`tryEnd('', 3)` ended the
response; now `[true, false]`, and the body follows), 2 (`tryEnd('abc', undefined)` sent
`Content-Length: 9223372036854775808`; now 3), 3 (CR LF in a header value went as written; now as spaces),
4 (`getMethod()` lower-cased in place), 5 (`getQuery(key)` decoded in place), 9 (CR LF before the request
line left the connection open; now skipped, as RFC 9112 2.2 asks of a server), 10 (after `any('/*', null)`,
`POST /a` ran the handler of `get('/a')`), 11 (`WebSocket.getRemoteAddressAsText()` was empty) and 13 (a
lone surrogate went as WTF-8, and `etag()` hashed those bytes; now U+FFFD on both engines). Since the third
round: 6 (a body sent with HEAD, 204 and 304), 7 (`Transfer-Encoding` of `writeHeader()` beside the addon's
`Content-Length`) and 12 (`api/close-all-connections` killed the process). Since the second round: close
codes 3000–3999 (sent as given), `app.ws('/x', 5)` (no crash), a request header byte over 0x7f cutting the
value (defect 8 of the first round). A header written before `upgrade()` without `writeStatus('101 …')`
gives `200 OK` (documented).

## Appendix

`bh-native.js` (native reproductions):

```js
const dist = process.argv[2]; const uWS = require(dist + '/index.js'); const net = require('net');
const WS = require('ws');
const app = uWS.App();
const late = (res, f) => setTimeout(() => { try { res.cork(f); } catch (e) { console.log('   later:', e.message); } }, 20);
app.get('/tryend-empty', (res) => { res.onAborted(() => {}); console.log(res.tryEnd('', 3)); late(res, () => res.tryEnd('abc', 3)); })
   .get('/endwithoutbody-undefined', (res) => res.endWithoutBody(undefined))
   .get('/tryend-undefined', (res) => { res.onAborted(() => {}); console.log(res.tryEnd('abc', undefined)); })
   .get('/crlf-value', (res) => res.writeHeader('x-a', 'a\r\nx-injected: b').end('ok'))
   .get('/method', (res, req) => res.end([req.getCaseSensitiveMethod(), req.getMethod(), req.getCaseSensitiveMethod()].join(' ')))
   .get('/query', (res, req) => res.end([req.getQuery(), req.getQuery('a'), req.getQuery()].join(' | ')))
   .any('/head-body', (res) => res.end('hello'))
   .get('/204-body', (res) => res.writeStatus('204 No Content').end('hello'))
   .get('/te', (res) => res.writeHeader('Transfer-Encoding', 'chunked').end('body'))
   .get('/latin1', (res, req) => res.end(JSON.stringify(Buffer.from(req.getHeader('x-a')).toString('latin1'))))
   .get('/surrogate', (res) => res.writeHeader('x-s', 'a\ud800b').end('a\ud800b'))
   .get('/no-length', (res) => res.endWithoutBody())
   .get('/respond-304-body', (res) => res.respond('304 Not Modified', 'ETag: "x"\r\n', 'hello'))
   .get('/lines-te', (res) => res.respond('200 OK', 'Transfer-Encoding: chunked\r\n', 'hello'))
   .get('/lines-length', (res) => res.respond('200 OK', 'Content-Length: 5\r\n', 'hello'))
   .get('/lines-length-write', (res) => { res.writeHead('200 OK', 'Content-Length: 5\r\n'); res.write('he'); res.end('llo'); })
   .ws('/ws', { open: (ws) => console.log(JSON.stringify(Buffer.from(ws.getRemoteAddressAsText()).toString())) });
const other = uWS.App().get('/a', (res) => res.end('the get handler')).any('/*', null);
const raw = (port, text) => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => s.write(Buffer.from(text, 'latin1'))); let out = '';
    s.on('data', (d) => { out += d.toString('latin1'); }); setTimeout(() => { s.destroy(); resolve(JSON.stringify(out)); }, 200); });
app.listen('127.0.0.1', 0, (ls) => other.listen('127.0.0.1', 0, async (ls2) => {
    const port = uWS.us_socket_local_port(ls), port2 = uWS.us_socket_local_port(ls2);
    const get = (path, extra = '') => `GET ${path} HTTP/1.1\r\nHost: x\r\n${extra}\r\n`;
    for (const [p, text] of [[port, get('/tryend-empty')], [port, get('/endwithoutbody-undefined')], [port, get('/tryend-undefined')],
        [port, get('/crlf-value')], [port, get('/method')], [port, get('/query?a=%41&b=1')], [port, 'HEAD /head-body HTTP/1.1\r\nHost: x\r\n\r\n'],
        [port, get('/204-body')], [port, get('/te')], [port, get('/latin1', 'x-a: caf\xe9\r\n')], [port, '\r\n' + get('/method')],
        [port2, 'POST /a HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n'], [port, get('/surrogate')], [port, get('/no-length')], [port, get('/respond-304-body')],
        [port, get('/lines-te')], [port, get('/lines-length')], [port, get('/lines-length-write')]]) console.log(await raw(p, text));
    console.log(uWS.etag('a\ud800b'));
    const c = new WS(`ws://127.0.0.1:${port}/ws`); c.on('open', () => { c.close(); setTimeout(() => process.exit(0), 50); });
}));
```
Output on the addon of `f762d462` (Date taken out; the same on that of `a605ab3b`), in the order of the requests:
```
[ true, true ]
   later: uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response. See documentation for uWS.HttpResponse and consult the user manual.
"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n"
"HTTP/1.1 200 OK\r\n\r\n"
[ true, false ]
"HTTP/1.1 200 OK\r\nContent-Length: 9223372036854775808\r\n\r\nabc"
"HTTP/1.1 200 OK\r\nx-a: a\r\nx-injected: b\r\nContent-Length: 2\r\n\r\nok"
"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nGET get get"
"HTTP/1.1 200 OK\r\nContent-Length: 25\r\n\r\na=%41&b=1 | A | a=A\u00001&b=1"
"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"
"HTTP/1.1 204 No Content\r\n\r\n"
"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n"
"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n\"cafÃÂ©\""
""
"HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\nthe get handler"
"HTTP/1.1 200 OK\r\nx-s: aí b\r\nContent-Length: 5\r\n\r\naí b"
"HTTP/1.1 200 OK\r\n\r\n"
"HTTP/1.1 304 Not Modified\r\nETag: \"x\"\r\n\r\n"
"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\nhello"
"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello"
"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhe\r\n3\r\nllo\r\n0\r\n\r\n"
"5-canzTXvoXYXG5264aIcyDy/4IB4"
""
```

`c16-detach.js` (native repro 16; `node c16-detach.js <dist>` and `bun c16-detach.js <dist>`):

```js
/* c16-detach.js <dist>: are body chunks (onData) and a collected body (collectBody) still readable after the callback? */
const uWS = require(process.argv[2] + '/index.js'); const net = require('net');
const app = uWS.App();
app.post('/data', (res) => {
    const kept = [];
    res.onAborted(() => {});
    res.onData((chunk, last) => { kept.push([chunk, chunk.byteLength]); if (last) setTimeout(() => res.cork(() => res.end(kept.map(([c, n]) => `${n}->${c.byteLength}`).join(' '))), 5); });
}).post('/collect', (res) => {
    res.onAborted(() => {});
    res.collectBody(1 << 20, (body) => { const n = body.byteLength; setTimeout(() => res.cork(() => res.end(`${n}->${body.byteLength}`)), 5); });
});
const ask = (port, parts) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1'); let out = '';
    s.on('data', (d) => { out += d; }); s.on('close', () => resolve(out.split('\r\n\r\n')[1])); s.on('error', () => {});
    s.write(parts[0]); let i = 1; const next = () => { if (i < parts.length) { s.write(parts[i++]); setTimeout(next, 30); } }; setTimeout(next, 30);
});
app.listen('127.0.0.1', 0, async (token) => {
    const port = uWS.us_socket_local_port(token);
    const head = (path, n) => `POST ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${n}\r\n\r\n`;
    console.log('onData, one piece:     ', await ask(port, [head('/data', 10) + '0123456789']));
    console.log('onData, three pieces:  ', await ask(port, [head('/data', 9), 'abc', 'def', 'ghi']));
    console.log('collectBody, one piece:', await ask(port, [head('/collect', 10) + '0123456789']));
    console.log('collectBody, 3 pieces: ', await ask(port, [head('/collect', 9), 'abc', 'def', 'ghi']));
    uWS.us_listen_socket_close(token); setTimeout(() => process.exit(0), 50);
});
```
Output on the addon of `a605ab3b`, then on the adapter (Bun):
```
onData, one piece:      10->0
onData, three pieces:   0->0 3->0 3->0 3->0
collectBody, one piece: 10->0
collectBody, 3 pieces:  9->9
---
onData, one piece:      10->10
onData, three pieces:   9->9
collectBody, one piece: 10->10
collectBody, 3 pieces:  9->9
```
(The adapter gives a body of up to 1 MB with a length in one `onData()` call: "Left to Bun on purpose".)

Experiments of the third round. Each runs one app and sends raw requests over TCP, one connection for
each request, and prints what comes back, with the `Date` taken out. Run on both engines, the same
script loads the addon under Node (`dist/index.js`) and the adapter under Bun.

- *pipelining*: a plain `Bun.serve` whose `fetch` answers `/slow` from a timer (a pending promise) and
  `/quick` at once, sent in one packet: slow then quick; three slow; three quick. Bun closes the
  connection without an answer in the first two, and answers the third in order, kept open.
- *targets*: a plain `Bun.serve` that answers with `request.url` and `headers.get('host')`, sent 17
  forms: absolute targets with `Host: x` (`http://example.com/path?x=1`, no path, a query only,
  `HTTPS://`, userinfo and port, `<` in the host), Hosts that are no host (`http://example.com`,
  `a b,c@d?e#f`, `a/b`, `?`, `h#x`, empty), two Host lines, `//two/slashes`, percent forms. Bun gives
  `http://<Host><path>` for a valid Host, whatever the authority of an absolute target; the path alone
  for a Host that is no host; `x, y` for two Host lines, and the URL with the first.
- *framing*: a uWS app of 32 routes (`end()`, `write()`, an application's `Transfer-Encoding` or
  `Content-Length` before `end()`, `write()` or `endWithoutBody()`, `tryEnd()` whole and in parts,
  204, 304, 100 and 199 with and without a body, `respond()` and `writeHead()` with and without framing
  lines, `end(body, true)`), asked with GET and HEAD, eight of them also over HTTP/1.0 with and without
  `keep-alive`: 81 requests, on the addon and on the adapter as found and now. With it, a plain
  `Bun.serve` with 15 forms of `Response` (null, empty, string, bytes, a direct stream, each with an
  application's `content-length` right or wrong, `transfer-encoding: chunked` or `gzip, chunked`, a
  `statusText`), asked with GET and HEAD.
- *tryEnd and listen sockets*: `tryEnd('he', 5)` then `tryEnd('llo', 5)` to HEAD, GET, 204 and 304;
  `end('')` and `endWithoutBody(0)` to HEAD and GET; `isAncient()` in the handler and in a timer; a
  listen socket closed twice, and one whose app was closed, each followed by `us_socket_local_port()`.
- *limits*: a plain `Bun.serve`, binary searches for the most header lines (`x<i>: <i>` after `Host`)
  and the longest head (one long value) that get 200: 198 lines and 16,384 bytes; one more gets 431.
- *request forms*: an `any('/*')` app on both engines, asked with `CONNECT host:443`, `FOOBAR /`,
  `get /`, two Host lines, a raw 0xe9 in the target, and in a header value.
- *bodiless write*: HEAD, and GET answered 204 or 304, whose handler writes a header and
  `write('part')`, then `end('rest')` or `close()` 60 ms later; what the client has after 30 ms and at
  the end. The addon: the head without the empty line that ends it at 30 ms, that line with `end()`,
  nothing more with `close()`, then a FIN. The adapter now: nothing at 30 ms, the whole head with
  `end()`, no answer with `close()`.

The readFile comparison (third round, `a605ab3b`). One script, run once under Node 26 with the addon
and once under Bun with the adapter (as found, and now), against the same directory of files made
beforehand, so that both see the same inodes and times:
files of 0 B, 1 B, 13 B, 4 kB, 64 kB, 64 kB + 1 B and 1 MB + 7 B of known bytes; a directory and a
file in it; links to a file, to the directory, a relative one, a dangling one and a loop of two;
names beyond ASCII, with a space, with a newline, of 255 and of 256 bytes, with U+FFFD, and paths with
lone surrogates (made at run time); a file of mode 000; a file in a directory of mode 600; a FIFO.
Outside it: `/dev/null`, `/dev/zero`, `/`, `.`, `..`, the empty path, a relative directory and file,
`/etc/hostname`, `/sys/class/net/lo/speed` (a read that fails with `EINVAL`), a file of
`/sys/kernel/mm`, `/proc/version`, and three files of `/proc/self` (compared by mode and size, as
they belong to each process). Each file of known size with up to 13 values of `maxSize` (0, the
size − 1, the size, + 1, ± 0.5, `Infinity`, 1.5, 2^53, 2^64, `Number.MAX_VALUE`, −0, 1e−300), the
other paths with 0, 1024 and `Infinity`; 32 sets of wrong arguments (types, order of the checks, a NUL
byte, missing and extra arguments): 256 calls in all; `AsyncLocalStorage` with three stores; `length`
and `name`; then 20,000 calls drawn by a seeded generator from 31 of the paths and 13 sizes, 64 at a
time. 20,258 records.

Recorded for each call: whether it threw (class, message); whether the callback came during the call,
how often, with how many arguments and with which `this`; the error (class, `name`, `message`, `code`,
`errno`, `syscall`, `path`, the own properties in order, the first line of `stack`); the bytes (type,
prototype, length, FNV-1a hash, `resizable`); the stat (an `Array` of 18 numbers, the 13 that a read
does not move compared exactly, the three nanoseconds that do not belong to the access time within
1,000 ns; the access time is left out, as reading moves it). The lines of the two runs are compared
field by field. Results: "`uWS.readFile()`" in the difference table, and the evidence table.

`bl-raw-target.js` (R3: where the target as sent can be found, `bun bl-raw-target.js`):

```js
const net = require('net'); const http = require('http');
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => new Response(r.url) });
const node = http.createServer((req, res) => res.end(req.url));
const raw = (port, host, target) => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    let out = ''; s.on('data', (d) => { out += d; }); s.on('error', () => {}); setTimeout(() => { s.destroy(); resolve(JSON.stringify(out.split('\r\n\r\n')[1])); }, 120); });
node.listen(0, '127.0.0.1', async () => {
    for (const t of ['/public/../admin', '/%2e%2e/admin', '/public\\..\\admin', '/public/%2e%2e/admin'])
        console.log(t, await raw(server.port, 'x', t), await raw(server.port, '?', t), await raw(node.address().port, 'x', t));
    server.stop(true); node.close();
});
```
Output: `http://x/admin` for all four with `Host: x`; the target as sent with `Host: ?` and from `node:http`.
A raw client sent `GET /public/xx/admin` with 26 forms of Host and target: Bun gives `http://<host><path>`
for a valid host (IPv6 literals, ports, `..` included) and the path alone otherwise; with the fix,
`getUrl()` is `/public/xx/admin` in every form.

`bj-framing.js` (the framing rule, `bun bj-framing.js`):

```js
const net = require('net');
const direct = (parts, flush, mark) => new ReadableStream({ type: 'direct', async pull(c) {
    for (const p of parts) { c.write(p); if (flush) c.flush(); await Bun.sleep(5); } c.end(); } }, mark ? { highWaterMark: mark } : undefined);
const complete = () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hello')); c.close(); } });
const forms = [() => new Response('hello'), () => new Response(complete()), () => new Response(complete(), { headers: { 'content-length': '5' } }),
    () => new Response(direct(['he', 'llo'], false, 1024)), () => new Response(direct(['he', 'llo'], true, 1024)),
    () => new Response(direct(['he', 'llo'], false, 2)), () => new Response(direct(['he', 'llo'], true, 1024), { headers: { 'content-length': '5' } }),
    () => new Response('hello', { headers: { 'transfer-encoding': 'chunked' } }), () => new Response('', { headers: { 'transfer-encoding': 'chunked' } })];
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => forms[Number(new URL(req.url).pathname.slice(1))]() });
const raw = (i) => new Promise((resolve) => { const s = net.connect(server.port, '127.0.0.1', () => s.write(`GET /${i} HTTP/1.1\r\nHost: x\r\n\r\n`));
    let out = ''; s.on('data', (d) => { out += d; }); setTimeout(() => { s.destroy(); resolve(out); }, 150); });
(async () => { for (let i = 0; i < forms.length; i++) console.log(i, JSON.stringify(await raw(i))); server.stop(true); })();
```

`bp-bun-head.js` (what Bun does with the head a `Response` gives it, `bun bp-bun-head.js`):

```js
const net = require('net');
const R = {
    '/plain': () => new Response('x'),
    '/204-length': () => new Response(null, { status: 204, headers: { 'content-length': '0' } }),
    '/304-length': () => new Response(null, { status: 304, headers: { 'content-length': '7' } }),
    '/length-and-chunked': () => new Response(null, { headers: { 'content-length': '5', 'transfer-encoding': 'chunked' } }),
    '/wrong-length': () => new Response('abc', { headers: { 'content-length': '5' } }),
    '/date': () => new Response('x', { headers: { date: 'Thu, 01 Jan 2026 00:00:00 GMT' } }),
    '/date-empty': () => new Response('x', { headers: { date: '' } }),
    '/spaces': () => new Response('x', { headers: { 'x-sp': '  a b  ', 'x-nbsp': 'a\xa0' } }),
};
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => R[new URL(req.url).pathname]() });
const raw = (text) => new Promise((resolve) => { const s = net.connect(server.port, '127.0.0.1', () => s.write(Buffer.from(text, 'latin1')));
    let out = ''; s.on('data', (d) => { out += d.toString('latin1'); }); s.on('close', () => { out += '<closed>'; }); s.on('error', () => {});
    setTimeout(() => { s.destroy(); resolve(JSON.stringify(out.replace(/Date: (?!Thu, 01 Jan 2026)\w{3},[^\r]*/, 'Date: <now>'))); }, 200); });
(async () => {
    console.log(await raw('GET /plain HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    console.log(await raw('GET /plain HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n'));
    for (const p of ['/204-length', '/304-length', '/length-and-chunked', '/wrong-length', '/date', '/date-empty', '/spaces']) console.log(await raw(`GET ${p} HTTP/1.1\r\nHost: x\r\n\r\n`));
    for (const p of ['/length-and-chunked', '/plain']) console.log(await raw(`HEAD ${p} HTTP/1.1\r\nHost: x\r\n\r\n`));
    server.stop(true);
})();
```
Output:
```
a GET with `Connection: close`: "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nDate: <now>\r\nContent-Length: 1\r\n\r\nx<closed>"
HTTP/1.0 with `Connection: keep-alive`: "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nDate: <now>\r\nContent-Length: 1\r\n\r\nx<closed>"
204 with `content-length: 0`: "HTTP/1.1 204 No Content\r\nDate: <now>\r\n\r\n"
304 with `content-length: 7`: "HTTP/1.1 304 Not Modified\r\ncontent-length: 7\r\nDate: <now>\r\n\r\n"
null body with a length and `transfer-encoding: chunked`: "HTTP/1.1 200 OK\r\nDate: <now>\r\nContent-Length: 0\r\n\r\n"
a length that is wrong: "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nDate: <now>\r\nContent-Length: 3\r\n\r\nabc"
a `date` of the app: "HTTP/1.1 200 OK\r\nDate: Thu, 01 Jan 2026 00:00:00 GMT\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 1\r\n\r\nx"
an empty `date`: "HTTP/1.1 200 OK\r\nDate: \r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 1\r\n\r\nx"
spaces and a NBSP: "HTTP/1.1 200 OK\r\nx-sp: a b\r\nx-nbsp: a \r\ncontent-type: text/plain;charset=utf-8\r\nDate: <now>\r\nContent-Length: 1\r\n\r\nx"
HEAD: a length and `transfer-encoding: chunked`: "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n"
HEAD: a body: "HTTP/1.1 200 OK\r\ncontent-length: 1\r\n\r\n"
```

Experiments of the fourth round, on the tree `e64b7205`; each takes the folder of the package
(`node head-now.js dist`, `bun head-now.js dist`).

`head-now.js`: the framing of answers to HEAD and GET without a body, an empty `write()`, and what each
engine does with tokens, a DEL, an empty line and a byte over 0x7f before the handler:

```js
// head-now.js <dist>: framing of answers to HEAD and of a few other cases, as sent
setTimeout(() => process.exit(2), 8000).unref();
const net = require('net');
const uWS = require(process.argv[2] + '/index.js');
const ask = (port, text) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  let out = '';
  s.on('data', (d) => (out += d));
  s.on('error', (e) => (out += `<${e.code}>`));
  s.on('end', () => (out += '<FIN>'));
  setTimeout(() => { s.destroy(); resolve(JSON.stringify(out.replace(/Date: [^\r]*\r\n/i, '').replace(/uWebSockets[^<]*/, ''))); }, 250);
});
uWS.App()
  .any('/end', (res) => res.end())
  .any('/ewb', (res) => res.endWithoutBody())
  .any('/ewb5', (res) => res.endWithoutBody(5))
  .any('/parts', (res) => { res.write('a'); res.end('b'); })
  .any('/respond', (res) => res.respond('200 OK', 'X-A: 1\r\n'))
  .any('/body', (res) => res.end('hello'))
  .any('/empty-write', (res) => { res.write(''); res.end('x'); })
  .any('/*', (res, req) => res.end(`any ${req.getCaseSensitiveMethod()}`))
  .listen('127.0.0.1', 0, async (ls) => {
    const port = uWS.us_socket_local_port(ls);
    for (const p of ['/end', '/ewb', '/ewb5', '/parts', '/respond', '/body']) console.log(`HEAD ${p}`.padEnd(16), await ask(port, `HEAD ${p} HTTP/1.1\r\nHost: x\r\n\r\n`));
    for (const p of ['/ewb', '/ewb5', '/empty-write']) console.log(`GET ${p}`.padEnd(16), await ask(port, `GET ${p} HTTP/1.1\r\nHost: x\r\n\r\n`));
    for (const m of ['BAR!', 'X1', 'PROPFIND', 'QUERY']) console.log(`${m} /`.padEnd(16), await ask(port, `${m} / HTTP/1.1\r\nHost: x\r\n\r\n`));
    console.log('DEL in value'.padEnd(16), await ask(port, 'GET / HTTP/1.1\r\nHost: x\r\nX-A: a\x7fb\r\n\r\n'));
    console.log('empty line'.padEnd(16), await ask(port, '\r\nGET / HTTP/1.1\r\nHost: x\r\n\r\n'));
    console.log('byte 0xff'.padEnd(16), await ask(port, 'GET /\xff HTTP/1.1\r\nHost: x\r\n\r\n'));
    process.exit(0);
  });
```

```
== node (addon)
HEAD /end        "HTTP/1.1 200 OK\r\n\r\n"
HEAD /ewb        "HTTP/1.1 200 OK\r\n\r\n"
HEAD /ewb5       "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"
HEAD /parts      "HTTP/1.1 200 OK\r\n\r\n"
HEAD /respond    "HTTP/1.1 200 OK\r\nX-A: 1\r\n\r\n"
HEAD /body       "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"
GET /ewb         "HTTP/1.1 200 OK\r\n\r\n"
GET /ewb5        "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"
GET /empty-write "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx"
BAR! /           "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nany BAR!"
X1 /             "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nany X1"
PROPFIND /       "HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\nany PROPFIND"
QUERY /          "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nany QUERY"
DEL in value     "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n<FIN>"
empty line       "HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nany GET"
byte 0xff        "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n<FIN>"
== bun (adapter)
HEAD /end        "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"
HEAD /ewb        "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n"
HEAD /ewb5       "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n"
HEAD /parts      "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n"
HEAD /respond    "HTTP/1.1 200 OK\r\nX-A: 1\r\ntransfer-encoding: chunked\r\n\r\n"
HEAD /body       "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n"
GET /ewb         "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
GET /ewb5        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
GET /empty-write "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 1\r\n\r\nx"
BAR! /           "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n<FIN>"
X1 /             "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n<FIN>"
PROPFIND /       "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 12\r\n\r\nany PROPFIND"
QUERY /          "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 9\r\n\r\nany QUERY"
DEL in value     "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 7\r\n\r\nany GET"
empty line       "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n<FIN>"
byte 0xff        "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nContent-Length: 7\r\n\r\nany GET"
```

`tokens.js`: method tokens, with a route of one method and `any('/*')`:

```js
/* tokens.js <dist>: what each method token gets from the engine that runs this */
setTimeout(() => process.exit(2), 20000).unref();
const uWS = require(require('path').resolve(process.argv[2], 'index.js'));
const net = require('net');
const raw = (port, text) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let out = '';
    s.on('data', (d) => { out += d.toString('latin1'); });
    s.on('error', (e) => { out += ` [${e.code}]`; });
    const t = setTimeout(() => { s.destroy(); resolve(`${out.split('\r\n')[0] || '(nothing)'} ${out.slice(out.indexOf('\r\n\r\n') + 4)} open`); }, 1500);
    s.on('close', () => { clearTimeout(t); resolve(`${out.split('\r\n')[0] || '(nothing)'} ${out.includes('\r\n\r\n') ? out.slice(out.indexOf('\r\n\r\n') + 4) : ''} closed`); });
});
uWS.App().get('/x', (res) => res.end('get')).any('/*', (res, req) => res.end(`any ${req.getCaseSensitiveMethod()}`)).listen('127.0.0.1', 0, async (token) => {
    const port = uWS.us_socket_local_port(token);
    for (const m of ['FOOBAR', 'get', 'Post', 'FOO-BAR', 'M-SEARCH', 'BAR!', 'X1', 'GET_PARAMETER', 'PROPFIND', 'QUERY']) {
        console.log(m.padEnd(14), await raw(port, `${m} /y HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`));
    }
    process.exit(0);
});
```

```
== bun (adapter)
FOOBAR         (nothing)  closed
get            (nothing)  closed
Post           (nothing)  closed
FOO-BAR        (nothing)  closed
M-SEARCH       HTTP/1.1 200 OK any M-SEARCH open
BAR!           HTTP/1.1 400 Bad Request  closed
X1             HTTP/1.1 400 Bad Request  closed
GET_PARAMETER  HTTP/1.1 400 Bad Request  closed
PROPFIND       HTTP/1.1 200 OK any PROPFIND open
QUERY          HTTP/1.1 200 OK any QUERY open
== node (addon)
FOOBAR         HTTP/1.1 200 OK any FOOBAR open
get            HTTP/1.1 200 OK any get open
Post           HTTP/1.1 200 OK any Post open
FOO-BAR        HTTP/1.1 200 OK any FOO-BAR open
M-SEARCH       HTTP/1.1 200 OK any M-SEARCH open
BAR!           HTTP/1.1 200 OK any BAR! open
X1             HTTP/1.1 200 OK any X1 open
GET_PARAMETER  HTTP/1.1 200 OK any GET_PARAMETER open
PROPFIND       HTTP/1.1 200 OK any PROPFIND open
QUERY          HTTP/1.1 200 OK any QUERY open
```

Fifth round. `parts-probe.js` (item 6: a body of 200 kB in ten pieces 100 ms apart, then a client that leaves after half
of it; `bun parts-probe.js <bun|raw|express> <dist>`):

```js
/* bun parts-probe.js <bun|raw|express> <dist of the package>: when the parts of a 200 kB body sent in 10 pieces 100 ms apart
 * reach the app, and what it hears of a client that leaves after half of it */
setTimeout(() => process.exit(2), 9000).unref();
const net = require('net');
const MODE = process.argv[2];
const PKG = process.argv[3];
const SIZE = 200000;
const PIECES = 10;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let log = [];
let start = 0;
const at = () => Math.round(performance.now() - start);
const seen = (what) => log.push(`${at()}:${what}`);

async function serve() {
    if (MODE === 'bun') {
        const server = Bun.serve({
            port: 0,
            async fetch(request) {
                start = performance.now();
                try {
                    for await (const chunk of request.body) seen(chunk.byteLength);
                    seen('end');
                } catch (e) {
                    seen(`error ${e.message}`);
                }
                return new Response('ok');
            },
        });
        return server.port;
    }
    if (MODE === 'raw') {
        const uWS = require(PKG);
        const app = uWS.App().post('/*', (res) => {
            start = performance.now();
            res.onAborted(() => seen('aborted'));
            res.onData((chunk, isLast) => {
                seen(chunk.byteLength + (isLast ? ' last' : ''));
                if (isLast) res.end('ok');
            });
        });
        return new Promise((resolve) => app.listen('127.0.0.1', 0, (socket) => resolve(uWS.us_socket_local_port(socket))));
    }
    const express = require(PKG + '/index.js');
    const app = express();
    app.post('/', (req, res) => {
        start = performance.now();
        req.on('data', (chunk) => seen(chunk.length));
        req.on('end', () => {
            seen('end');
            res.end('ok');
        });
        req.on('aborted', () => seen('aborted'));
        req.on('error', (e) => seen(`error ${e.code || e.message}`));
        req.on('close', () => seen('close'));
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    return server.address().port;
}

async function client(port, pieces) {
    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.on('error', () => {});
    let answer = '';
    socket.on('data', (data) => { answer += data; });
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${SIZE}\r\n\r\n`);
    for (let i = 0; i < pieces; i++) {
        await wait(100);
        socket.write(Buffer.alloc(SIZE / PIECES, 97));
    }
    await wait(300);
    socket.destroy();
    return answer.split('\r\n')[0];
}

(async () => {
    const port = await serve();
    const whole = await client(port, PIECES);
    console.log(`${MODE} whole: [${log.join(' ')}] answer: ${whole}`);
    log = [];
    await client(port, PIECES / 2);
    await wait(300);
    console.log(`${MODE} half then gone: [${log.join(' ')}]`);
    process.exit(0);
})();
```

Output:

```
bun whole: [100:20000 200:20000 300:20000 401:20000 501:20000 601:20000 702:20000 802:20000 902:20000 1002:20000 1002:end] answer: HTTP/1.1 200 OK
bun half then gone: [100:20000 201:20000 301:20000 401:20000 502:20000 802:error The connection was closed.]
raw whole: [1003:200000 last] answer: HTTP/1.1 200 OK
raw half then gone: [802:aborted]
express whole: [1002:200000 1003:end 1005:close] answer: HTTP/1.1 200 OK
express half then gone: [802:aborted 802:error ECONNRESET 802:close]
```

`pause-probe.js` (a POST of 32 MB whose body is paused, answered with 32 MB by `tryEnd()`, then `GET /` behind it; `bun
pause-probe.js <dist> <paused|unpaused>`):

```js
/* bun pause-probe.js <package dir> <way> [body MB] [response MB] [readsAfter ms]: a POST whose body is paused (or not)
 * while a response of the given size goes out whole with tryEnd(); then GET / on the same connection. Prints what the
 * client got and what the handler saw of the body */
setTimeout(() => { console.log('timeout', JSON.stringify(state)); process.exit(2); }, 12000).unref();
const net = require('net');
const [PKG, WAY, BODY_MB = '32', RESPONSE_MB = '32', READS_AFTER = '300'] = process.argv.slice(2);
const MB = 1024 * 1024;
const uWS = require(PKG);
const body = Buffer.alloc(+BODY_MB * MB, 98);
const answer = Buffer.alloc(+RESPONSE_MB * MB, 97);
const state = { taken: 0, last: false, aborted: false };
const app = uWS.App().post('/*', (res) => {
    res.onAborted(() => { state.aborted = true; });
    res.onData((chunk, isLast) => {
        state.taken += chunk.byteLength;
        if (isLast) state.last = true;
    });
    if (WAY !== 'unpaused') res.pause();
    if (WAY === 'later') setTimeout(() => res.cork(() => res.tryEnd(answer, answer.length)), 1);
    else res.tryEnd(answer, answer.length);
}).get('/*', (res) => res.end('next'));
app.listen('127.0.0.1', 0, (token) => {
    const port = uWS.us_socket_local_port(token);
    const socket = net.connect(port, '127.0.0.1');
    let got = 0;
    let text = '';
    socket.on('error', (e) => { state.error = e.code; });
    socket.on('close', () => {
        console.log(WAY, `got ${got} of ${answer.length + 100}`, JSON.stringify(state), text.slice(-40).replace(/\r\n/g, '|'));
        process.exit(0);
    });
    socket.pause();
    setTimeout(() => socket.resume(), +READS_AFTER);
    socket.on('data', (data) => {
        got += data.length;
        text = (text + data.toString('latin1', Math.max(0, data.length - 200))).slice(-400);
        if (text.endsWith('next')) socket.end();
    });
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n`);
    socket.write(body);
    socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
});
```

Unpaused, the body is read while the answer is sent, as it would be if the end of a response ended a pause by reading
on: Bun then reads the `GET` behind the body and closes the connection, and the answer is cut. `bun-cut-probe.js` shows
the same on `Bun.serve` alone.

Output:

```
paused got 33554673 of 33554532 {"taken":0,"last":false,"aborted":false}  13:35:24 GMT|Content-Length: 4||next
unpaused got 2614080 of 33554532 {"taken":33554432,"last":true,"aborted":false} aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

`bun-cut-probe.js` (`Bun.serve` alone: the body read to its end while a 32 MB answer is pending, or not, with a `GET`
behind it; `bun bun-cut-probe.js <read|ignore> <buffer|direct>`):

```js
/* bun bun-cut-probe.js <read|ignore|read-later> <direct|buffer>: Bun.serve alone. A POST of 32 MB answered with 32 MB at
 * once; the handler reads the body (to its end), or not; the client reads after 300 ms, then asks GET / */
setTimeout(() => { console.log('timeout', JSON.stringify(state)); process.exit(2); }, 12000).unref();
const net = require('net');
const [READ, BODY] = process.argv.slice(2);
const MB = 1024 * 1024;
const body = Buffer.alloc(32 * MB, 98);
const answer = Buffer.alloc(32 * MB, 97);
const state = { taken: 0, end: false, error: null };
async function read(request) {
    try {
        for await (const chunk of request.body) state.taken += chunk.byteLength;
        state.end = true;
    } catch (e) {
        state.error = e.message;
    }
}
const server = Bun.serve({
    port: 0,
    fetch(request) {
        if (request.method === 'GET') return new Response('next');
        if (READ === 'read') read(request);
        if (READ === 'read-later') setTimeout(() => read(request), 100);
        if (BODY === 'buffer') return new Response(answer);
        return new Response(new ReadableStream({
            type: 'direct',
            pull(controller) {
                controller.write(answer);
                controller.flush();
                controller.end();
            },
        }));
    },
});
const socket = net.connect(server.port, '127.0.0.1');
let got = 0;
let text = '';
socket.on('error', (e) => { state.clientError = e.code; });
socket.on('close', () => {
    console.log(READ, BODY, `got ${got}`, JSON.stringify(state), text.slice(-30).replace(/\r\n/g, '|'));
    process.exit(0);
});
socket.pause();
setTimeout(() => socket.resume(), 300);
socket.on('data', (data) => {
    got += data.length;
    text = (text + data.toString('latin1', Math.max(0, data.length - 200))).slice(-400);
    if (text.endsWith('next')) socket.end();
});
socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n`);
socket.write(body);
socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
```

Output:

```
read buffer got 2614080 {"taken":33554432,"end":true,"error":null} aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
ignore buffer got 33554673 {"taken":0,"end":false,"error":null} GMT|Content-Length: 4||next
read direct got 33554651 {"taken":0,"end":false,"error":"The connection was closed."} GMT|Content-Length: 4||next
```

`late-body-probe.js` (item 4b: an 8 MB upload answered one tick after its head; with `half` the client leaves after half
of it; `nodehttp` is Express 5 on node:http, from `tests/express/node_modules`):

```js
/* bun|node late-body-probe.js <mode> <dir> [half]: an 8 MB upload, sent 256 kB every 20 ms, answered one tick after its
 * head; what the server hears of the body after that, and what the client sees. With half, the client leaves after
 * half of it. Modes: bun (Bun.serve reading request.body), bunab (Bun.serve with request.arrayBuffer()), raw (the uWS
 * API of the package in <dir>), express (its Express layer), nodehttp (Express itself on node:http, <dir> is express) */
setTimeout(() => { console.log(MODE, 'timed out:', JSON.stringify(log)); process.exit(2); }, 12000).unref();
const net = require('net');
const MODE = process.argv[2];
const PKG = process.argv[3];
const HALF = process.argv[4] === 'half';
const SIZE = 8 * 1024 * 1024;
const PIECE = 256 * 1024;
const log = [];
let start = 0;
let received = 0;
const at = () => Math.round(performance.now() - start);
const seen = (what) => log.push(`${at()}:${what}`);
const done = () => { seen(`server has ${received}`); };

function serve(listening) {
    if (MODE === 'bunab') {
        const server = Bun.serve({
            port: 0,
            fetch(request) {
                start = performance.now();
                request.arrayBuffer().then((body) => { received = body.byteLength; seen('end'); }, (e) => seen(`error ${e.message}`));
                return new Promise((resolve) => setTimeout(() => resolve(new Response('ok')), 0));
            },
        });
        listening(server.port);
    } else if (MODE === 'bun') {
        const server = Bun.serve({
            port: 0,
            fetch(request) {
                start = performance.now();
                (async () => {
                    try {
                        for await (const chunk of request.body) received += chunk.byteLength;
                        seen('end');
                    } catch (e) {
                        seen(`error ${e.message}`);
                    }
                })();
                return new Promise((resolve) => setTimeout(() => resolve(new Response('ok')), 0));
            },
        });
        listening(server.port);
    } else if (MODE === 'raw') {
        const uWS = require(PKG);
        uWS.App().post('/*', (res) => {
            start = performance.now();
            res.onAborted(() => seen('aborted'));
            res.onData((chunk, isLast) => { received += chunk.byteLength; if (isLast) seen('last'); });
            setTimeout(() => res.end('ok'), 0);
        }).listen(0, (token) => listening(uWS.us_socket_local_port(token)));
    } else {
        const express = require(MODE === 'nodehttp' ? PKG : PKG + '/index.js');
        const app = express();
        app.post('/', (req, res) => {
            start = performance.now();
            req.on('data', (chunk) => (received += chunk.length));
            for (const event of ['end', 'aborted', 'error', 'close']) req.on(event, (e) => seen(`req ${event}${e?.code ? ' ' + e.code : ''}`));
            setTimeout(() => res.end('ok'), 0);
        });
        const server = app.listen(0, () => listening(server.address().port));
    }
}

serve((port) => {
    const socket = net.connect(port, '127.0.0.1');
    let sent = 0;
    let answer = '';
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${SIZE}\r\n\r\n`);
    const timer = setInterval(() => {
        if (HALF && sent >= SIZE / 2) { clearInterval(timer); seen('client leaves after half'); socket.destroy(); return; }
        if (sent >= SIZE) { clearInterval(timer); seen('client sent all'); return; }
        socket.write(Buffer.alloc(PIECE, 97), (err) => err && seen(`client write ${err.code}`));
        sent += PIECE;
    }, 20);
    socket.on('data', (chunk) => { if (answer === '') seen('client has the answer'); answer += chunk; });
    socket.on('end', () => seen('client: server ended'));
    socket.on('error', (e) => seen(`client error ${e.code}`));
    socket.on('close', () => {
        clearInterval(timer);
        seen(`client closed, sent ${sent}`);
        setTimeout(() => { done(); console.log(MODE, JSON.stringify(log)); process.exit(0); }, 500);
    });
    setTimeout(() => { seen(`client still open, sent ${sent}`); socket.destroy(); }, 9000);
});
```

Output:

```
bun bun ["2:error The connection was closed.","2:client has the answer","658:client sent all","8997:client still open, sent 8388608","8999:client: server ended","9000:client closed, sent 8388608","9500:server has 0"]
bun bunab ["1:error The connection was closed.","2:client has the answer","657:client sent all","8996:client still open, sent 8388608","9000:client: server ended","9000:client closed, sent 8388608","9501:server has 0"]
bun raw ["3:client has the answer","655:client sent all","8995:client still open, sent 8388608","8996:client: server ended","8996:client closed, sent 8388608","9497:server has 0"]
bun express ["3:client has the answer","654:client sent all","8993:client still open, sent 8388608","8995:client: server ended","8996:client closed, sent 8388608","9496:server has 0"]
bun nodehttp ["3:client has the answer","635:req end","636:req close","654:client sent all","6638:client: server ended","6642:client closed, sent 8388608","7144:server has 8388608"]
node raw ["2:client has the answer","642:last","663:client sent all","8998:client still open, sent 8388608","8999:client closed, sent 8388608","9500:server has 8388608"]
node express ["3:client has the answer","640:req end","640:req close","660:client sent all","8997:client still open, sent 8388608","8998:client closed, sent 8388608","9498:server has 8388608"]
node nodehttp ["4:client has the answer","652:req end","652:req close","672:client sent all","6653:client: server ended","6653:client closed, sent 8388608","7153:server has 8388608"]
half, bun raw ["3:client has the answer","333:client leaves after half","334:client: server ended","335:client closed, sent 4194304","835:server has 0"]
half, node raw ["2:client has the answer","339:client leaves after half","340:client closed, sent 4194304","841:server has 4194304"]
half, bun express ["3:client has the answer","333:client leaves after half","334:client: server ended","334:client closed, sent 4194304","835:server has 0"]
half, node express ["2:client has the answer","337:client leaves after half","338:client closed, sent 4194304","839:server has 4194304"]
```

`hold-probe.js` (item 4b: what holding the last byte of the answer until the body is whole would do):

```js
/* bun hold-probe.js <steady|stops>: Bun.serve answering an 8 MB upload at once, but holding the last byte of the
 * answer until the body is read whole (what would keep the body readable). steady: the client sends all of it, 256 kB
 * every 20 ms; stops: the client sends 1 MB and then waits for the end of the answer before it sends more, as a
 * client does that stops an upload that was answered */
setTimeout(() => { console.log(MODE, 'timed out', JSON.stringify(log)); process.exit(2); }, 8000).unref();
const net = require('net');
const MODE = process.argv[2];
const SIZE = 8 * 1024 * 1024;
const PIECE = 256 * 1024;
const log = [];
let start = 0;
let received = 0;
const at = () => Math.round(performance.now() - start);
const seen = (what) => log.push(`${at()}:${what}`);

const server = Bun.serve({
    port: 0,
    fetch(request) {
        start = performance.now();
        let whole;
        const read = new Promise((resolve) => (whole = resolve));
        (async () => {
            try {
                for await (const chunk of request.body) received += chunk.byteLength;
                seen(`server has the body, ${received}`);
            } catch (e) {
                seen(`server: ${e.message}`);
            }
            whole();
        })();
        return new Response(new ReadableStream({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode('o'));
                await read;
                controller.enqueue(new TextEncoder().encode('k'));
                controller.close();
            },
        }));
    },
});

const socket = net.connect(server.port, '127.0.0.1');
let sent = 0;
let answer = '';
const send = () => {
    if (sent >= SIZE) return;
    socket.write(Buffer.alloc(PIECE, 97));
    sent += PIECE;
    if (MODE === 'stops' && sent >= 1024 * 1024) { seen('client waits for the end of the answer'); return; }
    setTimeout(send, 20);
};
socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${SIZE}\r\n\r\n`);
send();
socket.on('data', (chunk) => {
    if (answer === '') seen('client has the head');
    answer += chunk;
    if (answer.endsWith('0\r\n\r\n')) {
        seen(`client has the whole answer, sent ${sent}`);
        socket.destroy();
        setTimeout(() => { console.log(MODE, JSON.stringify(log)); process.exit(0); }, 100);
    }
});
setTimeout(() => { seen(`no end of the answer, sent ${sent}`); console.log(MODE, JSON.stringify(log)); process.exit(0); }, 4000);
```

Output:

```
steady ["1:client has the head","624:server has the body, 8388608","624:client has the whole answer, sent 8388608"]
stops ["2:client has the head","53:client waits for the end of the answer","3993:no end of the answer, sent 1048576"]
```

`idle-probe.js` (item 3: which connections `closeIdleConnections()` of `Bun.serve` closes):

```js
/* bun idle-probe.js: which connections server.closeIdleConnections() of Bun.serve closes: one answered and idle, one that
 * has not asked yet, one with half a request head, one whose answer is pending */
setTimeout(() => process.exit(2), 5000).unref();
const net = require('net');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = Bun.serve({
    port: 0,
    idleTimeout: 10,
    fetch: (request) => (new URL(request.url).pathname === '/late' ? wait(300).then(() => new Response('late')) : new Response('answer')),
});
const open = () => new Promise((resolve) => {
    const socket = net.connect(server.port, '127.0.0.1', () => resolve(socket));
    socket.closed = false;
    socket.got = '';
    socket.on('data', (data) => { socket.got += data; });
    socket.on('close', () => { socket.closed = true; });
    socket.on('error', () => {});
});
(async () => {
    const [idle, fresh, partial, busy] = await Promise.all([open(), open(), open(), open()]);
    idle.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    partial.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await wait(50);
    partial.write('GET / HTTP/1.1\r\nHo');
    busy.write('GET /late HTTP/1.1\r\nHost: x\r\n\r\n');
    await wait(50);
    console.log('pending requests', server.pendingRequests);
    server.closeIdleConnections();
    await wait(100);
    console.log('closed at once: idle', idle.closed, 'fresh', fresh.closed, 'partial', partial.closed, 'busy', busy.closed);
    await wait(400);
    console.log('later: busy answered', busy.got.includes('late'), 'busy closed', busy.closed, 'pending', server.pendingRequests);
    server.stop(true);
    process.exit(0);
})();
```

Output:

```
pending requests 1
closed at once: idle true fresh false partial false busy false
later: busy answered true busy closed false pending 0
```

`ref-probe.js` (item 3: `ref()` of a Bun server that was stopped):

```js
/* bun ref-probe.js <way>: whether the process ends by itself after Bun.serve, stop() and ref()/unref(): exit code 0,
 * or 2 from the timer, which holds nothing, when the server holds the process */
setTimeout(() => process.exit(2), 2000).unref();
const server = Bun.serve({ port: 0, fetch: () => new Response('x') });
const way = process.argv[2];
if (way === 'stop-ref') { server.stop(); server.ref(); }
if (way === 'stop') server.stop();
if (way === 'unref') server.unref();
if (way === 'unref-stop-ref') { server.unref(); server.stop(); server.ref(); }
console.log(way, 'set');
```

Output:

```
none set exit 2
stop set exit 0
stop-ref set exit 0
unref set exit 0
unref-stop-ref set exit 0
```

`unref-probe.js` (item 3: whether a connection keeps a process going whose listen socket is unreferenced; `node|bun
unref-probe.js <dist>`):

```js
/* bun|node unref-probe.js <dist>: after us_listen_socket_unref(), does a connection that stays open keep the process
 * going? Exit code 0 when the process ends by itself, 2 from the timer, which holds nothing, when it is held */
setTimeout(() => { console.log('held until the timer'); process.exit(2); }, 2000).unref();
const uWS = require(process.argv[2] + '/index.js');
const net = require('net');
uWS.App().get('/*', (res) => res.end('x')).listen('127.0.0.1', 0, (token) => {
    uWS.us_listen_socket_unref(token);
    const socket = net.connect(uWS.us_socket_local_port(token), '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
    socket.once('data', () => {
        /* the client holds nothing: only the server's side of the connection could */
        socket.unref();
        console.log('answered, the connection stays open');
    });
});
```

Output:

```
node: answered, the connection stays open held until the timer exit 2
bun: answered, the connection stays open exit 0
```

`bunfile-probe.js` (item 1: what `Bun.serve` does with a `Bun.file()` as the body: the type it takes from the name, a
`Range` and an `If-Modified-Since` of the request, the slice of a descriptor, 206, HEAD, and a client that leaves; `bun
bunfile-probe.js`):

```js
/* bunfile-probe.js: what Bun.serve does with a Bun.file() body: Range, extra headers, the signal, the slice of an fd */
setTimeout(() => process.exit(2), 30000).unref();
const fs = require('fs');
const net = require('net');
const path = require('path');
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'bunfile-'));
const big = path.join(dir, 'big.txt');
fs.writeFileSync(big, Buffer.alloc(32 * 1024 * 1024, 'x'));
fs.writeFileSync(path.join(dir, 'small.html'), 'Hello, World!');
const t0 = Date.now();
const log = (...a) => console.log(String(Date.now() - t0).padStart(5), ...a);
const fd = fs.openSync(path.join(dir, 'small.html'), 'r');
const server = Bun.serve({
    port: 0,
    fetch(req) {
        const url = new URL(req.url);
        const name = url.pathname;
        req.signal.addEventListener('abort', () => log(`signal abort ${name} reason=${req.signal.reason}`));
        if (name === '/small') return new Response(Bun.file(path.join(dir, 'small.html')).slice(0, 13));
        if (name === '/small-typed') return new Response(Bun.file(path.join(dir, 'small.html')).slice(0, 13), { headers: { 'content-type': 'x/y' } });
        if (name === '/small-untyped') return new Response(Bun.file(path.join(dir, 'small.html')).slice(0, 13, ''));
        if (name === '/fd') return new Response(Bun.file(fd).slice(2, 7));
        if (name === '/fd-size') return new Response(`${Bun.file(fd).size} ${Bun.file(fd).slice(2, 7).size}`);
        if (name === '/big') return new Response(Bun.file(big).slice(0, 32 * 1024 * 1024));
        if (name === '/big-206') return new Response(Bun.file(big).slice(10, 20), { status: 206 });
        return new Response('none', { status: 404 });
    },
});
const raw = (text, { read = true, destroyAfter = 0 } = {}) => new Promise((resolve) => {
    const s = net.connect(server.port, '127.0.0.1', () => s.write(text));
    let head = '';
    let bytes = 0;
    s.on('data', (d) => { bytes += d.length; if (head.indexOf('\r\n\r\n') < 0) head += d.toString('latin1').slice(0, 2000); });
    if (!read) s.pause();
    s.on('error', () => {});
    s.on('close', () => resolve(`${JSON.stringify(head.slice(0, head.indexOf('\r\n\r\n') + 4 || 400))} bytes=${bytes}`));
    if (destroyAfter) setTimeout(() => s.destroy(), destroyAfter);
    else setTimeout(() => s.end(), 1500);
});
(async () => {
    log('small', await raw('GET /small HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('small typed', await raw('GET /small-typed HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('small untyped', await raw('GET /small-untyped HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('small with Range', await raw('GET /small HTTP/1.1\r\nHost: x\r\nRange: bytes=0-3\r\n\r\n'));
    log('small with If-Modified-Since', await raw(`GET /small HTTP/1.1\r\nHost: x\r\nIf-Modified-Since: ${new Date(Date.now() + 86400000).toUTCString()}\r\n\r\n`));
    log('fd slice', await raw('GET /fd HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('fd size', await raw('GET /fd-size HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('big 206', await raw('GET /big-206 HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('HEAD big', await raw('HEAD /big HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('big read', await raw('GET /big HTTP/1.1\r\nHost: x\r\n\r\n'));
    log('big not read, destroyed after 2 s', await raw('GET /big HTTP/1.1\r\nHost: x\r\n\r\n', { read: false, destroyAfter: 2000 }));
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(dir, { recursive: true });
    process.exit(0);
})();
```

Output:

```
 1511 small "HTTP/1.1 200 OK\r\ncontent-type: text/html;charset=utf-8\r\ncontent-length: 13\r\nDate: Tue, 15 Dec 2026 13:36:49 GMT\r\n\r\n" bytes=128
 3013 small typed "HTTP/1.1 200 OK\r\nContent-Type: x/y\r\ncontent-disposition: filename=\"small.html\"\r\ncontent-length: 13\r\nDate: Tue, 15 Dec 2026 13:36:50 GMT\r\n\r\n" bytes=152
 4514 small untyped "HTTP/1.1 200 OK\r\ncontent-type: text/html;charset=utf-8\r\ncontent-length: 13\r\nDate: Tue, 15 Dec 2026 13:36:52 GMT\r\n\r\n" bytes=128
 6017 small with Range "HTTP/1.1 206 Partial Content\r\ncontent-type: text/html;charset=utf-8\r\ncontent-length: 4\r\ncontent-range: bytes 0-3/13\r\naccept-ranges: bytes\r\nDate: Tue, 15 Dec 2026 13:36:53 GMT\r\n\r\n" bytes=182
 7518 small with If-Modified-Since "HTTP/1.1 200 OK\r\ncontent-type: text/html;charset=utf-8\r\ncontent-length: 13\r\nDate: Tue, 15 Dec 2026 13:36:55 GMT\r\n\r\n" bytes=128
 9020 fd slice "HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: 13\r\nDate: Tue, 15 Dec 2026 13:36:56 GMT\r\n\r\n" bytes=121
10522 fd size "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\nDate: Tue, 15 Dec 2026 13:36:58 GMT\r\nContent-Length: 4\r\n\r\n" bytes=119
12023 big 206 "HTTP/1.1 206 Partial Content\r\ncontent-type: text/plain;charset=utf-8\r\ncontent-length: 10\r\ncontent-range: bytes 10-19/*\r\nDate: Tue, 15 Dec 2026 13:36:59 GMT\r\n\r\n" bytes=169
13524 HEAD big "HTTP/1.1 200 OK\r\ncontent-length: 33554432\r\n\r\n" bytes=45
15025 big read "HTTP/1.1 200 OK\r\ncontent-type: text/plain;charset=utf-8\r\ncontent-length: 33554432\r\nDate: Tue, 15 Dec 2026 13:37:02 GMT\r\n\r\n" bytes=33554554
17027 big not read, destroyed after 2 s "" bytes=0
17028 signal abort /big reason=AbortError: The connection was closed.
```

`disposition-probe.js` (item 1: the types of mime-db, as the layer's `contentType()` gives them, to which Bun adds a
`Content-Disposition`; `bun disposition-probe.js <checkout>`):

```js
/* bun disposition-probe.js <checkout>: for every type of mime-db (as the layer's mime-types gives it, with its charset), whether
 * Bun.serve adds a Content-Disposition to a Bun.file() body that has it */
setTimeout(() => process.exit(2), 60000).unref();
const fs = require('fs');
const path = require('path');
const mime = require(process.argv[2] + '/src/express/lib/mime-types.js');
const file = path.join(process.env.TMPDIR || '/tmp', `disposition-probe-${process.pid}.dat`);
fs.writeFileSync(file, 'x'.repeat(100));
const types = [...new Set(Object.keys(mime.extensions).map((type) => mime.contentType(type) || type))];
let type = '';
const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(file).slice(0, 100), { headers: { 'content-type': type } }) });
(async () => {
    const added = [];
    const none = [];
    for (type of types) {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        await response.arrayBuffer();
        (response.headers.has('content-disposition') ? added : none).push(type);
    }
    const top = (list) => [...new Set(list.map((t) => t.split('/')[0]))].map((top) => `${top}:${list.filter((t) => t.startsWith(top + '/')).length}`).join(' ');
    console.log('types', types.length, 'with a disposition', added.length, top(added));
    console.log('without', none.length, top(none));
    console.log('without, application/*:', none.filter((t) => t.startsWith('application/')).join(' | '));
    console.log('with, text|image|audio|video|font:', added.filter((t) => /^(text|image|audio|video|font)\//.test(t)).join(' | '));
    fs.unlinkSync(file);
    server.stop(true);
    process.exit(0);
})();
```

Output:

```
types 1015 with a disposition 766 application:715 chemical:6 message:7 model:37 x-conference:1
without 249 application:3 audio:41 font:5 image:92 text:67 video:41
without, application/*: application/geo+json | application/json; charset=utf-8 | application/wasm
with, text|image|audio|video|font: 
```

`signal-probe.js` (item 1: whether `request.signal` of `Bun.serve` tells of a client that leaves while a `Bun.file()` of
32 MB is sent, or of the end of the file):

```js
/* bun signal-probe.js: does request.signal of Bun.serve tell of a client that leaves while a Bun.file() answer of 32 MB
 * is sent, or of the end of that answer? */
setTimeout(() => { console.log('timeout', JSON.stringify(log)); process.exit(2); }, 6000).unref();
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-probe-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true }));
const file = path.join(dir, 'file.mp4');
fs.writeFileSync(file, Buffer.alloc(32 * 1024 * 1024, 'x'));
const log = [];
let start = 0;
const seen = (what) => log.push(`${Math.round(performance.now() - start)}:${what}`);
const server = Bun.serve({
    port: 0,
    fetch(request) {
        start = performance.now();
        request.signal.addEventListener('abort', () => seen('signal: abort'));
        return new Response(Bun.file(file));
    },
});
(async () => {
    for (const leaves of [true, false]) {
        log.length = 0;
        await new Promise((resolve) => {
            const socket = net.connect(server.port, '127.0.0.1', () => socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
            let got = 0;
            socket.on('data', (data) => { got += data.length; });
            socket.pause();
            setTimeout(() => {
                if (leaves) { seen(`client leaves, got ${got}`); socket.destroy(); setTimeout(resolve, 500); }
                else { socket.resume(); setTimeout(() => { seen(`client has ${got}`); socket.destroy(); setTimeout(resolve, 500); }, 1000); }
            }, 200);
        });
        console.log(leaves ? 'leaves:' : 'reads all:', JSON.stringify(log));
    }
    process.exit(0);
})();
```

Output:

```
leaves: ["189:client leaves, got 0","191:signal: abort"]
reads all: ["1201:client has 33554539"]
```

`floor-check.js` (whether the floor of `benchmark/express` answers `static-1m` under Bun, the floor and the adapter each
of the base and of this delivery; `bun floor-check.js <dist>/index.js [<benchmark/express of the base>]`):

```js
// bun floor-check.js <target> [<benchmark/express of another tree>]: the floor of benchmark/express (uws.js) answers static-1m under Bun?
setTimeout(() => process.exit(2), 8000).unref();
const Module = require('module');
const path = require('path');
const target = process.argv[2];
const bench = process.argv[3] || path.join(__dirname, '..', '..', 'benchmark', 'express');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) { return request === 'uWebSockets.js' ? target : resolve.call(this, request, ...rest); };
require(bench + '/data').writeStaticFile();
require(bench + '/uws')('static-1m').listen('127.0.0.1', 0, async (token) => {
  const port = require(target).us_socket_local_port(token);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/static/file-1m.bin`, { signal: AbortSignal.timeout(3000) });
    console.log(response.status, (await response.arrayBuffer()).byteLength);
  } catch (e) {
    console.log('no answer:', e.name);
  }
  process.exit(0);
});
```

Output:

```
== the floor of the base, the adapter of the base
200 1048576
exit 0
== the floor of the base, this adapter
error: Returning from a request handler without responding or attaching an abort handler is forbidden!
exit 1
== this floor, the adapter of the base
200 1048576
exit 0
== this floor, this adapter
200 1048576
exit 0
```

The servers of the timings: `files-server.js` (`express.static()` on the layer, or `Bun.serve()` with a `Bun.file()`)
and `body-server.js` (a JSON POST, raw and through the layer). `files-bench.js` and `body-bench.js` start them pinned to
`BENCH_SERVER_CPU` and measure them with `benchmark/express/load.c` as `run.js` does (3 s of load first, then 7 rounds
of 1 s and 3 s, the order turning); `files-memory.js` is the client of the memory test of `express-sendfile.md`, with a
route `/gc` in the server for `Bun.gc(true)`.

```js
'use strict';
// bun files-server.js <subject> <dir> <port> <target>: "layer" = express.static(<dir>) on the layer of <target>,
// "bunfile" = Bun.serve() answering with a Bun.file() of <dir>. Prints "listening".
setTimeout(() => process.exit(2), 470000).unref();
const [subject, dir, port, target] = process.argv.slice(2);
if (subject === 'bunfile') {
  Bun.serve({ hostname: '127.0.0.1', port: Number(port), fetch: (request) => new Response(Bun.file(dir + new URL(request.url).pathname)) });
  console.log('listening');
} else {
  const express = require(target);
  const app = express();
  app.use(express.static(dir));
  app.listen(Number(port), '127.0.0.1', () => console.log('listening'));
}
```

```js
'use strict';
// bun body-server.js <raw|layer> <port> <target>: POST /echo of JSON, its name echoed (as benchmark/express post-json)
setTimeout(() => process.exit(2), 470000).unref();
const [kind, port, target] = process.argv.slice(2);
if (kind === 'raw') {
  const uWS = require(target);
  uWS.App().post('/echo', (res) => {
    res.onAborted(() => { res.aborted = true; });
    res.collectBody(2 * 1024 * 1024, (body) => {
      if (res.aborted) return;
      const name = JSON.parse(Buffer.from(body).toString()).name;
      res.cork(() => res.writeHeader('Content-Type', 'application/json; charset=utf-8').end(JSON.stringify({ name })));
    });
  }).listen('127.0.0.1', Number(port), (token) => console.log(token ? 'listening' : 'failed'));
} else {
  const express = require(target);
  const app = express();
  app.post('/echo', express.json({ limit: '2mb' }), (req, res) => res.json({ name: req.body.name }));
  app.listen(Number(port), '127.0.0.1', () => console.log('listening'));
}
```

`serve-alone.mjs` (sixth round): what `Bun.serve` does by itself where `known.js` names it. Where a later Bun prints
something else, an entry may go.

```js
/* What Bun.serve does by itself, without src/bun.js, where tests/express/compat/known.js names it: bun serve-alone.mjs */
import net from 'node:net';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let seen = [];
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, async fetch(request, server) {
    const path = new URL(request.url).pathname;
    seen.push(`${request.method} ${request.url.replace(/^http:\/\/[^/]*/, '')}`);
    switch (path) {
        case '/body': return new Response(`<${await request.text().catch((e) => { seen.push(`failed: ${e.message}`); return 'failed'; })}>`);
        case '/fields': return Response.json([...request.headers]);
        case '/slow': await wait(50); return new Response('slow');
        case '/head': return new Response(null);
        case '/head-length': return new Response(null, { headers: { 'Content-Length': '1234' } });
        case '/head-stream': return new Response(new ReadableStream({ start(c) { c.enqueue('abc'); c.close(); } }));
        case '/length': return new Response('hello', { headers: { 'Content-Length': '3' } });
        case '/bytes': return new Response(new Uint8Array([97, 98, 99]));
        case '/reason': return new Response('', { status: 202, statusText: 'Accepted Thing' });
        case '/values': { const r = new Response(''); r.headers.append('X', '1'); r.headers.append('X', '2'); return r; }
        case '/204': return new Response(null, { status: 204, headers: { 'Content-Length': '0' } });
        case '/204-te': return new Response(null, { status: 204, headers: { 'Transfer-Encoding': 'chunked' } });
        case '/fails': return new Response(new ReadableStream({ async pull(c) { c.enqueue(new Uint8Array([97, 98, 99])); await wait(10); c.error(new Error('x')); } }));
        case '/early': { const reader = request.body.getReader(); setTimeout(() => reader.read().then((r) => seen.push(`read after: ${r.value?.length}, done ${r.done}`), (e) => seen.push(`read after: ${e.message}`)), 30); return new Response('early'); }
        default: return new Response('ok');
    }
}, error: (e) => new Response(`error ${e.message}`, { status: 500 }) });
const ask = (text, { half = false, ms = 200, then } = {}) => new Promise((resolve) => {
    let data = ''; let end = 'open'; seen = [];
    const socket = net.connect(server.port, '127.0.0.1', async () => { socket.write(text); if (half) socket.end(); if (then) { await wait(60); socket.write(then); } });
    socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
    socket.on('error', (e) => { end = e.code; });
    socket.on('close', () => { if (end === 'open') end = 'closed'; });
    setTimeout(() => { resolve(`${data.replace(/Date: [^\r]*/g, 'Date: …').split('\r\n').join(' | ') || '(nothing)'}  [${end}] app saw: ${seen.join('; ') || 'nothing'}`); socket.destroy(); }, ms);
});
const get = (path, more = '', method = 'GET', version = '1.1') => `${method} ${path} HTTP/${version}\r\nHost: x\r\n${more}\r\n`;
const cases = {
    'no Host': ['GET / HTTP/1.1\r\n\r\n'],
    'trailers': [get('/body', 'Transfer-Encoding: chunked\r\n', 'POST') + '3\r\nabc\r\n0\r\nX-T: 1\r\n\r\n'],
    'CONNECT': [get('x:443', '', 'CONNECT')],
    'half-close in a body': [get('/body', 'Content-Length: 10\r\n', 'POST') + 'abcde', { half: true }],
    'HEAD, no body': [get('/head', '', 'HEAD')], 'HEAD, length of the app': [get('/head-length', '', 'HEAD')], 'HEAD, a stream': [get('/head-stream', '', 'HEAD')],
    'GET, length of the app, no body': [get('/head-length')],
    'Content-Length that does not match': [get('/length')],
    'no Content-Type, string': [get('/')], 'no Content-Type, bytes': [get('/bytes')],
    'reason phrase': [get('/reason')], 'a field set twice': [get('/values')],
    'dot segments, bytes': [get('/a/../b/%2e%2e/c\xff?q')], 'OPTIONS *': [get('*', '', 'OPTIONS')],
    'HTTP/1.0 keep-alive': [get('/', 'Connection: keep-alive\r\n', 'GET', '1.0')],
    'fields given twice': [get('/fields', 'B: 1\r\nA: 1\r\nB: 2\r\nCookie: a=1\r\nCookie: b=2\r\n')],
    'a method it does not know': [get('/', '', 'FOO')], 'body of a GET': [get('/body', 'Content-Length: 3\r\n') + 'abc'],
    '204 with a length': [get('/204')], '204 with a coding': [get('/204-te')],
    'Connection: close asked for': [get('/', 'Connection: close\r\n')],
    'a stream that fails': [get('/fails')],
    'two requests at once, slow': [get('/slow') + get('/')], 'two requests at once, quick': [get('/') + get('/')],
    'line end behind a body, answered later': [get('/slow', 'Content-Length: 3\r\n', 'POST') + 'abc\r\n'],
    'answered before the body came': [get('/early', 'Content-Length: 6\r\n', 'POST') + 'abc', { then: 'def' }],
};
for (const [name, [text, options]] of Object.entries(cases)) console.log(`${name}:\n    ${await ask(text, options)}`);
const names = new Set(); for (let o = server; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const name of Object.getOwnPropertyNames(o)) names.add(name);
console.log(`what a server has:\n    ${[...names].join(' ')}`);
const silent = net.connect(server.port, '127.0.0.1'); const started = performance.now(); silent.on('error', () => {});
const closed = new Promise((resolve) => silent.on('close', () => resolve(performance.now() - started)));
await wait(100); server.stop(true); const after = await Promise.race([closed, wait(20000)]);
console.log(`a connection that sent nothing, after stop(true):\n    ${after === undefined ? 'open for 20 s' : `closed after ${Math.round(after)} ms`}`);
process.exit();
```
Output on Bun 1.4.5:
```
no Host:
    HTTP/1.1 400 Bad Request | Connection: close |  |   [closed] app saw: nothing
trailers:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 5 |  | <abc>HTTP/1.1 400 Bad Request | Connection: close |  |   [closed] app saw: POST /body
CONNECT:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [open] app saw: CONNECT x:443
half-close in a body:
    (nothing)  [closed] app saw: POST /body; failed: The connection was closed.
HEAD, no body:
    HTTP/1.1 200 OK | content-length: 0 |  |   [open] app saw: HEAD /head
HEAD, length of the app:
    HTTP/1.1 200 OK | content-length: 1234 |  |   [open] app saw: HEAD /head-length
HEAD, a stream:
    HTTP/1.1 200 OK | transfer-encoding: chunked |  |   [open] app saw: HEAD /head-stream
GET, length of the app, no body:
    HTTP/1.1 200 OK | Date: … | Content-Length: 0 |  |   [open] app saw: GET /head-length
Content-Length that does not match:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 5 |  | hello  [open] app saw: GET /length
no Content-Type, string:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [open] app saw: GET /
no Content-Type, bytes:
    HTTP/1.1 200 OK | content-type: application/octet-stream | Date: … | Content-Length: 3 |  | abc  [open] app saw: GET /bytes
reason phrase:
    HTTP/1.1 202 Accepted | Date: … | Content-Length: 0 |  |   [open] app saw: GET /reason
a field set twice:
    HTTP/1.1 200 OK | X: 1, 2 | Date: … | Content-Length: 0 |  |   [open] app saw: GET /values
dot segments, bytes:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [open] app saw: GET /c%C3%BF?q
OPTIONS *:
    HTTP/1.1 400 Bad Request | Connection: close |  |   [closed] app saw: nothing
HTTP/1.0 keep-alive:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [closed] app saw: GET /
fields given twice:
    HTTP/1.1 200 OK | Content-Type: application/json;charset=utf-8 | Date: … | Content-Length: 59 |  | [["a","1"],["b","1, 2"],["cookie","a=1; b=2"],["host","x"]]  [open] app saw: GET /fields
a method it does not know:
    (nothing)  [closed] app saw: nothing
body of a GET:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | <>  [open] app saw: GET /body
204 with a length:
    HTTP/1.1 204 No Content | Date: … |  |   [open] app saw: GET /204
204 with a coding:
    HTTP/1.1 204 No Content | Date: … |  |   [open] app saw: GET /204-te
Connection: close asked for:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [closed] app saw: GET /
a stream that fails:
    HTTP/1.1 200 OK | Date: … | Transfer-Encoding: chunked |  | 3 | abc |   [ECONNRESET] app saw: GET /fails
two requests at once, slow:
    (nothing)  [closed] app saw: GET /slow
two requests at once, quick:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | okHTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 2 |  | ok  [open] app saw: GET /; GET /
line end behind a body, answered later:
    HTTP/1.1 400 Bad Request | Connection: close |  |   [closed] app saw: POST /slow
answered before the body came:
    HTTP/1.1 200 OK | content-type: text/plain;charset=utf-8 | Date: … | Content-Length: 5 |  | early  [open] app saw: POST /early; read after: The connection was closed.
what a server has:
    address closeIdleConnections development fetch hostname id pendingRequests pendingWebSockets port protocol publish ref reload requestIP stop subscriberCount timeout unref upgrade url
a connection that sent nothing, after stop(true):
    open for 20 s
```
