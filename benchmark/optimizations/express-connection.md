# Express layer: a connection is one object (`express-connection`)

Area: `req.socket` and the server's 'connection' event, and what uWS gives JavaScript of a connection to make them.
Changed: `uWebSockets/src/HttpResponse.h`, `HttpResponseData.h`, `HttpContext.h`, `AsyncSocket.h`, `AsyncSocketData.h`,
`RawSocket.h`; `src/HttpConnectionWrapper.h` and `src/SocketMethods.h` (new), `src/HttpResponseWrapper.h`,
`src/HttpRequestWrapper.h`, `src/AppWrapper.h`, `src/RawSocketWrapper.h`, `src/Utilities.h`, `src/addon.cpp`;
`src/express/http.js`, `server.js`, `upgrade.js`, `net-listener.js`, `uws-listener.js`; `docs/index.d.ts`. Tests:
`tests/connection.js` and `tests/express/connection-random.js` (new), cases in `tests/api.js` and
`tests/express/cluster.js`, four scenarios in `tests/express/compat/scenarios` (`api/connection-state`,
`api/connection-socket`, `software/lil-http-terminator`, `upgrade/connection-object`), a type test. Measured and checked on
`c267d242` (submodule `269eb93`), Node 26.15, 24.23 and 22.23, Bun 1.4.5, gcc 14.2.

## In short

| | before | now |
| --- | --- | --- |
| `req.socket` | one object for each request | the same one for all requests of a connection; its 'close' comes once, with the end of the connection |
| the server's 'connection' | with each request | when a connection opens, before its first request, with the socket its requests will have |
| what a middleware keeps on `req.socket` | gone with the request | there for the next request |
| `socket.destroy()` in a 'connection' listener | closes the first request | refuses the client |
| `bytesRead`, `bytesWritten`, `localAddress` | the bytes of the body, undefined, the address listened on | those of the connection |
| `setNoDelay()`, `setKeepAlive()` | did nothing | set it |
| `res.upgrade()` for a connection that is closed | ended the process | throws |

## What changed

**uWS names a connection.** `res.getConnection()`, also on the `res` that `filter()` gives, and `req.getConnection()`
return an object of class `uWS.HttpConnection`: the same one each time, until the connection closes or leaves HTTP. It has
what concerns a connection and not a response (`close`, `end`, `onClose`, the bytes, both addresses, `setNoDelay`,
`setKeepAlive`, the certificate of the client), and an application can keep its own properties on it. The core keeps one
pointer per connection for it (`HttpResponse::getConnectionData()`), null until it is asked for. Once it is, the
handlers of routes get the object as third argument, so that nothing is asked again for each request.

**The socket of the layer hangs on that object**, under a symbol. It is made when `req.socket` is read first or, if
'connection' has a listener, when the connection opens. Each request that follows is assigned to it
(`assignConnection()` in `http.js`), as Node does, and taken off it when its response is over (`settle()`): between two
requests `_httpMessage` is null, `setTimeout()` is a timer of the connection, `end()` and `destroy()` close an idle
connection. Before, the server closed all of its idle connections in place of that one, once it was closing.

**An upgrade keeps the socket.** The socket of the 'upgrade' event is the one 'connection' gave: it is made a
`stream.Duplex` in place, with its listeners, its properties and its bytes. When the connection becomes a WebSocket of
uWS, the socket closes.

**Closed connections (f4).** `res.upgrade()` on the `res` that `filter()` gives for a closed connection made a WebSocket of a
socket that uSockets frees at the end of the loop iteration, which ended the process. It throws now, as after `onAborted`.
A WebSocket route without an `upgrade` handler did the same when the route before it closed the connection and yielded:
no WebSocket opens there now. `respondWithFile()` gives false for a closed connection, and `getX509Certificate()`
throws. The `res` of `filter()` could be kept and answered later, whatever request the connection had by then. Once the
filter has returned it is good for what is of the connection alone, and its other methods throw.

Under Bun nothing changes: `Bun.serve` tells of no connection, so there it stays one socket per request
(`known.js` has the differences).

## What it costs

Node 26, gcc release builds, 50 keep-alive connections without pipelining (the load generator and the requests of
`benchmark/express`), server and client on a core each. Every round starts each server anew, the two builds in turn, and
counts 1.5 s after 2.5 s of warm-up. Median (min–max) of 7 rounds, of 13 for `post-json`.

| an application that | instructions per request, before | now | CPU µs per request, before | now |
| --- | ---: | ---: | ---: | ---: |
| asks for no socket: `text` | 21,113 (21,074–21,207) | 21,196 (21,167–21,252) | 16.9 (15.9–18.1) | 17.6 (15.9–19.2) |
| reads JSON, whose parser asks for it: `post-json` | 48,979 (48,761–50,388) | 48,731 (48,487–48,919) | 41.4 (38.9–49.4) | 41.0 (39.6–46.9) |
| sends `req.socket.remoteAddress` | 27,310 (27,176–27,424) | 21,573 (21,510–21,609) | 24.9 (22.7–26.5) | 17.5 (16.8–20.2) |
| sends `req.ip` | 30,495 (30,324–30,780) | 24,945 (24,893–25,002) | 26.6 (25.0–27.8) | 20.0 (19.0–20.3) |
| has a listener of 'connection' | 30,150 (29,700–30,193) | 21,612 (21,572–21,640) | 23.2 (22.1–25.8) | 18.1 (16.1–19.9) |
| has a listener of 'finish' on each response | 27,016 (26,956–27,068) | 27,475 (27,463–27,528) | 20.4 (19.1–21.0) | 22.2 (20.5–23.0) |
| is the raw API, hello world ¹ | 6,883 (6,881–6,887) | 6,932 (6,931–6,940) | 8.6 (8.4–9.0) | 9.2 (8.5–10.7) |

