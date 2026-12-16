# Express layer: the server's 'upgrade' event and its 'request' listeners (`express-upgrade`)

Area: what takes a connection over, or the place of the application, on the server that `app.listen()` returns:
`ws`, `socket.io`, `express-ws`, `http-proxy` and `http-proxy-middleware` with `ws: true`, `sockjs`,
`faye-websocket`, `graphql-ws` (over `ws`). Changed: `uWebSockets/src/RawSocket.h` (new) with its hooks in `App.h`,
`HttpContext.h`, `HttpContextData.h`, `HttpParser.h`, `HttpResponse.h`, `AsyncSocket.h` and `AsyncSocketData.h`;
`src/RawSocketWrapper.h` (new), `src/HttpResponseWrapper.h` (`res.upgradeRaw()`), `src/AppWrapper.h` (the third
argument of `any()`), `src/addon.cpp`; `src/express/upgrade.js` (new), `server.js`, `net-listener.js`,
`uws-listener.js` and `http.js` there; `docs/index.d.ts`. Tests: `tests/raw.js`, `tests/express/upgrade-tls.js`,
`upgrade-random.js` and `socket-io.js`, cases in `lifecycle.js` and `cluster.js`, 30 scenarios in
`tests/express/compat/scenarios` (`upgrade/` and two of `api/server-*`), three type tests.

Engines: Node 26.15, 24.23 and 22.23; Bun 1.4.5 for what does not need the event. gcc 14.2 release builds, clang 18
and AddressSanitizer with UndefinedBehaviorSanitizer for Node 26.

**As merged.** This was made on `c1aa8cc5` with the second pass, and then brought onto `43cb3bb6` (submodule
`441857a`), which has the flow control of the core ([flow-control.md](flow-control.md)), files sent by the kernel
([express-sendfile.md](express-sendfile.md)), the server as a `net.Server`
([express-server-lifecycle.md](express-server-lifecycle.md)), the applications on a server of node:http
([express-node-http.md](express-node-http.md)) and the third pass ([express-third-pass.md](express-third-pass.md)), and
onto the fixes after it that make the application a listener of 'request' and emit 'connection'. The text describes it
as it is there, and the cost, the message rates and the results are of that tree. Only "before" in the first table is
`c1aa8cc5`.

## In short

| | before | now |
| --- | --- | --- |
| a request that asks for an upgrade, the server has an 'upgrade' listener | the application got it: Express's 404 | the listener gets `(req, socket, head)`, under node:http's conditions, over TCP and TLS |
| `ws`, `express-ws`, `http-proxy`, `sockjs`, `faye-websocket` on the server | the handshake got that 404 | as on node:http |
| `socket.io` on the server | the first request ended the process (`ERR_HTTP_HEADERS_SENT`: application and engine.io both answered) | polling, WebSocket and the change from one to the other |
| the application in `server.listeners('request')` | not there, could not be taken out | the first listener, as with node:http |
| instructions of a plain request, Node 26 | `text` 21,319, `params` 24,658 ¹ | 21,337 and 24,718, with an 'upgrade' listener 21,340 and 24,690: no more than the rounds of one package differ |
| a 26-byte message through `ws` | | as many per second as `ws` on node:http: 61,904 against 59,767, and the spreads overlap |

¹ On the tree this was merged onto, see "What it costs".

Nothing of it runs for a request that is no upgrade, except one look at the parser's bloom filter in C++ and the
comparison that finds the application to be the only listener of 'request'.

## For users

`ws`, `socket.io` and everything else that listens for 'upgrade' on a server of Node work on the server that
`app.listen()` returns, also over TLS (`app.listen(uWS.SSLApp({ … }), port)`):

```js
const server = app.listen(3000);
const wss = new WebSocketServer({ server });   // ws; or noServer with wss.handleUpgrade() in an 'upgrade' listener
const io = new Server(server);                 // or socket.io
```

`http.createServer(app)`, with which the documentation of many libraries begins, works as well. There the requests and
the event are those of node:http, at its cost ([express-node-http.md](express-node-http.md)). Under Bun it is the only
way to have the event.

