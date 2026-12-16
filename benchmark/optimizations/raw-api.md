# The raw API: what it does with what it was not meant to get

The uWS API of the addon (`res`, `req`, `ws`, the app and the functions of the module) had nine reported defects. Some
put bytes on the wire that were no HTTP, some gave an application wrong answers, one let a request reach the handler
of another method. Calling every method with wrong counts and kinds of arguments, in every state, found many more
ways to end the process: a number where a function was expected, a getter that throws, a method taken off its
object, a context that is not one. This change fixes the defects and every crash the sweep found, in twelve patches,
a thirteenth with the tests of the API and a fourteenth with this text.

"The base" is the tree the measurements compare with (`a605ab3b`, submodule `c051727`), which has the ten items of
the HTTP/1.1 work. The patches apply in that order on it, each on top of the one before; the dependencies are named
in each section. The code is in the addon (`src/HttpResponseWrapper.h`, `src/HttpRequestWrapper.h`,
`src/WebSocketWrapper.h`, `src/AppWrapper.h`, `src/Utilities.h`, `src/addon.cpp`) and in the submodule's
`HttpResponse.h`, `HttpResponseData.h`, `HttpParser.h`, `ProxyParser.h` and `HttpRouter.h`. Tests: a new
`tests/api.js`, cases appended to `tests/protocol.js`, and unit tests in the submodule's `tests/`.

Machine: Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12, shared and loaded. Compilers: gcc 14.2
and clang 18. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## The defects

| # | patch | what the application saw on the base | now |
| --- | --- | --- | --- |
| 1 | 01-try-end-empty | `tryEnd('', 3)` ended the response: what came after was no HTTP | An empty chunk ends nothing |
| 2 | 02-lengths | `tryEnd('abc', undefined)` sent `Content-Length: 9223372036854775808`, `endWithoutBody(-1)` 18446744073709551615, `endWithoutBody(1.5)` 1 | A whole number from 0 to 2^53 − 1, else a RangeError; undefined is none |
| 3 | 03-head-text | CR and LF in a header value, a status or the protocol of an upgrade started a header of their own (response splitting) | Sent as spaces; a name that is no token is left out, with one warning |
| 4 | 04-get-method | `getMethod()` lower-cased the method in the request: `getCaseSensitiveMethod()` and the routes after a `use()` saw `post` | Lower-cased in a copy |
| 5 | 05-get-query | `getQuery('a')` decoded the query in place: `getQuery()`, `getFullUrl()` and `getQuery('a')` again gave other answers | Decoded in a copy |
| 6 | 06-empty-lines | A request after an empty line was never answered | Empty lines in front of the request line are skipped, as Node does |
| 7 | 07-removed-handler | After `any('/*', null)`, `POST /a` ran the handler of `GET /a` | A request reaches no handler of another method |
| 8 | 08-websocket-address | `ws.getRemoteAddressAsText()` was empty in `open`, and in every handler after it | The address of the connection |
| 9 | 09-content-length-zero | `Content-Length: 00` with the head in two packets: no answer | Gone on the base (its item 01); a unit test only |
| — | 10-arguments | The sweep: 929 calls of 25 892 ended the process on Node 26 (922 on 22, 915 on 24), 216 runs had sanitizer reports | None |
| — | 11-body-after-head | A header written after the body began went into the body; a body longer than its Content-Length was sent whole | Nothing of the head after the body; the body as long as its head says |
| — | 12-parser-details | Any byte above 32 was a method, and none too; DEL was taken in a header value | Refused (400), as Node does |

Each defect has a case in `tests/api.js` that fails on the base: 53 of its 184 checks fail there, on Node 22, 24 and
26; with the change all 203 pass (122 under Bun, see "Bun").

## 01: tryEnd with an empty chunk

