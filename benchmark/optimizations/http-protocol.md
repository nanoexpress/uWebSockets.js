# HTTP/1.1 core: what Node.js answers

The HTTP/1.1 core in `uWebSockets/src` refused or dropped requests that Node's HTTP server (`node:http`) answers:
HTTP/1.0, heads over 4 KiB, requests pipelined behind a response that was not yet sent, absolute URLs, a Host with
a slash. It framed some responses twice, and the security review of this effort found two more problems in the
same code: answers that a client does not read were kept without bound (R1), and requests were framed otherwise
than Node frames them, which lets a request be smuggled past a proxy in front (R6).

This change brings the core to Node's behaviour where that is safe, in ten items. Each item is one commit in the
tree and one in the submodule, in the order of the table below, each on top of the one before. "The base" in this
text is the tree the measurements compare with (`240f8a17`, submodule `9518466`); the commits between it and the
first item do not touch this code. Each item can be taken back on its own, with the dependencies named in its
section: 02, 03 and 07 need 01, 07 needs 03, and 09 needs 02. Most of the code is in the submodule's `HttpParser.h`,
`HttpContext.h`, `HttpResponse.h`, `HttpResponseData.h` and `ChunkedEncoding.h`. The rest is small: the addon
(`src/AppWrapper.h`, `src/addon.cpp`, `src/HttpRequestWrapper.h`), the Express layer (`src/express/http.js`), one
method of the Bun adapter, the documentation in `docs/index.d.ts`, and a new `tests/protocol.js`.

Machine: Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12, shared and loaded. Compilers:
gcc 14.2 and clang 18. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## The items

| item | name | before | now | scenarios turned green |
| --- | --- | --- | --- | --- |
| The end of a request | 01-request-end | `Content-Length: 0` with a head in two reads: no answer. The end of a chunked body was told before its trailers, whose bytes were then parsed as a request. Requests behind `Connection: close` were served | The end is told once, when all of the request is in. Nothing behind `Connection: close` is read | (needed by all below) |
| Pipelining | 02-pipelining | A request behind one whose response was not ended: the connection closed, no answer | Handled in order, one at a time | `pipelining` |
| HTTP/1.0 | 03-http10 | 400 | Answered as Node does; `req.isAncient()` | `http10` |
| The size of the head | 04-head-limits | 400 above 4 KiB or 100 headers | 16 KiB and 1000 headers, 431 above | `headers-many-large`, `path-long` |
| The request target | 05-request-target | Absolute URL, `OPTIONS *`, empty Host: 400 | Accepted | `path-forms` |
| Any value of Host | 06-any-host | 400 for a Host with `/`, `?`, `#` | Accepted, as Node does | Express `res.redirect` ×3 |
| The framing of responses | 07-response-framing | Content-Length written twice, Content-Length next to the app's Transfer-Encoding, bodies to HEAD/204/304 | As Node frames them | (`content-length-mismatch` and three more stay red, see below) |
| Crashes | 08-crashes | Use after free, `strdup(NULL)`, `memcpy` from null | Fixed | `close-all-connections` no longer crashes |
| R1: unread answers | 09-unread-answers | One client made the server keep ~30 000 answers, GBs | No request is handled while the answer in front waits to be sent | — |
| R6: request framing | 10-request-framing | The handler ran before a bad Content-Length was refused; `xchunked`, a second Transfer-Encoding, bare LF in chunks, unchecked trailers accepted | Refused before the handler; a full chunk and trailer grammar | — |

The compatibility scenarios (202 exchanges against Express on `node:http`): 164 → 169 on Node 22, 165 → 170 on
Node 24 and on Node 26. The five above turn green on all three, and none turns red. Express's own suite: 1256 → 1259
of 1261 on all three (the 3 `res.redirect` tests; the 2 left are cookie sessions, not in this code).

## 01: the end of a request

The parser told the data handler the end of a request (a remaining length of 0) from three places, and two of them
were wrong. A request without a body whose head came in two reads was never ended, so its handler waited forever
for the body. A chunked body was ended at its zero chunk, before the trailer section, which then came in as the
start of the next request. One function, `consumeBody`, now does it for all three places: the end is told once,
when the whole message is in, for a chunked one after its trailers. A data handler may return `PAUSEPTR` at the
end of a request. The parser then stops and returns how many bytes it left behind. Pipelining (02) is built on
that. `HttpContext.h` uses it at once for `Connection: close`: nothing behind the request that asked for it is
parsed or served (RFC 9112 9.6). On the base, `quick, then Connection: close, then one more` got three answers.