The WebSockets of uWS do the same work for less, and socket.io can use them: it knows uWS apps itself, and
`app.listen()` takes the uWS app that the application is to share.

```js
const uwsApp = uWS.App();
io.attachApp(uwsApp);                          // before app.listen()
app.listen(uwsApp, 3000);
```

| 100 connections, one 26-byte message on its way on each, Node 26 | messages/s | server CPU µs/message |
| --- | ---: | ---: |
| `ws` on node:http | 59,767 (56,095–62,423) | 16.7 (16.0–17.8) |
| `ws` on `app.listen()` | 61,904 (55,746–66,308) | 16.1 (14.9–17.9) |
| WebSockets of uWS (`uWS.App().ws()`) | 95,502 (90,213–100,741) ¹ | 10.0 (9.6–10.4) |
| `socket.io` on node:http | 26,152 (24,943–27,248) | 38.1 (36.7–40.1) |
| `socket.io`, `new Server(server)` on `app.listen()` | 28,418 (25,628–30,065) | 35.1 (33.3–39.0) |
| `socket.io`, `io.attachApp(uwsApp)` | 40,103 (35,696–42,032) | 24.9 (23.8–27.9) |

¹ Nearly the limit of the generator: the server was busy for 96 % of the time here, and all of it in the others.

So `new Server(server)` is what an existing application has and needs no change; `io.attachApp(uwsApp)` carries
about 40 % more messages. Both work on Node 22, 24 and 26; under Bun the second and `uWS.App().ws()` do, as the server
of `app.listen()` has no 'upgrade' event there (see "What is left").

What differs from node:http, for a listener of 'upgrade':

- `socket` is a `net.Socket` by `instanceof` (a `tls.TLSSocket` over TLS) and by its methods and events, but not
  Node's own: `resetAndDestroy()` closes in order, `ref()` and `unref()` do nothing, and `setKeepAlive()` takes no
  interval and no count. Over TLS it has the certificate of the client (`authorized`, `getPeerCertificate()`), as
  `req.socket` of any request; the cipher, the protocol, `servername` and `alpnProtocol` cannot be asked for.
- A client that sends `Expect: 100-continue` with its request gets the `100 Continue` first.

What does not differ, and is easily forgotten: `server.close()` leaves the upgraded connections open and calls back
after the last of them. `io.close()` ends its own; those of `ws` are for the program to end (`wss.clients`).
`stoppable`, `http-terminator` and `@godaddy/terminus` end them with the server.

## What Node does

Found by probes on 22.23, 24.23 and 26.15 and in `lib/_http_server.js` of each, not from the documentation.

- **When.** A request asks for an upgrade if one of its `Connection` fields has the token `upgrade` (whole, in any
  case) and there is an `Upgrade` field that is not empty; any method, HTTP/1.0 as well. `CONNECT` has an event of
  its own.
- **Who gets it.** `server.shouldUpgradeCallback(req)`, there on all three, is asked for each: by default whether
  'upgrade' has a listener. False: the request goes to the application as any other. True without a listener: the
  connection is destroyed. If it throws, the exception is uncaught and the connection stays open.
- **What `head` is.** On 22 and 24 everything that came behind the head of the request, a body included. 26 reads a
  body that the request announces into `req` first. The layer did as 22 and 24 on every version at first, and does as the
  version it runs on since [protocol-edges.md](protocol-edges.md).
- **Before it** comes 'connection' with the same socket, over TLS 'secureConnection'.
- **Afterwards** the connection has no parser and no timeout of HTTP; `server.timeout` is still its idle timeout,
  which only emits 'timeout'. `closeAllConnections()` leaves it open, `server.close()` waits for it with 'close',
  and `getConnections()` counts it. A listener that does nothing leaves the connection open, silent, until the
  client goes.
- **The socket** is open on both sides when the event comes. Over TCP it has `allowHalfOpen`: the end of the client
  emits 'end', and the listener may still write. Over TLS it has not: Node then ends its own side.