¹ 1 s after 1 s of warm-up.

An application that asks for no socket pays about 50 instructions in C++ for each request, which the raw API shows best:
the bytes are counted, the route looks whether the connection has an object, and a `res` has a third internal field. The
CPU time does not show it. The last but one row is the price of the socket in time for a logger, see "Tried and dropped".

A connection that brings one request and closes, CPU µs of the server for each, 7 rounds of 15,000 connections:

| | before | now |
| --- | ---: | ---: |
| raw API | 44.0 (42.0–44.7) | 44.7 (42.7–49.3) |
| raw API with a `filter()` | 47.3 (45.3–50.7) | 48.7 (47.3–65.3) |
| `text` | 69.3 (68.0–71.3) | 70.7 (69.3–71.3) |
| `text`, with a listener of 'connection' | 76.7 (74.7–78.7) | 74.0 (72.7–76.0) |

## What differs from a socket of node:http

- Nothing can be written to it between two responses: `write()` gives its callback an error, `end(data)` in a 'connection'
  listener closes without the data. During a response, what is written goes into that. (On a server of
  `http.createServer(app)` node:http takes a connection whose socket a 'connection' listener reads, writes to or ends:
  [express-create-server.md](express-create-server.md).)
- It emits no 'end', and no 'error' for a connection that was reset or a request the parser refuses; the server has no
  'clientError' and, over TLS, no 'secureConnection': there 'connection' comes before the handshake with the TLS socket,
  whose certificate is known from the first request on.
- `bytesWritten` counts the heads as uWS writes them, which are not byte for byte those of Node.
- `end()` of an idle socket closes it at once, where Node waits for the client's end. `pause()` between two requests does
  nothing.
- `req.socket` that is first asked for after the response is out, with the handler returned and nobody listening to the
  response, is a socket of no connection, without an address, as before. To keep the connection for that would cost each
  request. With a listener on the response (a logger at 'finish') the socket is made in time.
- An app that the caller gave `app.listen()` may listen elsewhere too: 'connection' comes for connections to the port of
  `listen()`.

## Behaviour, and how it was shown

- **Against Express on node:http** (`tests/express/compat`): `api/server-connections` and `patterns/keepalive-requests`
  are no known difference on Node any more. New: `api/connection-state` (identity, the state and the bytes on the socket,
  'connection' before the first request and one 'close' after the last, a logger that asks for the client at 'finish'),
  `api/connection-socket` (a client refused; `end()`, `destroy()` and timeouts before the first request, between two and
  during one; a timeout that was for one request), `software/lil-http-terminator`, beside the ones there are for
  `http-terminator`, `stoppable` and `@godaddy/terminus`, and `upgrade/connection-object` (the socket of 'connection' and
  of the requests before an upgrade is that of the event).
- **The raw API**: `tests/connection.js`, over TCP and TLS (in CI on every platform); three cases in `tests/api.js` for the
  calls that ended the process.
- **No leak, no stale object**: `tests/express/connection-random.js`. Thousands of clients, over TCP and TLS, 100 at a time,
  send some requests, or none, and then leave, reset, end, are sent away or become a WebSocket or a raw connection; each
  request must have the socket its connection came with, after just the requests before it, and each socket one 'close'.
  Then V8 is asked how many sockets and objects of uWS are left: none, also of an application that never asks for one while
  its connections are open. It found that a WebSocket route without an `upgrade` handler left the socket without 'close'.
- **AddressSanitizer and UndefinedBehaviorSanitizer** on that test, `connection.js`, `raw.js`, `upgrade-tls.js`,
  `upgrade-random.js` and the calls that ended the process: no report.
- **node:cluster**: a connection that the primary hands over has one socket in its worker (a case in `cluster.js`).
- **All of it**: the harness has 299, 300 and 297 of 309 scenarios the same on Node 26, 24 and 22, 292 over TLS and 196
  under Bun, the others as `known.js` says. Express's suite passes on the three (1,261 tests); under Bun the 10 fail that
  failed before.

```
node tests/connection.js
SEED=1 CONNECTIONS=3000 node tests/express/connection-random.js
node tests/express/compat/run.js --only connection
```

## Tried and dropped

- **Every method of `res` throws once its connection is closed.** A handler that closes the connections of its server or app
  and then answers (`server.closeAllConnections(); res.send()`) got an exception where nothing happened before. Only
  `upgrade()` and `getX509Certificate()` throw, which need the connection; the others do nothing, as before. The layer
  sees such a connection when the handler returns (`attachLate()`), so that `res` and the socket have their 'close' there as
  well, which they had not.
- **The socket only for who asks for it.** A logger that reads `req.ip` first in a 'finish' listener found `undefined`, on
  Express the address: uWS may have closed the connection by then. So a response that has a listener makes the socket of
  its connection before it goes out (`keepClient()`), once per connection.