Node.js answers 400 to what comes behind `Connection: close`, in place of the responses in front of it if they are
not sent yet. uWS sends those responses and closes without the 400. That is a deliberate difference, marked in
`tests/protocol.js`.

## 02: pipelining

The base dropped a request that came while the response to the one in front of it was not ended. It closed the
connection, and the answers to everything in front were lost too. So a client that pipelines (`curl --http1.1`
with several URLs, `ab -k`, proxies that reuse connections) got nothing behind any handler that answers later.

Now the parser stops at the end of a request whose response is pending (`PAUSEPTR`, from 01). The bytes behind it
are held in a buffer of the connection (`HttpResponseData::held`). Once the response has ended, they are handled
in the writable event that follows, not inside the call that ended the response, so that no handler runs inside
another one's `end()`. They are handled one at a time and in order. What is held is bounded. Above 16 KiB the
socket is not read on, so that the kernel buffers the rest and the client is slowed down. What has been read by then
adds one or two reads of 512 KiB. A hard bound of 8 MiB (16 × the receive buffer), which closes the connection, stays
behind that: a fast client reached it as long as uSockets read on in its loop whatever the poll said (see "uSockets"
below).

A request whose answer is given in its handler (synchronous pipelining) takes the same path as before: the parser
goes on in the same read. Bodies (Content-Length and chunked, in any pieces), `onAborted`, `onData`,
`pause`/`resume`, `getBody`, an upgrade behind a pending request, `close()` and `end(…, true)` behind and in front of
held requests: the unit tests, `tests/protocol.js` and the pipelining fuzz below.

Cost: about 10 instructions per request for a pipelined GET (see "Speed").

## 03: HTTP/1.0

The base answered 400 to HTTP/1.0. Health checkers, `ab` and proxies (nginx unless `proxy_http_version 1.1`) send
it. Now:

- A 1.0 request needs no Host (RFC 9112 3.2 asks it of 1.1 only). It may come without any header, in any pieces.
- The response has no chunked coding: what `write()` gives is sent as it is, and the body ends with the connection.
  No 1xx goes to 1.0 (RFC 9110 15.2), so `writeContinue` and an automatic 100 send nothing.
- The connection closes after the response, unless the request asked for `Connection: keep-alive` and the length of
  the body is known (`end()` or `tryEnd()` with the whole body). Node keeps it only when the app set a
  Content-Length. uWS also knows the length of what `end()` is given and keeps the connection then. That is a
  deliberate difference.
- A chunked request body in HTTP/1.0 is read, then the connection closes, so that nothing behind it is read (RFC 9112
  6.1).
- `req.isAncient()` tells the version to the app, as `req.httpVersion` does in Node. On Bun it is always false:
  `Bun.serve` does not tell.
- The Express layer renders `res._header` for 1.0 as Node does: no framing header, and `Connection: close` unless
  keep-alive was asked for and the app set a Content-Length.

The response writers merged into the base just before this (`writeHeaderLines`, `writeInterim`,
`closeConnectionAfterResponse`) follow the same rules.

## 04: the size of the head

The base refused a head over 4096 bytes or with more than 100 headers with 400. Node takes 16 KiB
(`--max-http-header-size`) and 2000 names and values (`server.maxHeadersCount`). Cookies and long URLs reach 4 KiB
quickly. Now the default is 16384 bytes (`UWS_HTTP_MAX_HEADERS_SIZE` still overrides it) and 1000 headers
(`UWS_HTTP_MAX_HEADERS_COUNT`, compile time). Above either, the answer is 431, as with Node, and the connection
closes. uWS counts every byte of the head, Node only the URL, the names and the values. So between 16385 and about
16410 bytes Node still answers and uWS sends 431.

Memory, the worst case per connection:

- A head that is still coming in is kept up to 16 KiB. Its `std::string` grows by doubling, so up to 32 KiB of
  capacity. It was 4 KiB (8 KiB) before.
