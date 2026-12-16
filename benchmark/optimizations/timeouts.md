# Timeouts: those of `node:http` on the Express layer, and of an app of uWS

uWS had one number for every client that keeps it waiting: 10 s, in ticks of 4 s, so 8 to 12 in fact. The server of
`app.listen()` had the four timeouts of `node:http` as properties, and only `timeout` did anything. An application that
moved from Express to the layer lost three things by it:

- `server.keepAliveTimeout = 65000`, the usual setting behind a load balancer, did nothing. The balancer sent requests into
  connections that the server was closing, and answered 502.
- An upload that paused for 12 s, as over a mobile link, was cut off without an answer.
- A large download to a client that was busy for 12 s was cut off in the middle.

Now the server honours `keepAliveTimeout`, `headersTimeout`, `requestTimeout` and `timeout` with Node's defaults and
Node's answers, set before or after `listen()`. Under it is a new function of the app, `setTimeouts()`, for programs on
the raw API as well; without it nothing changes for them.

"The base" in this text is the tree before it (`c267d242`, submodule `269eb93`). Machine: Intel Xeon E5-2696 v3, Linux
6.12, shared and loaded, gcc 14.2. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## Behind a load balancer or proxy

Set `server.keepAliveTimeout` longer than the balancer keeps its idle connections. For the 60 s that are usual (AWS ALB,
`keepalive_timeout` of an nginx `upstream`):

```js
const server = app.listen(3000);
server.keepAliveTimeout = 65000;
```

It has to be a number: a string, as `process.env` has them, is no timeout at all, here as with Node. Nothing else has to
follow: the limit for the head of the next request counts from its first byte. Who faces the network
without a proxy should leave `headersTimeout` (60 s) and `requestTimeout` (300 s) on, or shorten them. They are what
ends a connection that a client holds open with half a request; an upload that stalls has no other limit.

## Before and now

The clients of an Express application, over TCP and over TLS, on Node 22, 24 and 26 (the same on each but for tenths of a
second). `Express` is Express 5.3 on `node:http` or `node:https`.

| | Express | the base | now |
| --- | --- | --- | --- |
| An idle connection, `keepAliveTimeout` as it is (5000) | closed after 6.0 s | 11.8 s | 11.9 s |
| the same with 2000 | 3.0 s | 11.8 s | 7.9 s |
| with 30000 | 31.0 s | 11.8 s | 35.9 s |
| with 0 | open at 45 s | closed after 11.8 s | open at 45 s |
| The fields of each answer | `Connection: keep-alive`, `Keep-Alive: timeout=5` (2, 30, and none with 0) | neither | as Express |
| An upload that stalls for 16 s in its middle | 200 when the rest has come | closed after 11.9 s, no answer | 200 |
| A download of 24 MB, not read for 16 s | 25,165,976 bytes | closed after 2.6 to 12 million | 25,165,976 bytes |
| the same written in chunks | 25,166,223 bytes | closed after 10 to 15 million | 25,166,223 bytes |
| A connection that sends nothing | open at 23 s | closed after 11.9 s | open at 23 s |
| Half a head, the rest after 23 s | 200 | closed after 11.9 s | 200 |
| An answer after 16 s; an event stream silent for 16 s | fine | fine | fine |

An idle connection is closed later than by Node, less than 8 s after its time: uSockets looks at its sockets every 4 s, and
as it is not known how soon the first look comes, there is one more. It is never closed before its time. A client that
was told `timeout=5` has stopped using the connection by then.

## What has which limit

| A connection that | on the layer | on an app of uWS (`setTimeouts()`, default) |
| --- | --- | --- |
| has sent nothing yet | `timeout` (0: none); `headersTimeout` from its opening, 408 | `open` (6 s, which comes out as 8 to 12); `head` (none) |
| waits for the next request | `keepAliveTimeout` + `keepAliveTimeoutBuffer` (6 s); with a `keepAliveTimeout` of 0, `timeout` | `idle` (6 s) |
| has sent a part of a head | `headersTimeout` (60 s) from its first byte, 408 | as above; `head` (none) |
| has sent a part of a body | `requestTimeout` (300 s) from the first byte of the request, 408; `timeout` | `stall` (6 s, and 16 kB a second); `request` (none) |
| does not take the response | `timeout` | `stall` (6 s) |
| has a whole request in work | `timeout` | none |

`timeout` is the time with nothing sent or received, as with Node. While a request is worked on JavaScript keeps it, and
emits 'timeout'. Once the response has ended and the client has not taken all of it, it is for the core: the layer tells
it by `res.setStall(seconds)`, which an app of uWS can use too, for a response that may take longer than others.

- **408.** `HTTP/1.1 408 Request Timeout` and the connection is closed, also when it is the application that does not read
  the body. Once the response has begun the connection is closed without it. All as Node does it.
- **The shorter of `headersTimeout` and `requestTimeout` is the one of the head**, whichever it is. That is Node's rule, and
  not obvious: with `requestTimeout = 5000` alone, the head has 5 s and the whole request 60.
- **Changes while connections are open.** `keepAliveTimeout` is read at the end of each response, the two limits of a
  request within half a minute. Both as in Node.