`tryEnd('', 3)` returned `[true, true]` and the response was done: the end of `internalEnd` took an empty chunk for
a response without a body, as `endWithoutBody` makes one. The `tryEnd('abc', 3)` that followed wrote its bytes after
the end of the response, where the client reads the start of the next one. The same happened where the application
wrote its own Content-Length. Now an empty chunk ends the response only for `end()` and `endWithoutBody()`, not for
`tryEnd()`, whose total is still to come (`HttpResponse::internalEnd`).

Test: `tests/api.js` (the return values and the body), the unit test `/try-end-empty` in `HttpResponse.cpp`.

## 02: lengths and other numbers

A length was read with `(size_t) NumberValue()`: undefined and NaN became 2^63, −1 became 2^64 − 1, 1.5 became 1,
Infinity 0, and what does not convert (a BigInt, a Symbol, a `valueOf` that throws) ended the process
(`ToChecked`). Now `toLength()` (`src/Utilities.h`) takes a whole number from 0 to 2^53 − 1, anything else throws a
RangeError, and what does not convert throws its own TypeError. For `tryEnd`, an undefined total is 0 (the chunk is
the whole body); for `endWithoutBody`, undefined writes no Content-Length, as before. The number is read before
anything else, as its `valueOf` may end the response.

Every other place where a JavaScript number becomes a length, an offset, a status, a timeout or a count was checked:

- `collectBody(maxSize)`: below 0 or NaN throws a RangeError; Infinity is no limit.
- `ws()`: the numbers of the behavior whose getter or conversion throws made the process end; now `ws()` throws that,
  with nothing registered. An `idleTimeout` other than 0 or 8 to 960 ended the process inside uWS; now a RangeError.
- `ws.end(code)`: a code that a close frame may not carry (below 1000, 1004 to 1006, 1015 to 2999, from 5000) was
  put in the frame; now it is left out, as uWS leaves out 1005 and 1006.
- `getParameter(index)`: an index above 65535 wrapped around to another parameter; now it has none.
- `arm`/`clearTimeout` of the module took the bits of any value as a number; `setInteger`/`incInteger` read their
  value after taking a view of the key, which the value's `valueOf` may change; `listen` with a port whose
  conversion throws ended the process.