- The table of headers is in the request on the stack, as before: 100 entries of 32 bytes. A request with more than
  98 headers gets a table of 1002 entries (32 KiB) from the heap while it is parsed. Requests with fewer, nearly all
  of them, never allocate.
- `req.getHeaders()` in the addon builds its array of the first 100 headers on the stack, as before, and adds the
  rest one by one.
- Held pipelined requests (02): 16 KiB before reading stops, and the one or two reads of 512 KiB that were on their
  way.

## 05: the request target

- The absolute form (`GET http://host/path`, RFC 9112 3.2.2), which clients send to a proxy and which Node takes,
  was refused. Now the route is matched on the path of the URL, `/` when it has none (RFC 9110 4.2.3).
  `getFullUrl()` gives the whole target, as `req.url` in Node, and `getUrl()` its path. The host in it is not used
  for anything: Host stays what it came as. The characters of its authority are checked (RFC 3986 3.2), as llhttp
  does: `http://exa<mple.com/` is refused.
- `OPTIONS *` (RFC 9112 3.2.4) is accepted, with `getUrl()` `*`. `GET *` stays refused. Node takes it.
- An empty Host is valid (RFC 9112 3.2) and is accepted. A 1.1 request without Host stays refused, as in Node. Node
  answers that with a 400 of its own; uWS sends its own 400.

## 06: any value of Host

The base refused a Host with `/`, `?` or `#`, which RFC 9112 3.2 does not allow in a Host. Node takes any value, and
Express's tests send `Host: http://example.com` (the three `res.redirect` tests). This is its own commit so that it
can be taken back alone. Why it is safe: uWS never uses Host. It does not route by it, and it does not build URLs
from it. So its value cannot change what uWS does. An app that builds a URL or picks a tenant from Host has to check
the value either way, because Node hands it the same values. The check also never gave that guarantee: it refused
three characters, not everything that is no host. What stays refused is a second Host (RFC 9112 3.2) and control
characters, as in every header.

The one changed assertion of the existing tests is here: `uWebSockets/tests/HttpParser.cpp`, the loop over
`localhost:8080/path`, `localhost?a` and `localhost#a`, now expects them to be accepted.

## 07: the framing of responses

- **The app's Content-Length or Transfer-Encoding.** uWS added its own Content-Length (a second one) or a
  Content-Length next to the app's `Transfer-Encoding: chunked`. Now, once the app has written either, uWS writes
  neither of them. The body is sent as it is behind a Content-Length, and in chunks behind a Transfer-Encoding,
  which is left out for HTTP/1.0 (03).
- **HEAD, 1xx, 204 and 304** (RFC 9110 6.4.1). No body goes out for them, whatever the app gives. For HEAD, `end()`
  and `tryEnd()` write the length of what they are given, as the same response to GET would have it (RFC 9110
  9.3.2), unless `write()` came first. For a status without a body they write none.
- What stays red in the scenarios, and why (the last two are done since [protocol-edges.md](protocol-edges.md)):
  - `content-length-mismatch`: Node leaves a body shorter than the app's Content-Length hanging and refuses to send a
    longer one. uWS sends what it is given. Deliberate.
  - `keepalive-requests`: two requests on one connection do not get the same socket object in the Express layer. Not
    in this code.
  - `body-chunked-trailers`: trailers are read and checked (10), but not handed to the app. There is no API for
    them.
  - `headers-duplicate`: the core lowercases names in place. `rawHeaders` cannot be rebuilt.

## 08: crashes and undefined behaviour

- A listen socket closed twice, or closed after its app was closed, used freed memory. The addon now gives
  JavaScript a number for each listen socket, not its address. A closed one is taken out of the table, so closing it
  again does nothing, and `us_socket_local_port` gives -1 for it.
- `H3App()` without a passphrase called `strdup(NULL)`.
- An empty WebSocket send did a `memcpy` from a null pointer (UBSan).
- The scenario `close-all-connections` crashed the process (the listen socket closed twice). It now runs to its end
  and fails for the server object of the layer, which is not in this code.

## 09 (R1): answers that a client does not read

A client that sent 1 MB of pipelined requests and read nothing made the base keep about 30 000 answers. With 4 MB
of requests and 10 kB answers that was 1.4–2.7 GB, and with 300 kB answers `std::bad_alloc`. Node does not have
this: it stops serving a connection whose output waits, and goes on when it has drained.