- **The throughput rule.** A body had to come at 16 kB a second, or its connection was closed. It stays for apps of uWS,
  as a part of `stall`. On the layer it is off: Node has no such rule, and it cut a slow upload off that never paused.
- **A body that is paused after its response** keeps its connection for 60 s, as before, and for longer if `idle` is. Node
  closes it after `keepAliveTimeout`, but reads 64 KiB at a time, where uWS reads up to 512: at the same speed the
  program needs longer here until it asks for more. `requestTimeout` ends it in any case.
- **A file sent by the kernel** was watched at every tick for a client that takes nothing. Without `stall` it is not.
- **Sockets of `upgradeRaw()` and WebSockets** have left HTTP and none of this applies to them.

## `Connection: keep-alive` and `Keep-Alive: timeout=5`

Node sends both with every response that keeps its connection; the layer now does too. They are 47 bytes a response
and about 80 instructions of the 21 400 that the simplest request takes (`text`, below).

They buy something where the client is Node, as it is between services. Its `http.Agent` stops using a connection one second
before the time it was told, "to reduce the likelihood of ECONNRESET errors" in the words of its source. undici (`fetch`)
keeps a connection for 4 s when it is told nothing, and for 2 s less than it is told else: with a `keepAliveTimeout` of
65 s that is 63 s in place of 4. Load balancers and proxies have their own setting and do not need the field.

On an app of uWS they are an option of `setTimeouts()` (`keepAlive: 'timeout=60'`), off as before. A handler that sets one
of the two itself calls `res.omitKeepAlive()`; the layer does that for an application's own fields.

## Cost

Instructions of the server for one request of `benchmark/express` on Node 26: release builds, A and B in turn, the median
and the range of 12 rounds on 3 pairs of servers. The differences of `post-json` are within its spread. CPU time and
requests per second differ by less than the runs among themselves (±10 % on this machine), in both directions.

| | the base | now without the two fields | now |
| --- | --- | --- | --- |
| `text` | 21 338 (21 304–21 394) | 21 390 (21 340–21 428), +0.25 % | 21 489 (21 469–21 541), +0.62 % |
| `post-json` | 52 687 (52 311–55 160) | 53 019 (52 479–54 328) | 52 935 (52 753–54 424) |

The clock is not asked for a request that comes in one read: its limits begin only when a read ends with a part of a
request. What remains are the conditions that look for them. A server in C++ alone, one request stepped through: 2108
instructions on the base, 2177 with the timeouts. The `Date` line, now kept as it is written (`LoopData::dateLine`) and
no longer put together for every response, brings that to 2101, and the two fields to 2135. In the addon, which is
inlined otherwise, 52 remain.

## Two defects found on the way

- **A connection idle after a response to HEAD** had no timeout at all on the base: one that announced a length without a
  body (`endWithoutBody(5)`) was open for ever. It has the one of every other response now.
- **A WebSocket upgraded after its handler returned**, behind whose request the client had sent more than 16 KiB, stayed
  deaf: the socket was not read while requests were held, and the upgrade forgot why. It is read again. What the client
  sent before the 101 is lost, as it was sent too early (RFC 6455 4.1).

## Checked

- `tests/flow.js`: 61 new checks on the raw API, over TCP and TLS: each limit, each without one for 13.5 s, 408 and when
  there is none, the two fields, the arguments, a change while a connection is open, and the two defects.
- The comparison with Express on `node:http`: two new scenarios, `api/timeouts` (what is ended, and how) and
  `api/timeouts-none` (what is not, with clients that are silent for 13 s). `Connection: keep-alive` and `Keep-Alive` are
  compared in all scenarios now, where they were left out.
- The table above, each row on Node 22, 24 and 26, over TCP and TLS, on Express, the base and now.
- The suites of `tests/` on Node 26, 24, 22 and Bun and those of the core; Express's own suite (1261 passed on each Node; on
  Bun what fails is what failed on the base); the comparison over TCP on Node 26, 24, 22 and Bun, over TLS, on `node:http`
  and without the addon; `security.js` and `lifecycle.js` on each Node.
- `tests/flow.js`, `raw.js`, `sendfile.js`, `respond.js` and `protocol.js` under ASan and UBSan: nothing reported.

## Not done

- **`headersTimeout` on Bun.** The rest is there since the sixth round of [bun-parity.md](bun-parity.md): `keepAliveTimeout`
  up to 251 s, the 408 of `requestTimeout` to a body that does not come, `timeout`, and no limit for uploads and
  downloads that pause. But `Bun.serve` gives a connection 8 to 12 s until its first request is there, and nothing sets
  that. The layer leaves out `Connection: keep-alive` and `Keep-Alive` there, for what they cost on Bun.
- **`'timeout'` of an idle connection.** Node emits it for a connection that waits for its next request when `timeout` is set,
  and then leaves the connection to the listener. Here the core keeps that time and closes the connection. A time that the
  application sets on the socket of an idle connection (`socket.setTimeout()`) is the layer's own timer and does emit it
  ([express-connection.md](express-connection.md)).
- `maxRequestsPerSocket` still does nothing, and so `Keep-Alive` has no `max`.

(Both are about the server of `app.listen()`. One of `http.createServer(app)` that has a listener of `'timeout'`, or
`maxRequestsPerSocket`, is served by node:http: [express-create-server.md](express-create-server.md).)