## What changed

### 1. A raw mode in the core: `res.upgradeRaw(behavior)`

`HttpResponse::upgradeRaw()` moves the connection from the HTTP context into a socket context of its own, as the
upgrade to a WebSocket does (`us_socket_context_adopt_socket`), and it is a `RawSocket` from then on: handlers
`open(socket, head)`, `data`, `drain`, `end` and `close(socket, failed)`, methods `write()`, `end()`, `close()`,
`pause()`, `resume()`, the socket options and the addresses. It is public in the addon, with types and
documentation, since the layer is one use of it and a protocol of one's own is another.

- **The rest of the read is the head.** The parser stops behind the request whose handler upgraded, as it did for
  WebSockets, and now also says how much it did not parse when the request began in an earlier read. `open` gets
  those bytes after the handler returned. An upgrade later than that (`res.onAborted()`, then `upgradeRaw()` from a
  timer) gets what the core held back meanwhile.
- **Writes are not copied.** `write()` gives the kernel what it takes and returns how much that was; the rest stays
  with the caller, which goes on at `drain`. So a message of several MB lies in the memory of its Buffer alone, and
  the backpressure the application sees is the one of the connection.
- **Reading stops as everywhere in the core** ([flow-control.md](flow-control.md)). `pause()` is the reason `PAUSE` of
  that socket, the end of the client has one of its own (`ENDED`), and `changePoll()`, the one place that says what to
  poll for, serves a raw socket too. So a write that does not go out whole does not undo a pause, and a client that
  sends as fast as it can is not read through one. A pause of the request (`res.pause()`) ends with the upgrade.
- **TLS has its own reading.** uSockets reads TLS the way HTTP needs it: a `close_notify` closes the connection,
  without what came before it in the same read and with what is still to be sent, and nothing is read any more once
  ours was sent. A raw socket ends each direction on its own, so it has a BIO of its own on the same `SSL`, over the
  public functions of uSockets. That is the one part of this that repeats something uSockets has. A long read is given
  to TLS in two parts: when a request in the first one upgrades its connection, the second goes to the raw socket.
- **A record that was begun.** TLS cannot take back a record it has begun to send. `write()` gives `SSL_write` one
  record's worth (16 kB) at a time, and the core keeps one that did not leave whole: the count returned is exact,
  and other data may follow.