The fix that the review proposed closed the connection once 1 MB of answers waited. This item does what Node does, with the
machinery of 02, and without the close. A request counts as ready to be handled only when the response in front of
it has ended, did not ask for the connection to be closed, and all of it has gone to the kernel:
`HttpResponseData::isReadyForRequest()` tests that the send buffer is empty. That is one line. Until then, what
comes in is held as in 02, and the writable event that empties the buffer goes on with it. So the answers are bounded
by the kernel's socket buffers plus one answer, and the requests by the bound of 02. In the unit test, 40 000
pipelined requests for 5 kB answers that are never read got about 830 answers. In the security review's case the base
kept 29 959 answers; this tree passes it.

Depends on 02.

## 10 (R6): the framing of requests

What a proxy in front of uWS and uWS make of the same bytes must be the same. If not, a request hides in the body
of another (request smuggling). The base differed from Node, and so from a proxy that frames as Node does, in
several places. Now:

- **Before the handler.** The base called the request handler before it refused a bad Content-Length, so a handler
  saw a request that a proxy frames otherwise. Now the framing is checked in the parser before the handler: a
  Content-Length that is no number (`5a`, `+5`, `5,5`, `-5`, empty), a second Content-Length that differs (RFC 9110
  8.6; an equal one is taken), a Transfer-Encoding that does not end in `chunked`, or names it twice (RFC 9112 6.1), or
  ends in an empty element (`chunked,`), and a second Transfer-Encoding header are refused with 400, and the
  connection closes. The names of the codings are case-insensitive: `gzip, CHUNKED` is taken.
- **A CR alone in a value** (RFC 9112 2.2) is refused. The base waited for more bytes until the head was too large.
- **Chunk sizes** need a digit, and the size line ends with CRLF alone. A bare LF behind a size, behind the data of
  a chunk, or behind the last chunk is refused, and so is a LF in a chunk extension.
- **Trailers** are field lines as in the head (RFC 9112 7.1.2): a name of token characters, a colon, a value without
  control characters other than tab, CRLF. The base skipped them unchecked. No folding.

Cost in the parser: 4 instructions more for a GET, 6 fewer for one with 20 headers, and 54 fewer for a POST with a
Content-Length, as the old second walk over all headers to compare Content-Lengths is gone. A chunked request costs
about 60 more (see "Speed").

Not done: llhttp also refuses a Transfer-Encoding or Content-Length inside the trailers. uWS reads trailers and drops
them, so they cannot change how uWS frames anything, and RFC 9110 6.5.1 forbids a recipient to merge them into the
head. (Since [protocol-edges.md](protocol-edges.md) it hands trailers over, and refuses these two.)

## Evidence

### `tests/protocol.js`

A new test, a plain Node script that prints one line and exits with 1 on failure (on Node, uSockets prints one more
line when the test creates an `H3App`, see "uSockets"). It runs in about 3 seconds and needs nothing but the addon.
It sends the same bytes to a uWS app and to a `node:http` server that does the same (an echo of method, target, path,
version, Host and body, and a few routes that frame their responses in a given way). It compares what comes back byte
for byte, without Date, Connection and Keep-Alive, and whether the connection stays open. Where uWS differs on
purpose, the case says why and only the status codes and the fate of the connection are checked. It also checks what
is not a request: listen sockets closed twice, `H3App()`, and answers that are not read.

| run | result |
| --- | --- |
| Node 26, this tree | 98 checked: 72 cases byte for byte as `node:http`, 22 different on purpose (each says why), 0 failed |
| Node 26, the base (`isAncient()` taken as false) | 59 cases fail, then the process crashes (SIGSEGV) at the listen socket closed twice |
| Bun 1.4.5 | 68 checked, 0 failed; 30 left out, each with what `Bun.serve` does instead |
| Node 26, ASan + UBSan build | 98 checked, 0 failed, no sanitizer report |

Each item adds its cases. Every step of the series was built on its own (Node 26, gcc, release) and its own
`tests/protocol.js` and C++ unit tests passed at that step: from 9 cases at 01 to 98 at 10, 0 failed at each.