The check is in the wrapper, before `tryEnd` and `endWithoutBody` branch (a response without a body for HEAD, 1xx,
204 and 304; the application's own Content-Length or Transfer-Encoding), so it holds in every branch.

Test: `tests/api.js` (Content-Length on the wire for each kind of length, the errors; the empty chunk and the
lengths again with the application's own Content-Length, its own Transfer-Encoding, HEAD and 204), the child checks.

## 03: the text of a head

`writeHeader('X', 'a\r\nInjected: 1')` sent two headers, and the same text in a status or in the protocol of an
upgrade did the same. Node refuses such a value with an error; the Bun adapter sends CR and LF as spaces. The addon
now sends CR, LF and NUL as spaces in a header value (`writeHeader`), a status (`writeStatus`, the status of
`respond`/`writeHead`) and the protocol of `upgrade()`, and leaves out a header whose name is no token (RFC 9110
5.1), with one warning on the first. A status must begin with three digits from 100, alone or before a space and the
reason ("200 OK"): anything else would be no status line, and throws a RangeError. `writeInterim` takes 1xx other
than 101 (101 is `upgrade()`'s).

`writeHeader` of the base notes the framing an application writes itself (`Content-Length`, `Transfer-Encoding`).
The check comes before it: a name that is refused never reaches the library and says nothing of the framing; a value
that has spaces for its line breaks keeps the name it had. The lines that `respond` and `writeHead` take are written
as they are given: their caller formats them (the Express layer checks names and values the way Node does), and
checking them again would cost each response of that path. `docs/index.d.ts` says so.

Cost: the check is per header, a token table for the name (4 bytes a step) and 8 bytes a step for CR, LF and NUL in
the value. 467 instructions for the five headers of the "five" scenario below (13 to 36 bytes each), measured alone;
the first version, a byte at a time, took 628.

Test: `tests/api.js` (values, names, statuses, the framing of names with CR in them).

## 04 and 05: the request accessors

`getMethod()` lower-cased the method where the request holds it. `getCaseSensitiveMethod()` gave `post` after it,
and a route registered for `POST` behind a `use()` that had read the method was not found. `getQuery('a')` decoded
the value inside the query: `getQuery()` and `getFullUrl()` gave the decoded text after it, and a second
`getQuery('a')` decoded it again (`%2525` became `%25`, then `%`). Both now work on a copy in the wrapper
(`req_getMethod`, `req_getQuery`): a query of up to 1 KiB is copied on the stack. The accessors give, in any order
and called twice, what they give when called first: 11 orders in `tests/api.js`.

## 06: empty lines before the request line

RFC 9112 2.2: a server should skip at least one empty line in front of a request line, and Node does. The base
waited: the PROXY parser, which the addon is built with, took `\r\n\r\n` for the start of the signature of PROXY v2
and waited for its other 8 bytes, and the HTTP parser had no rule for empty lines. Now `getHeaders()` skips CR LF
pairs at the start, where the fence of the post-padded buffer ends a run of them; the PROXY parser compares as many
bytes of its signature as it has and says "not PROXY" at the first that differs. The change is three lines at the
very start of the parse and one in the PROXY parser.

Test: unit tests (empty lines at every cut, an empty line between two requests, the PROXY parser on texts of HTTP
and on the start of its signature), two cases in `tests/protocol.js` (byte for byte as `node:http`), `tests/api.js`.

## 07: a removed handler

`any('/*', null)` removes the handlers of the `*` tree, and the router then culls the tree. Its fallback took the
last tree for that of `*` whenever it was not the tree of early handlers: with `*` gone, the last was the tree of
another method, and `POST /a` ran the handler of `GET /a`. The fallback now runs only the `*` tree
(`HttpRouter::route`). What else removing leaves behind was looked at for every method: removing `PUT` leaves `GET`
and the reverse, and a method without routes reaches nothing. `ws()` routes are `GET` routes of their own priority:
on the base, after `any('/*', null)`, a `POST` with a WebSocket key to the pattern of a `ws()` ran its upgrade
handler, and a `PUT` the handler of `get()`; now neither reaches a handler, as for any method without routes, and
`GET` reaches both as before. A handler that adds or removes routes while the router walks to it changed the tree
under that walk; such changes now wait until the walk returns (`remove` then returns false, as nothing is removed
yet).

Test: unit tests `testRemoved` and `testChangesWhileRouting` in `HttpRouter.cpp`; `tests/api.js` (`POST /a` after
`any('/*', null)`, `PUT` and `GET` after it, `getMethod()` in a `use()`).

## 08: the address of a WebSocket

The addon is built with `UWS_REMOTE_ADDRESS_USERSPACE`: the remote address is read once when the socket opens and
kept in the socket's data. `upgrade()` destroys the data of the HTTP response and builds that of the WebSocket in
its place, so the address was lost, and `ws.getRemoteAddress()` and `getRemoteAddressAsText()` were empty from
`open` on. The define came with upstream uWebSockets.js in March 2026 (on, off two weeks later, on again in April),
before this fork began: every build of the fork has had the defect. A build of the base without the define answers
as this change does. `upgrade()` now carries the address over to the WebSocket.

The accessors of `res` and `ws` were compared on a listen on IPv4, on IPv6, and on both with an IPv4 client:
`127.0.0.1` and `7f000001`; `0000:0000:0000:0000:0000:0000:0000:0001`; and
`0000:0000:0000:0000:0000:ffff:7f00:0001` for an IPv4 client of a dual-stack listen, the same on `res` and on `ws`.
With PROXY v2, the proxied accessors of `res` give the address the proxy sent (IPv4 and IPv6). A WebSocket has no
proxied accessors.

Test: `tests/api.js` (the text and the bytes in `open`, against those of `res` in `upgrade`), the unit test
`WebSocketAddress.cpp`, built with the define as the addon is; it fails on the base.

## 09: Content-Length 00 in two packets

The security review's R9. It no longer happens on the base: it is the defect of the base's item 01 ("Content-Length:
0 whose head came in two reads was never answered"), and `00` is the same zero. The patch adds only the unit test
(`Content-Length: 0` and `00`, the head cut at every byte), which passes on the base.

## 10: the sweep

What was called: every method of `res` (in the handler, in `cork`, after the response ended, after an abort), of
`req` (in the handler and after it returned), of `ws` (in `open`, `message`, `cork`, after `close`), of the app (all
of them, `listen`, `ws`, `adoptSocket` and the descriptors among them) and the functions of the module
(`us_listen_socket_close`, `us_socket_local_port` with a number, a closed socket and an External that is no listen
socket, the timers, `setInteger`), and every method called on another object than its own. Each with no argument,
the right number and too many, and in every position each of: undefined, null, booleans, 0, −1, 1.5, NaN, ±Infinity,
2^53, 2^64, a BigInt, a Symbol, empty and long strings, strings with CR, LF and NUL and outside Latin-1, objects,
arrays, ArrayBuffers and views, functions, and objects whose `valueOf`, `toString` or getters throw or end the
response. Also `req.isAncient()` and `getHeaders()` with 150 headers. 25 892 calls in five groups, on Node 26 with
AddressSanitizer and UndefinedBehaviorSanitizer; a call that ended the process was recorded and the sweep went on
after it.

| group | calls | base: ended the process | base: runs with sanitizer reports | now |
| --- | --- | --- | --- | --- |
| `res` | 10 530 | 87 | 0 | 0 |
| `ws` (with `upgrade`) | 8 102 | 203 | 75 | 0 |
| app | 5 397 | 174 | 0 | 0 |
| `req` | 1 296 | 0 | 0 | 0 |
| other receivers | 567 | 465 | 141 | 0 |

On Node 22 and 24, release builds without the sanitizers, the base ended the process at 922 and 915 calls: the same
calls of `res` and of the app; of `ws` the same but for 14 and 12 calls of `upgrade()` with a key shorter than 24
bytes, which read past the key without ending a process that has no AddressSanitizer; of the other receivers each
version of V8 its own (472 and 463). The change ended it at none of the 25 892, on each of the three.

What ended the process on the base: a method on another object (V8's "internal field out of bounds", or a pointer
read from what is not one: 310 of them); a conversion that threw under `ToChecked` (184); `upgrade()` with a context
that is not one, a key of another length than 24 or user data that is no object (heap overflows and null contexts);
a handler that is no function (`onData`, `onAborted`, `onWritable`, `collectBody`, `cork`, the handlers of `ws()`,
`listen`), called later where nothing can catch it; `adoptSocket` on a descriptor that is no connected stream socket
(the event loop ends the process on it); `addChildAppDescriptor` with a number that is no descriptor; an option of
`SSLApp` whose getter throws; a declarative response with instructions that are not whole.

The fixes, each where the value is read: a `Signature` on every method of `res`, `req`, `ws` and the app (a
TypeError for another receiver, from V8); `notAFunction()` for handlers; `Maybe` in place of `ToChecked`; `upgrade()`
takes only a context the upgrade handler was given (a set of them per kind), a key of 24 bytes, and copies its user
data before anything is written; `adoptSocket` asks the descriptor its type (`getsockopt`); descriptors are taken
back only while they are those of a live app of the same kind; a declarative response is checked once when its
route is added, header values with CR, LF and NUL get spaces as in `writeHeader`; `forEach` stops when its callback
throws. Each throws a TypeError or a RangeError where the Bun adapter (`src/bun.js`) throws one, with the same
meaning.

What is left, as it needs a deliberately wrong call and gives only a wrong result: `endWithoutBody(n)` on a GET
announces a length and sends no body (the documented result, for HEAD); `tryEnd` with a chunk shorter than the total
leaves the response open until more comes or it times out.

`uWS.readFile` came with the base after the sweep; it is swept the same way, see "readFile".

## 11: the body after the head

Orders of calls that the API allows put bytes on the wire that were no HTTP:

- `write('foo')`, then `writeHeader('x-late', 'y')`: the header line went into the chunked body (`3\r\nfoo\r\nx-late:
  y\r\n…`), and so did `writeHeaderLines`.
- `tryEnd('ab', 10)`, then `write('cdefgh')`: a chunk of a chunked body after a head with a Content-Length.
- `tryEnd('abc', 1)`: `Content-Length: 1` and three bytes.
- `tryEnd` and `end` with more than the total: the body longer than its head said.
- `upgrade()` after `write()`: a 101 after the start of a body.

Now `HttpResponseData` keeps the Content-Length its head announced. After it, `tryEnd`, `write` and `end` write only
up to it, and an `end` that leaves the body short leaves the response open until it times out, so that a client sees
a short body and never the start of another response. Nothing of the head is written once the body has begun
(`writeHeader`, `writeHeaderLines`), and `upgrade()` then ends the response instead. A chunk longer than the total of
a first `tryEnd` is the whole body.

Test: `tests/api.js` (11 orders, each response read by a strict HTTP parser), the unit tests `/header-after-write`,
`/write-after-try-end` and `/try-end-longer`. Needs 01.

## 12: parser details

- The method is a token (RFC 9110 9.1). The base took any bytes above 32 up to the space, and none at all (`" /
  HTTP/1.1"`). Now a table of token bytes ends the method; an empty one is refused. Node refuses both; it also refuses
  a token it does not know as a method (`FOO`), which uWS takes, on purpose.
- DEL (127) is no field value byte (RFC 9110 5.5). The base took it; the three scans of field values (32 bytes, 16
  bytes and 8 bytes at a time) now stop at it, as at the other control bytes.
- `HttpRequest::getBody()` checked again what the parser now checks before the handler (two Content-Lengths, their
  digits); its comment said otherwise. The checks are gone, the comment says what holds.
- `HttpResponse::maxRemainingBodyLength()` called a method of `HttpResponseData` that does not exist. It compiled
  only because no one called it; it is removed.

Test: unit tests (methods `G(T`, none, DEL in a method and in a value, short and long; `M-SEARCH`, `X.Y~Z`, `get`
and obs-text at every cut; `getBody()`), four cases in `tests/protocol.js`.

## readFile

`uWS.readFile(path, maxSize, callback)` came with the base. It was swept on its own under both sanitizers: every
kind of value above in each of its three positions, no arguments to six, `new`, other receivers; a path with a NUL,
of 5 000 bytes and of 1 MiB, outside Latin-1, a lone surrogate; `maxSize` NaN, negative, −0, Infinity, a BigInt;
a directory, a FIFO, `/dev/null`, `/dev/zero`, `/proc/self/status`, a symlink loop, a file without permission, at
sizes around theirs; a file cut and grown while 3 000 reads run; callbacks that throw (200), that call `readFile`
again (2 000 in a chain, 2 047 in a tree); 50 000 calls at once; workers that end with reads in flight, by
`process.exit`, by an exception, by `terminate()` (also 16 at once) and on their own.

Nothing ended the process and neither sanitizer reported anything, on Node 26 with both and on Node 22 and 24
in release builds; each run made 57 694 calls. A wrong argument throws a TypeError, as the Bun adapter's does: a
path that is no string (86 calls) or has a NUL (6), a `maxSize` that is no number or below 0, NaN and BigInt included
(96), a callback that is no function (108), and `new`. Every other call called back once: none twice, none still
waiting at the end. The process had 18 descriptors open before the sweep and 18 after. A callback that throws is an
uncaught exception of the process, as for any callback in Node; the reads after it went on. The workers ended in each
of the ways above with reads in flight, and nothing called back into them after their end. A FIFO, `/dev/zero`,
`/dev/null` and a directory call back with their stat and no data, at once, without holding a thread; a file without
permission gives its stat when it is larger than `maxSize`, else EACCES from the open with its stat; a loop ELOOP, a
long path ENAMETOOLONG; a file cut while it is read gives what was there. All of it is what `docs/index.d.ts` says,
down to a file whose stat says 0 bytes, as those of `/proc` do, which reads as empty. No defect was found in
`src/FileReader.h`, so it has no patch.

The sanitizer build no longer loads with `src/FileReader.h`: UndefinedBehaviorSanitizer's check of dynamic types
(`vptr`) needs the type information of `node::AsyncResource`, which Node, built without it, does not have. The sweeps
on this base left out that one check; every other check of both sanitizers ran.

## A thread that ends while it serves

A worker thread can end while requests come to it: by `worker.terminate()`, by `process.exit()` in the thread, by an
exception there that nothing catches. Node.js then cuts the JavaScript that runs and calls none of that thread any
more: `node::MakeCallback` returns without calling. To µWS such a handler has returned without a response and without
an abort handler, which it takes for a mistake of the program and ends the process for, with `abort()`: all threads,
exit code 134, where Node.js alone ends the one thread and gives its `'exit'` and `'error'` events. It is old, and
upstream has it. With idle connections a thread already ended as it should (`express-server-lifecycle.md`).

Now the connection of such a request is closed, as all connections of the thread are a moment later. The addon
asks only when a handler has left a request in that state, which a program that works never does, so no request
pays for it: µWS tells the state (`HttpResponse::isUnanswered()`, the condition its own check had), and Node.js
tells whether it still calls into JavaScript. It has no function for that, but inside a callback scope
`MakeCallback` returns nothing when it may not call (`cannotCallJS()` in `src/Utilities.h`). A handler that returns
without either while its thread lives ends the process with the message it always had.

Measured with a server in one worker thread, 24 connections from a second thread that send as fast as they are
answered, and the main thread ending the server thread 30 to 120 ms later; in six kinds the server thread ends
itself on its 300th request or chunk (`process.exit()`, an exception in a handler, in `onData`, in a WebSocket
`message`, from `setImmediate`). Eighteen kinds: requests answered at once, after some 20 µs of work, from a promise;
bodies of 64 kB; responses of 4 MB with `onWritable`; WebSocket echo and publish; and with the Express layer
`res.json()`, an async handler, `express.json()`, a Buffer of 4 MB and `res.sendFile()`.

| kinds of 18 that ended the process | Node 22 | Node 24 | Node 26 |
| --- | ---: | ---: | ---: |
| before, 12 rounds a kind | 15 | 14 | 15 |
| now, 40 rounds a kind | 0 | 0 | 0 |

Before, each of those ended the process within nine rounds, most in the first or second; the three that did not are
the WebSocket kinds, where no request handler is called after the upgrades (and on Node 24 the 4 MB responses, by
chance). Now a thread that threw gives its `'error'` event, 40 of 40 in each of the four kinds that throw.

Tests: a case in `tests/api.js` (a handler cut by `terminate()`, one that calls `process.exit(3)`, one that throws,
each with a second request in the same packet: `1 3 thrown 1`), and one in `tests/express/lifecycle.js` for the
layer, which gives what Express on node:http gives. Both end with SIGABRT on the build before.

## Evidence

### `tests/api.js`

New. A plain script with one summary line, a non-zero exit when a check fails. Requests are written byte for byte
and the responses read by a strict HTTP parser, so that a byte too many fails. Calls that used to end the process
run in a child process each. It runs on Node 22, 24 and 26 and under Bun.

| | Node 22 | Node 24 | Node 26 | Bun |
| --- | --- | --- | --- | --- |
| base | 53 of 184 failed | 53 of 184 failed | 53 of 184 failed | — |
| this change | 203 passed | 203 passed | 203 passed | 122 passed |

(The base stops 19 checks earlier: the calls that end the process there.)

### Suites

The suites of the tree on the base and with the change, test for test:

| suite | Node 22 | Node 24 | Node 26 | Bun |
| --- | --- | --- | --- | --- |
| smoke, strings, yield, engines, esm, json, request, respond | the same | the same | the same | the same |
| `tests/protocol.js` | 98 → 105 cases, 0 failed | the same | the same | 68 → 71 checked, 0 failed |
| `tests/readfile.js` | passes on both | passes on both | passes on both | passes on both |
| unit tests (submodule) | — | — | all pass (gcc, AddressSanitizer) | — |
| Express 5.3.0's suite | 1259 of 1261 on both | 1259 of 1261 on both | 1259 of 1261 on both | 1245 of 1261 on both |

The seven cases added to `tests/protocol.js`: six give the bytes `node:http` gives; `FOO` is answered where Node
refuses it, on purpose. Under Bun, four are left out, as Bun.serve answers them otherwise (400 for empty lines, DEL
taken). The Express tests that fail fail on the base too, the same tests: two of cookie sessions everywhere, and under Bun
fourteen more.

The unit tests of the change fail on the base at their first new check: `HttpParser.cpp` (empty lines),
`HttpRouter.cpp` (`testRemoved`), `HttpResponse.cpp` (`/try-end-empty`) and `WebSocketAddress.cpp`; with the change
every unit test passes, the old ones as before.

Builds: gcc 14 and clang 18, release, for Node 22, 24 and 26, all six without warnings of the change's code.

## Cost

### Per request, end to end

The Node 26 addon, release build with gcc, base against this change, the same process each: two servers on one
reserved core, the load generator of the Express benchmark on another core and its sibling, 100 connections, 7
rounds of 1 s warm-up and 3 s measured, the order turning each round. Median [min–max].

| scenario | | requests/s | CPU µs per request | instructions per request |
| --- | --- | --- | --- | --- |
| hello | base | 113 399 [107 550–119 777] | 8.818 [8.348–9.266] | 6 036 [6 034–6 037] |
| hello | change | 112 004 [102 778–113 429] | 8.898 [8.815–9.729] | 6 152 [6 150–6 154] |
| five | base | 105 296 [102 578–107 204] | 9.496 [9.358–9.681] | 10 698 [10 696–10 700] |
| five | change | 102 424 [100 066–105 809] | 9.729 [9.450–10.026] | 11 320 [11 318–11 321] |
| read | base | 101 065 [95 642–102 716] | 9.861 [9.735–10.455] | 8 670 [8 665–8 671] |
| read | change | 104 625 [102 257–105 742] | 9.557 [9.425–9.811] | 8 865 [8 861–8 870] |

Instructions per request do not vary between rounds, and two earlier runs (the same code but for the flag of the
header warning, which is off these paths) counted the same: +116, +621 and +198. CPU time per request, change
against base, in the three runs: hello +0.9%, +0.7%, −1.7%; five +2.5%, +0.7%, +4.1%; read −3.1%, +0.2%, −7.4%.
For hello and read that is noise. Only five, the scenario of the header check, is above the base in every run: about
0.1 to 0.4 µs for a response with five headers.

Where the instructions go: the header check, 467 of the 622 of five. The parser, 48 in each request measured alone
(7 for empty lines, 42 for DEL in six values, −1 for the method's table) and about 70 end to end (the parser
changes alone added 102 before the method had its table, which saves 32). The copies of the method and the query,
most of the 80 that read adds to hello. The rest, about 45 in each request, is the router's walk counter, the
length `internalEnd` keeps and the checks of the response's state. Every request pays the +116: 1.9% of the
instructions of the smallest response, below what CPU time can show here.

hello: `res.end('Hello World!')`. five: five `writeHeader` and `end`. read: `getMethod()`, `getQuery('page')` and
three `getHeader()`, then `end`. The request is a browser's (six headers, 330 bytes).

### Each check

| check | where | instructions | measured |
| --- | --- | --- | --- |
| header name and value | `writeHeader` | about 93 per header (467 for the five of "five") | alone, per call |
| status | `writeStatus`, `respond`, `writeHead` | 3 digits, then the scan of a value | not alone |
| empty lines | parser, once per request | 7 | the parser alone |
| method token | parser, per byte of the method | −1 (a table, as cheap as the base's `> 32`) | the parser alone |
| DEL in a value | parser, per 32 bytes of a value | 42 for the six headers of the browser request, 57 for seven | the parser alone |
| `Signature` | V8, per call of a method | none: the build without it ran 6, 25 and 31 more per request (hello, five, read) | end to end |
| route walk (pending changes) | router, per request | a counter up and down, and a test of an empty list | not alone |
| body length after the head | `internalEnd`, per end | a flag, a store, two tests | not alone |
| lengths | `tryEnd`, `endWithoutBody` | one conversion, as before, and a range test | not alone |
| copies of the method and query | `getMethod()`, `getQuery(key)` | a copy of the method; a copy of the query | not alone |

"The parser alone": `consumePostPadded` on the browser request, the base's parser and each change in separate
binaries (`-O3 -march=x86-64-v3`), user-space instructions with `perf_event_open`; they do not vary between runs.

### Express

The Express layer (`uws-express` of the Express benchmark), its text and headers scenarios, base against this
change: a fresh server for each build in each of 7 rounds, 2 s warm-up and 3 s measured. Median [min–max].

| scenario | | requests/s | CPU µs per request | instructions per request |
| --- | --- | --- | --- | --- |
| text | base | 38 137 [35 356–42 579] | 26.305 [23.561–28.188] | 33 621 [33 561–33 823] |
| text | change | 39 264 [36 392–41 390] | 25.466 [24.239–27.477] | 33 742 [33 625–33 892] |
| headers | base | 32 441 [28 499–34 733] | 30.720 [28.789–35.084] | 49 917 [49 846–50 420] |
| headers | change | 31 874 [30 750–33 921] | 31.371 [29.476–32.516] | 50 177 [50 017–50 443] |

Noise: each build lies inside the other's spread. What the JIT makes of the layer differs from process to process,
by up to 600 instructions and 15% of CPU time per request. Two runs with one server per build for all rounds put
the change 1.6% to 10% above the base in CPU time with the same instructions (±150); the fresh servers do not repeat
it. The layer writes its head with `writeHead` lines, which are not checked; it pays the +116 of every request,
0.35% of its instructions.

## Left out

- `respond`/`writeHead` lines are not checked: their caller formats them, and the Express layer checks names and
  values as Node does. Said in `docs/index.d.ts`.
- `endWithoutBody(n)` on a GET says a length and sends no body: what it is for (HEAD), documented.
- A `tryEnd` whose chunks stay short of the total leaves the response open until it times out.
- An application that writes its own `Content-Length` and `Transfer-Encoding` gets both sent, as on the base (its
  item 07 lets the application's framing stand).
- Headers written before `upgrade()` give the 101 no other status: a WebSocket answer is always 101.
- A WebSocket has no proxied address accessors; `res` has them.
- IPv6 addresses are written in full (eight groups of four digits), not in the short form Node writes.
- The method `FOO` (a token Node does not know) is taken.
- `HttpParser::areIdentical()` is no longer called by `getBody()`; it is left, as other code may call it.

## Bun

`src/bun.js` is the adapter's, not changed here. Where the addon now throws, the adapter mostly already did; the
differences that remain are listed with the change as a suggestion for it: `writeStatus` and `writeInterim` take any
status, `endWithoutBody` and `tryEnd` take any length, `onWritable`, `onAborted`, `onData` and `collectBody` take a
handler that is no function, and `ws.end` sends any code. `tests/api.js` leaves out under Bun what the adapter does
not have (`getRemoteAddress` in binary, the child checks of the addon) and the empty lines, which Bun.serve answers
with 400.

## Measurement notes

- The sweep ran each group in a process of its own; after a call that ended the process, it resumed with the next
  call. A run is counted once per sanitizer report kind it printed.
- The A/B servers are the same script on both builds; instructions are counted on every thread of the server, user
  space only.
- The raw scenarios keep one server per build for all rounds: their instructions do not vary from process to
  process. The Express scenarios start a fresh server per build and round, as above.