- **A client that is gone.** uSockets takes a failed send for a full connection, whatever the reason, and such a
  connection polls as writable for ever. A raw socket asks the system before it goes on ("is this connection still
  there?": an empty `send()`, on Windows a `recv()` with `MSG_PEEK`), only when the connection becomes writable
  after a write that failed, or when the end could not be sent.

### 2. Finding the request: `app.any(pattern, handler, upgradeHandler)`

The catch-all route of the layer has a second handler for requests that ask for an upgrade. The condition is decided
in C++ (`HttpRequest::isUpgrade()`): the parser's bloom filter says for nearly every request that there is no
`Upgrade` field, and the ordinary handler is called as before. The layer's `_serve()` has no branch for it, and
`src/express/upgrade.js` is loaded with the first such request.

### 3. The socket: `src/express/upgrade.js`

A `stream.Duplex` from `node:stream`, whose prototype inherits from `net.Socket.prototype` (or
`tls.TLSSocket.prototype`): the stream machinery that the libraries read (`_readableState`, `_writableState`,
`writableNeedDrain`, `cork()`) is Node's own, and so are the parts of `net.Socket` that ask `_getpeername()` and
`_getsockname()`. What touches a handle is replaced. `push()` that returns false stops reading, `_read()` goes on;
`_write()` and `_writev()` give uWS what they have and keep the rest for `drain`.

It is the socket that 'connection' gave when the connection opened, and that the requests before this one had, made an
upgraded one in place ([express-connection.md](express-connection.md)). So what ends a server by its connections, as
`stoppable` and `http-terminator` do, has the upgraded ones too. Without it those packages left them open, and 'close'
never came.

### 4. The application is a listener of 'request'

`server.on('request', app)` in the constructor, as `http.createServer(app)` does. `_serve()` calls the application
directly when it is the only listener (one comparison) and emits otherwise. Nobody listening leaves the request
unanswered and the connection open, as with Node. The ecosystem sweep brought the same to the tree at the same time, for
`@godaddy/terminus`, and sees to the answers of a server that closes as well. The tree has that one; the scenarios that
take the application out, and put listeners before and behind it, are from here.

### 5. `close()`, the number of connections, and the end of a thread

uWS tells `filter()` of a connection that opens and of an HTTP connection that closes, not of one that has left HTTP.
So an upgraded connection counts itself down when it closes, by the same `_connection(…, -1)` as the others.
`server.close()`, `maxConnections` and a worker of node:cluster that is disconnected go by this one count. On an app the
caller gave the server asks uWS for the number of its connections, and adds the upgraded ones. `closeAllConnections()`,
`closeIdleConnections()` and what ends the idle connections of a server that closes ask uWS for its HTTP connections:
the upgraded ones are none of them and stay open, as with node:http.

On Windows `close()` ends all connections once no request is in flight. The upgraded ones stay there too, and 'close'
comes after the last of them.

A thread that ends closes its raw sockets with its apps: Node ends the whole process over a handle that is open then.

## What it costs

The scenarios `text`, `params` and `json` of `benchmark/express`, 100 connections, server and generator on cores of
their own. "Before" is the tree this was merged onto, untouched; it is there twice, so the first two columns are the
noise. "Listener" is the new package with an 'upgrade' listener on the server. The servers were started anew for each of
the 12 rounds of 3 s, after 3 s of warm-up, the order turning. Instructions in user space per request, median (min–max):

| | before | before, again | now | now, with a listener |
| --- | ---: | ---: | ---: | ---: |
| text, Node 26 | 21,319 (21,263–21,364) | 21,309 (21,287–21,392) | 21,337 (21,313–21,435) | 21,340 (21,281–21,412) |
| params, Node 26 | 24,658 (24,608–24,772) | 24,667 (24,586–24,754) | 24,718 (24,602–24,760) | 24,690 (24,639–24,851) |
| json, Node 26 | 24,800 (24,756–24,896) | 24,826 (24,715–24,908) | 24,805 (24,744–24,984) | 24,845 (24,767–24,916) |
| text, Node 24 | 22,349 (22,226–22,724) | 22,732 (22,296–22,809) | 22,546 (22,151–22,886) | 22,302 (22,252–22,398) |
| params, Node 24 | 26,711 (26,570–27,212) | 27,125 (26,811–27,317) | 27,121 (26,440–27,246) | 26,824 (26,560–27,244) |
| json, Node 24 | 28,512 (28,166–28,975) | 28,811 (28,636–28,910) | 28,773 (28,433–28,924) | 28,346 (28,181–28,824) |
| text, Node 22 | 23,991 (23,857–24,159) | 23,987 (23,762–24,064) | 23,982 (23,740–24,074) | 23,974 (23,684–24,049) |
| params, Node 22 | 28,307 (28,110–28,373) | 28,317 (28,020–28,422) | 28,295 (27,983–28,405) | 28,256 (28,039–28,464) |
| json, Node 22 | 29,884 (29,694–30,140) | 29,935 (29,866–29,992) | 29,918 (29,802–30,060) | 29,927 (29,853–30,060) |

The CPU time of the server, kernel included, in µs per request, the same way:

| | before | before, again | now | now, with a listener |
| --- | ---: | ---: | ---: | ---: |
| text, Node 26 | 18.9 (18.1–25.8) | 19.3 (17.1–21.8) | 18.7 (17.2–20.1) | 19.4 (16.6–23.8) |
| params, Node 26 | 21.4 (20.2–23.7) | 22.7 (20.4–25.0) | 22.0 (19.4–25.0) | 22.5 (19.8–23.8) |
| json, Node 26 | 21.9 (20.6–24.1) | 21.9 (20.5–24.4) | 21.6 (20.9–23.0) | 21.8 (19.5–23.2) |
| text, Node 24 | 19.6 (17.5–22.0) | 18.4 (17.3–20.5) | 18.9 (18.2–22.3) | 18.8 (17.6–21.5) |
| params, Node 24 | 23.3 (22.5–27.0) | 23.6 (22.2–32.8) | 23.4 (22.5–40.0) | 23.7 (20.6–38.6) |
| json, Node 24 | 23.9 (21.5–26.5) | 23.1 (22.2–24.8) | 22.2 (21.6–24.7) | 22.7 (21.6–24.4) |
| text, Node 22 | 21.2 (19.6–26.3) | 21.5 (19.3–23.6) | 21.7 (20.3–23.9) | 21.2 (19.8–24.4) |
| params, Node 22 | 24.7 (22.0–28.1) | 23.5 (22.6–25.0) | 24.2 (23.2–27.0) | 24.4 (23.2–28.7) |
| json, Node 22 | 23.7 (23.0–26.4) | 23.3 (22.3–27.4) | 24.3 (22.4–27.4) | 24.6 (23.1–27.8) |

Neither has an order among the subjects: on Node 24 the baseline differs from itself by more than from the new package.
The raw API, the same answer by hand on uWS without a third argument, is steadier (7 rounds within 4 instructions): for
`text` 6,960 → 6,955 on Node 26, 7,502 → 7,527 on Node 24, 7,576 → 7,585 on Node 22.

`run.js` by itself starts each server once and measures it 7 times. Its instructions say the same (Node 26: `text`
22,261 and 22,536 before, 22,609 now; `params` 25,473 and 25,985 before, 26,063 now). Its CPU time need not: a process
keeps the memory it happened to get, and in one such run both new servers on Node 26 took 22 µs per `text` request in
every round and both old ones 18. With new processes that was gone.

Message rates are in the table above. `ws` is the same JavaScript on both servers; what differs is the socket under
it.

## Behaviour, and how it was shown

- **Against Express on node:http**, the harness of `tests/express/compat`: 28 scenarios in `upgrade/` (the raw echo;
  the conditions, 22 requests; `head` in one read and in several, with a body; a listener that destroys, that never
  answers, that is not there; half-close from either side; `shouldUpgradeCallback`; idle and server timeouts; the
  properties of the socket; more than the client takes, and a client that sends while the socket is paused; an upgrade
  behind a file on the same connection; `server.close()`, `closeAllConnections()`, `closeIdleConnections()` and
  `maxConnections` with connections upgraded, by hand and by `ws`; a server that is ended by its connections; `ws` with
  `server` and `noServer`, messages of 0 bytes to 7 MB, fragments, ping, close codes, deflate, 300 clients at once, a
  client that reads slowly; `socket.io` with its client, polling, WebSocket and from one to the other; `express-ws`,
  `http-proxy`, `http-proxy-middleware`, which finds the server by `req.socket.server`, `sockjs`, `faye-websocket`). On
  Node 22 and 24 all behave the same but one, on Node 26 but two, over TLS one more: they are in `known.js` with their
  reasons, and in the lists above and below. `api/server-request-listeners` takes the application out, puts listeners
  before and behind it and leaves none; `api/server-listen-again` closes and listens at once, and differs where the
  caller gave the app, as over TLS. With `--node-http` and `--no-addon`, where the event is Node's own, all 30 are the
  same.
- **Over TLS** also against `https.createServer(options, app)` by itself: `tests/express/upgrade-tls.js`, 19 cases of
  the same kinds and the certificate of the client, each run on both servers and compared by what the server and the
  client saw. No difference on Node 22, 24 and 26.
- **At random**, `tests/express/upgrade-random.js`: the same seeded connections to both servers, 40 at a time, over
  TCP and TLS. Raw ones send up to 4 MB each way at once, in pieces of up to 256 kB, with pauses of either reader,
  and end in order or are given up or reset by either side anywhere; those of `ws` echo up to 63 messages of up to
  700 kB, whole or in fragments, and close or vanish. Every byte, the events and the close codes are compared. 1,000
  connections of each kind on each Node version (about 3.0 GB through each server), and 400 more of each (1.1 to 1.2 GB)
  on the merged tree: no difference.
- **Connections that come and go**: 3,000 over TCP and 3,000 over TLS in each of those runs, which break off in the
  middle of a frame, send garbage, leave at once, are reset behind more than a frame, or end without a close:
  afterwards no connection, no client and no descriptor left, the heap where it was. With 24,000 and with 72,000 in one
  process the same, and the resident memory of client and server together had grown by 21 and 9 MB over TCP and by 3 and
  0 MB over TLS: not with their number.
- **A server that ends** (`tests/express/lifecycle.js`, `cluster.js`): `close()` with upgraded connections open, also
  from an 'upgrade' listener, and with `unref()`; a worker of node:cluster that is disconnected stays until the last of
  its upgraded connections closed, raw ones and those of `ws`, over TCP and TLS, with both scheduling policies; a thread
  that ends with upgraded connections open, by `terminate()` or by `process.exit()`, leaves the process running.
- **Sanitizers**: `raw.js`, `flow.js`, `sendfile.js`, `upgrade-tls.js`, `socket-io.js`, `lifecycle.js`, `cluster.js`,
  the `upgrade/` scenarios over TCP and TLS and the random run on an AddressSanitizer and UndefinedBehaviorSanitizer
  build: no report. 600 raw connections closed in every way leak nothing (the one report, 24 bytes, is of Node's own
  start of OpenSSL).
- **clang 18**, the compiler of the releases: the same tests pass on a build with it.
- **The raw API by itself**: `tests/raw.js`, over TCP and TLS: what is refused, writes taken in part, arrays, both
  ends in either order, a request split over reads, requests before the upgrade in the same read, upgrades after the
  handler returned, a request anywhere in a long read and its other bytes behind it, a client that sends 30 MB to a
  socket that is paused, a client that is gone while something is written, methods on other objects, threads that end.
- **socket.io in its other two ways**, `tests/express/socket-io.js`: `io.attachApp(uwsApp)` with `app.listen(uwsApp)`,
  and `new Server(http.createServer(app))`, with which its documentation begins; each over TCP and TLS: polling and
  the change to WebSocket, WebSocket only, polling only, events with acknowledgement both ways, 200 kB of bytes, a
  broadcast, a room, disconnect from either side, the routes of the application beside it. Passes on Node 22, 24, 26
  and on Bun; nothing in this fork had to be changed for it.
- **Suites**, the counts of the untouched tree: Express's own 1,261 of 1,261 on Node 22, 24 and 26 and 1,251 on Bun;
  of the 208 scenarios that were there, 199 as Express on Node 26 and 24, 196 on Node 22, 157 or 158 on Bun and 195
  over TLS on Node 26, the same ones (of all 238: 227, 228, 225, 160 and 221, and the rest only as `known.js` says),
  all of them with `--node-http` and `--no-addon`; the helpers, `cluster.js`, `lifecycle.js`, `security.js`,
  `node-server.js`, `no-addon.js`, `node-headers.js`, `node-prototypes.js`, `uws-app.js` and the type tests; the
  repository's tests on Node 22, 24, 26 and Bun, and the C++ tests. With the 66 programs built on Express that the
  tree got meanwhile: of 304 scenarios 292 as Express on Node 26, 293 on Node 24, 290 on Node 22, 196 on Bun and 285
  over TLS on Node 26. `software/http-terminator`, which looks for the server on the socket of a request, is one of
  them now.

## Tried and dropped

- **Handing the descriptor to Node** (`dup()`, a real `net.Socket` on it). Full fidelity, but only for plain TCP on
  POSIX: TLS state cannot be moved to Node's OpenSSL, and on Windows a socket belongs to one completion port. The
  raw mode would have been needed all the same, and two kinds of sockets with two sets of faults.
- **A test of the headers in the layer**, for each request: one `getHeader()` is about 0.08 µs on every request for
  what one in many thousands needs. The bloom filter answers it in C++, where the fields are.
- **TLS through uSockets' own reading**: loses what came with the `close_notify`, and what was still to be sent on a
  half-close.
- **"Write the same bytes again" after a short TLS write**, as `SSL_write` has it: an application that wrote
  something else in between had its connection stuck for good. The core keeps the begun record now.
- **Waiting for "writable" without asking whether the connection is there**: a listener that wrote to a client that
  had gone kept the loop busy (half a core for one connection), and was never told.

## What is left, and why

- **Bun.** `Bun.serve()` has no API that hands over a connection: `server.upgrade()` makes a WebSocket of Bun and
  nothing else. A request for an upgrade goes to the application there, as on a server without a listener. For the
  event `src/bun.js` would need a connection: from Bun (its node:http server has one, and emits 'upgrade' with a
  socket on which a raw echo and `ws` work, but `Bun.serve()` does not give it out), or by `Bun.listen()` with an
  HTTP parser of its own, which gives up what `Bun.serve()` is fast for. On top of that the adapter needs
  `res.upgradeRaw()` and the third argument of `any()`, which is all the layer calls.
- **macOS, Windows and Linux arm64** were not run here: the whole addon was compiled for them without an error or a
  warning (clang 18, for Windows with the MinGW headers) to an object file, not linked. What depends on the platform:
  the socket options of `setKeepAlive()` (the interval and the count where the system has them) and how a raw socket
  sees that a client is gone (`isGone()`). `tests/raw.js` is new in CI, on every platform; its cases for clients that
  are gone are left out on Windows. The listener of Windows (`uws-listener.js`) was run on Linux with the `upgrade/`
  scenarios: all as above, but that an app the caller gave keeps its idle connections, as documented.
- **`close()` and at once `listen()`** on an app the caller gave: the server counts the connections of such an app a
  turn of the loop after `close()`, and when it listens again by then, the callback of `close()` and 'close' come with
  its next `close()` only. On an App of its own they come, as with Node. So in the tree without this.
- **A WebSocket of uWS that is opened later than in its handler** (`res.upgrade()` after a wait) loses what its client
  sent behind the request, and is never read again when that was more than 16 KiB: the core held it back for the
  request, and the new WebSocket does not know. `res.upgradeRaw()` gives it to `open`. And `res.upgrade()` on a
  connection that has just closed, as from the last call of `filter()`, ends the process, where `res.upgradeRaw()`
  throws. So in the tree without this.
- **A `CONNECT` request** went to nobody at first. It has the 'connect' event since
  [protocol-edges.md](protocol-edges.md), on the socket described here.
- **Smaller differences of the socket from Node's**, beyond those in the section for users: a pipelined upgrade is
  answered in its turn (in Node the 101 may overtake the answers before it); the callback of a write that met a
  client already gone gets `ECANCELED` and after 'error' (Node: `EPIPE`, before it), over TLS it may report success
  first, and `writableLength` does not count what uWS has just taken; a reset loses what was received and not yet read,
  and one after our own end looks like an end; system errors have no `errno`; `setEncoding()` works (Node throws).

## Reproduce

```bash
node tests/raw.js
node tests/express/compat/run.js --only upgrade/                # and with --tls, --node-http, --no-addon
node tests/express/compat/run.js --only api/server
node tests/express/upgrade-tls.js && node tests/express/socket-io.js
node tests/express/lifecycle.js && node tests/express/cluster.js
SEED=1 CONNECTIONS=1000 CHURN=3000 node tests/express/upgrade-random.js
node benchmark/express/run.js --subjects uws,uws-express --scenarios text,params,json --rounds 1 --fresh
```

The last line is one round with new servers; the table has 12 of them for each package (`--target`).

The message rates came from a small generator that is not in the repository: 100 plain sockets in one process that
speak WebSocket, or socket.io over it, by hand, each with one message on its way, against an echo; 11 rounds of 3 s,
each with new servers, the order turning.