On Bun the adapter runs on `Bun.serve`, so the cases hold only as far as Bun does the same. The cases left out on
Bun, with what Bun does: a request behind one that is not answered yet makes Bun close the connection without an
answer (7 pipelining cases); a bad request behind a quick one, `HTTP/1.2`, `HTTP/2.0` and a bare LF get 505; Bun
closes the connection after any answer to HTTP/1.0 and answers a chunked 1.0 body with 400; it sends 100 Continue to
HTTP/1.0; it answers 431 to 1000 headers and to a Host behind 900 headers; 400 to `OPTIONS *`; it takes the first
of two Host headers and an absolute URL with `<` in its host; it answers `gzip, CHUNKED` with 400; it answers a chunked
request before it has read the trailers, then refuses bad trailers. `isAncient()` is always false on Bun.

### Unit tests and suites

| check | gcc | clang |
| --- | --- | --- |
| C++ unit tests (`HttpParser`, `ChunkedEncoding`, `HttpResponse` and the others; gcc with ASan, clang without, as its toolchain has none) | pass | pass |
| the addon's tests on Node 26, 24, 22 and Bun (`tests/request.js`, `respond.js` and the rest) | pass | pass |
| `tests/protocol.js`, Node 26 / 24 / 22 | 98 checked, 0 failed | 98 checked, 0 failed |
| compatibility scenarios, Node 22 / 24 / 26 | 169 / 170 / 170 (base 164 / 165 / 165) | — |
| Express's suite, Node 22 / 24 / 26 | 1259 / 1259 / 1259 of 1261 (base 1256) | — |

New tests in the submodule:

- `HttpParser.cpp`: the end of a request in pieces and `PAUSEPTR`; HTTP/1.0 cut at every byte; heads of 16384 and
  16385 bytes and 1000 and 1001 headers, whole and cut; the growth of the header table; absolute URLs cut at every
  byte; refused authorities; `OPTIONS *`; 14 framings refused before the handler and 2 accepted.
- `ChunkedEncoding.cpp`: `testFraming()`, 3 valid and 14 invalid chunked bodies, each fed in reads of every length.
- `HttpResponse.cpp`: pipelining behind a deferred answer; HTTP/1.0 with and without keep-alive; HEAD, 204 and the
  app's Transfer-Encoding; 40 000 unread pipelined answers.

Each new test fails, or does not compile, on the base.

### Parser differential

The parser of the base and this one, each built with ASan and UBSan, were fed the same generated inputs. They
include valid requests (all methods, origin and absolute and asterisk targets, 10 % HTTP/1.0, Host in seven forms or
missing, 0–12 headers or 90–120, bodies with Content-Length or chunked with extensions and trailers), 1–4 pipelined.
Half of them were mutated with pieces known to break parsers, and every input was cut into random reads. llhttp
(Node's parser, with Node's own rule that a 1.1 request needs Host) is the judge. The verdict compared is the list of
complete messages (method, target, body) up to the first that closes the connection.

1 000 000 inputs (5 seeds × 200 000), no sanitizer report.

| | inputs |
| --- | --- |
| base and this parser give the same verdict | 504 225 |
| different: this one as Node, the base not | 458 768 |
| different: the base as Node, this one not | 6 665 |
| different: neither as Node | 2 608 |

The 6 665 are all laxness of the base that it hid by refusing the same input earlier, for its Host, its version or
its target. Now the parser gets that far. Invalid methods (uWS takes any token, and an empty one): 4 645. DEL in a
value (llhttp refuses it, uWS takes it): 1 988. Bytes above 127 in a chunk extension: 28. A Transfer-Encoding or
Content-Length inside the trailers: 4 (see 10). None of these is in what this change was to do. Methods are another
task, the others are listed below. The 2 608 are mostly the same three, plus llhttp's HTTP/0.9: a request line
without a version is a whole message to llhttp, and uWS refuses it.

The differential found two bugs in this change before it was done. A header-less 1.0 head took `Host\r\n` (no colon)
as its end. Absolute URLs took any character in their host. Both are fixed and have unit tests.

### Pipelining fuzz

Random pipelines on the raw API, built with ASan and UBSan: 1–10 requests per connection, mixing answers in the
handler, answers after 0–3 ms, answers in three writes, bodies of 0–3000 random bytes with Content-Length or in
random chunks with extensions and trailers, 200 kB answers, `res.close()`, `end(…, true)`, `Connection: close`, and
a WebSocket upgrade. Each connection's bytes are sent in up to six pieces with pauses between them, and one in 20
clients disconnects at a random moment. The server checks that a connection's handlers run in order, each only
after the response in front of it has ended. The client checks that every answer comes, complete and in order.

100 000 connections (5 seeds × 20 000): 413 536 requests sent, 399 476 handled, 379 434 answers that came
complete and in order, 5 017 clients that disconnected early. 0 failures, no sanitizer report. The release build:
2 000 connections, 0 failures.

`res.close()` drops what is corked, so answers in front of it that were produced in the same read are lost; only
their order is checked there. The base does the same (three pipelined requests answered in their handlers, the last
calling `close()`: no answer at all).

### The security review's cases

The cases of the review for R1 (`answers that a client does not read are not kept without end`) and R6 (a
Content-Length that is no number, a Transfer-Encoding that does not end in one chunked, a chunked body framed by CRLF
and sizes alone, what follows the last chunk is headers, nothing is served after a request that closes the
connection) fail on the base and pass on this tree.

## Speed

### The parser alone

User-space instructions and time per request of `consumePostPadded` on 16 pipelined requests, the same buffer again
and again, base and this tree in separate binaries, `-O3 -march=x86-64-v3`. Instruction counts do not vary between
runs.

| request | compiler | instructions base | now | Δ | ns base | ns now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| hello (`GET /`, Host) | gcc | 418 | 388 | −7.2 % | 47.1 [44.4–72.3] | 42.7 [41.0–64.6] | −9.3 % |
|  | clang | 403 | 404 | +0.2 % | 42.9 [42.5–53.3] | 43.5 [42.8–46.7] | +1.3 % |
| 20 headers | gcc | 2 986 | 3 098 | +3.8 % | 322.9 [316.8–343.2] | 313.5 [305.4–376.4] | −2.9 % |
|  | clang | 2 938 | 2 801 | −4.7 % | 307.3 [298.5–314.1] | 297.1 [292.7–314.7] | −3.3 % |
| POST, Content-Length 100 | gcc | 786 | 701 | −10.8 % | 87.7 [86.3–91.2] | 74.7 [72.5–75.3] | −14.8 % |
|  | clang | 772 | 685 | −11.3 % | 82.2 [79.3–89.5] | 72.5 [71.2–76.4] | −11.8 % |
| POST, chunked, 2 chunks | gcc | 1 238 | 1 273 | +2.8 % | 145.3 [143.1–150.2] | 146.2 [144.0–169.5] | +0.6 % |
|  | clang | 1 283 | 1 350 | +5.2 % | 158.7 [152.3–175.9] | 167.8 [164.4–261.1] | +5.8 % |

9 rounds, base and this tree alternating with the order flipped every round, on a reserved core. Times are median
[min–max]. Only the POST rows have ranges apart.

Per item, with gcc (instructions per request):

| | hello | 20 headers | POST 100 B | chunked POST |
| --- | --- | --- | --- | --- |
| base | 418 | 2986 | 786 | 1238 |
| 01 request end | +19 | +19 | +6 | +10 |
| 03 HTTP/1.0 | +5 | +5 | +5 | +9 |
| 04 head limits | −20 | +132 | −3 | −9 |
| 05 request target | +28 | +28 | +27 | +27 |
| 06 any Host | −66 | −66 | −66 | −62 |
| 10 request framing | +4 | −6 | −54 | +60 |
| this tree | 388 | 3098 | 701 | 1273 |

(02, 07, 08 and 09 do not touch the parser.) 10 makes a request with a Content-Length cheaper: the base walked all
headers a second time to see whether another Content-Length differed. Now that is seen as the headers are read. A
chunked request costs more: about 40 instructions for reading the list of codings element by element, where the base
compared the last 7 bytes, and about 20 in the chunk decoder for the digit flag and the CRLF-only line ends. 04 costs
about 6.6 instructions per header line: the loop over the lines now ends at a table that can grow.

### End to end

The Node 26 addon, release builds (`-O3 -flto`) with gcc and with clang 18 (the compiler of the published Linux
builds), base against this tree. Server: `res.end('Hello World!')` for GET, and for POST the body read with
`onData`. A load generator in C holds 16 connections. Each sends its batch (1 or 16 pipelined requests) again once
all of it is answered. Server and client are each pinned to a reserved physical core. 9 rounds, base and this tree
alternating with the order flipped every round, 0.5 s warm-up and 2 s measured. Median [min–max]. Server CPU is the
CPU time of the server process divided by the requests. Instructions are the server's user-space instructions per
request.

gcc:

| scenario | req/s base | req/s now | server CPU ns/req base | now | Δ | instructions/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 124 996 [106 808–129 405] | 120 959 [113 755–129 194] | 8 000 [7 727–9 315] | 8 266 [7 778–8 702] | +3.3 % | 5 055 | 5 173 | +2.3 % |
| hello, 16 conns × 16 pipelined | 841 839 [793 232–874 245] | 819 628 [752 133–838 445] | 1 193 [1 138–1 237] | 1 221 [1 193–1 329] | +2.4 % | 4 127 | 4 192 | +1.6 % |
| 20 headers, 16 conns × 16 pipelined | 590 503 [555 189–613 802] | 577 157 [555 814–587 235] | 1 693 [1 629–1 765] | 1 731 [1 703–1 803] | +2.2 % | 6 926 | 7 134 | +3.0 % |
| POST 100 B, 16 conns × 16 pipelined | 409 683 [375 743–439 247] | 389 095 [319 563–417 742] | 2 428 [2 265–2 661] | 2 534 [2 394–3 129] | +4.3 % | 9 509 | 9 513 | 0.0 % |

clang:

| scenario | req/s base | req/s now | server CPU ns/req base | now | Δ | instructions/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 131 143 [115 636–134 306] | 125 358 [109 849–135 751] | 7 586 [7 408–8 560] | 7 976 [7 329–9 012] | +5.1 % | 4 445 | 4 493 | +1.1 % |
| hello, 16 conns × 16 pipelined | 929 545 [856 976–954 765] | 906 565 [814 013–945 320] | 1 070 [1 042–1 155] | 1 097 [1 052–1 204] | +2.5 % | 3 760 | 3 779 | +0.5 % |
| 20 headers, 16 conns × 16 pipelined | 630 662 [604 819–634 246] | 622 009 [544 423–650 457] | 1 571 [1 561–1 653] | 1 590 [1 530–1 818] | +1.2 % | 6 462 | 6 392 | −1.1 % |
| POST 100 B, 16 conns × 16 pipelined | 443 315 [404 077–452 120] | 414 435 [396 371–435 699] | 2 256 [2 212–2 452] | 2 401 [2 261–2 523] | +6.4 % | 9 065 | 9 007 | −0.6 % |

The CPU ranges overlap in every row of both tables, so the time is within the run-to-run spread. Yet the median CPU
of this tree is the higher one in every row, also where it executes fewer instructions (clang, 20 headers and
POST). Two checks of where that comes from:

- System calls per response, counted for base and this tree with each compiler (2 rounds each): the same in every
  scenario. One `recv` and one `send` per batch, the same share of `epoll_wait`, and `epoll_ctl` less than once in
  2 000 responses.
- A second clang run of 9 rounds counted the server's user-space cycles in place of instructions. In it the medians
  went the other way for hello, and this tree had the higher CPU in 17 of the 36 pairs of runs:

| scenario | server CPU ns/req base | now | Δ | user-space cycles/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 7 901 [7 523–8 333] | 7 755 [7 485–8 400] | −1.9 % | 4 408 [3 870–4 628] | 4 329 [3 980–4 597] | −1.8 % |
| hello, 16 conns × 16 pipelined | 1 106 [1 070–1 125] | 1 086 [1 047–1 173] | −1.9 % | 1 838 [1 762–1 916] | 1 793 [1 722–1 942] | −2.4 % |
| 20 headers, 16 conns × 16 pipelined | 1 577 [1 554–1 778] | 1 597 [1 534–1 679] | +1.3 % | 2 743 [2 700–3 125] | 2 775 [2 686–3 011] | +1.2 % |
| POST 100 B, 16 conns × 16 pipelined | 2 298 [2 175–2 763] | 2 324 [2 196–2 468] | +1.1 % | 4 871 [4 550–5 834] | 4 930 [4 605–5 340] | +1.2 % |

So no difference in time shows above the spread, in either direction. The instruction counts vary by a few between
runs. Per item, from a gcc build of each step (one run each, ×16 pipelined; 08 touches nothing on the request path,
so its −13 shows how much code placement alone moves these):

| step | hello | 20 headers | POST 100 B |
| --- | --- | --- | --- |
| base | 4 130 | 6 927 | 9 512 |
| 01 request end | +46 | +49 | +52 |
| 02 pipelining | +11 | +10 | +8 |
| 03 HTTP/1.0 | +12 | +10 | +5 |
| 04 head limits | −21 | +135 | −19 |
| 05 request target | +25 | +21 | +23 |
| 06 any Host | −66 | −68 | −61 |
| 07 response framing | +50 | +46 | +70 |
| 08 crashes | −13 | −3 | −20 |
| 09 unread answers | +5 | +3 | +8 |
| 10 request framing | +17 | +5 | −53 |
| this tree | 4 196 | 7 135 | 9 525 |

Synchronous pipelining (02) costs about 10 instructions per request, and the R1 test (09) about 5. The largest
costs are the end of a request (01: the body is now emitted through one function for all three paths, and the
`Connection: close` test runs per request), the response framing (07: the state bits of what the app wrote are
tested per response) and the header table that can grow (04, per header line). The checks of R6 cost 4
instructions in the parser for a GET (17 end to end, as much as code placement alone moves) and save 53 on a POST
with a Content-Length.

## What still differs from Node.js

As of these items. A request without Host, `Transfer-Encoding` and `Content-Length` in trailers and a connection that ends in
the middle of a request were in this list, and are answered as by Node since [protocol-edges.md](protocol-edges.md).

Deliberate, each a case with its reason in `tests/protocol.js`:

- Behind `Connection: close`, uWS sends the responses in front and closes. Node answers 400 to what follows.
- A bad request behind a pending one: uWS answers the one in front first, then 400. Node answers 400 alone while the
  response in front has not begun.
- HTTP/1.0 responses say their length; uWS keeps a 1.0 keep-alive connection whenever it knows the length; the
  app's Transfer-Encoding is left out for 1.0, where Node sends chunks.
- `HTTP/2.0` is refused, as before. Node takes it and closes.
- 431 between 16385 and about 16410 bytes of head (uWS counts all bytes).
- `GET *` and two Host headers are refused. Node takes them.
- HEAD says the Content-Length of the body it does not send.
- `Transfer-Encoding: xchunked`, `chunked, chunked`, `chunked, identity` and a second Transfer-Encoding are refused
  before the handler. Node answers from the handler, then refuses the body (or takes `chunked, chunked`).

Not changed here:

- An empty method or any token as method is taken (another task).
- DEL in a header value is taken, as is any byte above 127 in a chunk extension.
- Empty lines in front of a request: Node skips them, uWS waits for a request line.
- `res.close()` drops answers that are corked behind it in the same read, as on the base. Node has written them.
- `getBody()` still checks two Content-Lengths and the end of the codings. The parser now refuses such requests
  before any handler, so those checks no longer find anything. Its comment ("One that the parser refuses once the
  handler returned has no body") is out of date. Left as it is.

## uSockets

uSockets was upstream's and was not changed for this. Found on the way (the first two are fixed since, in a fork:
[usockets-fork.md](usockets-fork.md)):

- `read_more` in `loop.c` read on as long as a read filled the 512 KiB buffer, whatever the socket's poll said, and
  timers waited meanwhile. So a poll change alone could not stop reading, and 02 got its hard bound.
- A write that fell short polled for readable again, also on a socket that asked for writable only.
- The poll event constants are not public. `AsyncSocket.h` names its own.
- `on_end` closes a half-closed socket at once, so a client that sends its last request and shuts down its side gets
  no answer.
- Creating an `H3App` prints `Client Engine: <address>` to stdout (`quic.c`).

In uWS, also left as it is: `HttpResponse::maxRemainingBodyLength()` calls a parser method that does not exist. It
compiles only because no one calls it.

## Measurement notes

- The load generator is the Express benchmark's (`benchmark/express/load.c`) with one addition: the request file may
  hold N pipelined requests (N = 16 here), and a connection sends it again once all N are answered. Instructions are
  counted with `perf_event_open` on every thread of the server, user space only, and so are cycles. System calls
  are counted by wrapping libc's socket and poll functions in the server process.
- The per-item rows of both tables come from builds of each step of the series.
