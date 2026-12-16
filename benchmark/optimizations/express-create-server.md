# Express layer: a server the program makes itself, served by uWS (`express-create-server`)

Area: the server of `http.createServer(app)`. The template of express-generator (`bin/www`), NestJS, Apollo Server, the
guides of `ws` and socket.io and `supertest(app)` start an application that way and not with `app.listen()`, and
node:http served it, at its speed ([express-node-http.md](express-node-http.md)). Now uWS does, without a change to the
application: the server stays the object that Node made, with all that is set on it and done with it, before `listen()`
and after. The measure is Express on node:http, on Node 22, 24 and 26.

Changed: new `src/express/created-servers.js` (which servers) and `src/express/take-over.js` (how); `server.js`, `http.js`,
`upgrade.js`, `net-listener.js`, `application.js`, `node-http.js` and `index.js` beside them, `docs/index.d.ts`,
`docs/express.md`. Nothing in C++. Tests: new `tests/express/take-over.js` and `take-over-random.js`, a scenario with
NestJS; the tests of the server of `app.listen()` run on this one with `CREATE_SERVER=1`, the harness with
`--create-server`.

Engines: Node 26.15, 24.23 and 22.23 on Linux, with the release addons. Compared with the tree before it.

## As merged

Merged onto a later tree, Node 26, 32 connections, three rounds, the queue's head and the merged tree in turn, each
serving through `http.createServer(app)` (`CREATE_SERVER=1` of the benchmark's server); medians (min–max). Express
5.3.0 on the same server for comparison:

| Kind of request (`tests/express/tier-up.js`) | instructions per request | server CPU, µs per request | requests per second | Express, µs |
| --- | ---: | ---: | ---: | ---: |
| 0: `res.send()` of text | 134,145 → 15,679 (−88 %) | 67.9 (66.1–71.1) → 16.6 (16.1–17.9) | 14,726 → 60,089 | 83.9 |
| 1: `res.json()` | 140,936 → 17,577 (−88 %) | 72.6 (71.0–72.7) → 19.7 (19.5–21.2) | 13,772 → 50,774 | 88.5 |
| 2: one route parameter | 146,336 → 20,532 (−86 %) | 75.5 (74.2–78.0) → 22.0 (21.6–24.5) | 13,236 → 45,532 | 90.5 |
| 8: one signed cookie | 269,924 → 104,920 (−61 %) | 135.1 (134.0–138.6) → 67.6 (67.5–71.2) | 7,403 → 14,789 | 146.8 |
| 40: five middlewares | 142,544 → 18,315 (−87 %) | 73.1 (73.0–79.5) → 19.1 (18.1–19.4) | 13,684 → 52,326 | 92.7 |

A server of `http.createServer(app)` now costs what one of `app.listen()` does.

The merge found one defect of the tree it was merged on, which the new NestJS scenario shows: on Bun, a response of
node:http that NestJS's error handler answers called the layer's `writeHead()` of `express.compression()` where
the layer's constructor had not run, and threw (`this._encoder` undefined). The three functions take that for no
encoder now.

Checked on the merged tree: `take-over.js` on Node 26, 24 and 22 (209, 209 and 207 cases), `take-over-random.js`;
Express's suite 1,261 of 1,261 on Node 26, 1,251 on Bun as before; 323 of 326 scenarios and the 3 known on Node 26,
with `app.listen()` and with `--create-server`; on Bun 204 and the 122 known, 263 served by node:http (261 of 323
before); `lifecycle.js`, `cluster.js`, `socket-io.js` and `upgrade-tls.js` with and without `CREATE_SERVER=1`;
`node-server.js`; `tier-up.js` with the 96 kinds.

**For the owner to decide:** the take-over is on by default, as written here. `app.enable('node http')` (one
application) and `UWS_NODE_HTTP=1` (the process) leave a server to node:http. Opt-in instead would be one line in
`src/express/created-servers.js` (`canTakeOver`).

## In short

CPU of the server per request in µs, one route that answers 1.6 kB of JSON:

| | Node 26 | Node 24 | Node 22 |
| --- | ---: | ---: | ---: |
| `http.createServer(app)` before, on node:http | 85.8 | 93.4 | 275.9 |
| **`http.createServer(app)` now** | **31.0** | **34.1** | **38.7** |
| `app.listen()` | 34.8 | 32.9 | 36.7 |
| Express, `http.createServer(app)` | 103.1 | 109.8 | 312.4 |

A test suite with `supertest(app)`, which makes such a server for every request, takes as long as before.

## How it works

### Node listens, uWS reads

Node tells of each server that listens on a channel of `diagnostics_channel` (`tracing:net.server.listen:asyncEnd`), after
`listen()` has succeeded and before 'listening' and the first connection, in a worker of a cluster too. The package
subscribes to it when the first application is made. If an application is among the server's listeners of 'request', the
server is taken over. Nothing of Node's is patched for that; what changes is on this one server, two functions of its handle:

- `handle.onconnection`, which libuv calls with a connection that it has accepted. It goes to an app of uWS on a duplicate
  of its descriptor (`app.adoptSocket()`, as a connection goes that the primary of a cluster hands over), and Node's end
  is closed, before Node has made a socket of it.
- `handle.close`, for the layer to know when the server has ended.

(And the listener of 'connection' by which node:http reads a socket is told to leave those of uWS alone, and the server's
list of connections, through which the methods that close them go, gets an entry for them.)

All else stays Node's own code: the arguments of `listen()` and its errors, `address()`, `ref()`, `unref()`, a unix socket,
`listen({ fd })`, the channel of a cluster, `maxConnections` and 'drop', `getConnections()`, `close()` and its callback. The
layer counts its connections in the server's own count.

The other way was to have uWS accept, as `app.listen()` does. A connection costs 9 µs of 81 less then, but the server would
be uWS's or Node's as a whole, from `listen()` on, where a program may set on it at any time what only node:http does.

### Looked at for each connection, and for each request

node:http reads what is set on a server when a connection opens, or at each request. So does the layer: at a connection
`fits()` looks whether uWS does all that the server asks for now, and else Node's own `onconnection` goes on. At a request
it looks at what may have come while the connection was open (a listener of 'clientError', `maxRequestsPerSocket`), and
takes the timeouts as they are set by then. If node:http is wanted, `giveToNode()` hands the connection over, as at an
upgrade (`res.upgradeRaw()`): node:http gets the request again as it was, and reads on from there.

What `fits()` compares are the fields that a plain `http.Server` of the running version of Node has, without those that uWS
serves. So an option that a later version adds has node:http serve the servers that use it, until someone looks at it here.

### A listener of 'connection'

It gets the socket that the requests of the connection have ([express-connection.md](express-connection.md)), and most do
with it what the layer can: note it, listen for its 'close', destroy it, set `setTimeout()` or `setNoDelay()`. One that
reads (`on('data')`, `pipe()`, `for await`) or uses a method the layer has not takes the connection from uWS: during the
event node:http gets it, on the same object, and those to come. One that writes to the socket, ends or pauses it has
node:http serve that connection.

### Something in between

engine.io takes the listeners of 'request' off the server and calls them from its own (`new Server(httpServer)` of
socket.io before `listen()`), a program passes `(req, res) => app(req, res)` or mounts the application in `connect()`. Then
no listener is an application when the server listens. The layer learns of the server by the first request that node:http
brings to the application, and takes it over there, for the connections to come. That is sound, since nothing is carried
over: the connections that are open stay with node:http until they close, the server's count has both, and `close()` and
the methods that close connections reach both.

The function in between sees the request before the application does. On node:http it has no `req.ip` and no `res.send()`
there, and a logger or a health check may tell by that. So these requests are made with prototypes of no application, and
the application gives them its own, as Express does: two `Object.setPrototypeOf()`, which are the 8 µs (Node 22: 33) that
such a request costs more. With several listeners of 'request' of which the application is the first, as graceful-shutdown
libraries leave it, there is nothing to see, and the requests have its prototypes from the beginning.

An application that is mounted in one of npm's Express stays with node:http. That has given the request prototypes of its
own by then, and calls them.

### supertest

`supertest(app)` makes a server for each request. An app of uWS lives in the addon until its thread ends, so those of
servers that have closed are kept for the next ones: a suite has as many as it has servers open at once, and memory does not
grow with the number of tests.

### The end

`close()`, `closeIdleConnections()` and `closeAllConnections()` are Node's, and go through a list of connections that the
server has. There the connections of uWS are one entry more. Node 26 closes a connection that has not asked for anything yet
as idle, Node 22 and 24 do not; uWS does not either, so on Node 26 the layer keeps what uWS has of each connection to find
those.

What a handler answers uWS sends when the handler has returned, with the ticks and microtasks it left. A connection that
closes before loses the answer: `res.send('bye'); server.closeAllConnections();` did, `process.exit()` after an answer too,
on the server of `app.listen()` as well. The layer knows whether that is still to come without a cost for other requests,
since uWS takes back what it gave: `req.getConnection()` throws once the handler is done, and the memory of a part of a body
is detached. While it is not, the methods that close connections wait for a turn of the loop, and at the end of the process
the connection of the request is closed in order, with what it was to send.

## What stays with node:http

- `https.createServer()` and the servers of http2, every server on Bun (Bun.serve is below those) and on Windows (Node gives
  no descriptor there), and where the addon does not load.
- A server with one of these set, by `createServer()` or later: `IncomingMessage`, `ServerResponse`, `maxHeaderSize`,
  `insecureHTTPParser`, `httpValidation`, `requireHostHeader`, `joinDuplicateHeaders`, `uniqueHeaders`,
  `rejectNonStandardBodyWrites`, `optimizeEmptyRequests`, `connectionsCheckingInterval`, `highWaterMark`, `noDelay: false`,
  `allowHalfOpen: false`, `httpAllowHalfOpen`, `pauseOnConnect`, `blockList`, `maxHeadersCount`, `maxRequestsPerSocket`.
  `keepAlive`, `keepAliveInitialDelay`, `shouldUpgradeCallback` and the timeouts are served.
- One with a listener of 'clientError', 'checkContinue' or 'timeout' (also `server.setTimeout(ms, callback)`), one whose
  listener of 'connection' reads, and one from which Node's own listener of 'connection' was taken off.

To say no: `app.enable('node http')` before the server listens, for the servers of one application, and `UWS_NODE_HTTP=1` in
the environment, for the process. `app.listen()` is not affected by either.

## What it costs

`GET /api/users/:id`, answered with 1.6 kB of `res.json()`, the request with the headers of a browser. Server and client on
a physical core each, every subject started anew in each of 7 rounds, the subjects taking turns. CPU of the server per
request in µs, median (min–max); no wrong answers. The machine had other work at the time.

32 connections, one request behind the other on each:

| | Node 26 | req/s | Node 24 | req/s | Node 22 | req/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `app.listen()`, before | 32.22 (28.21–37.60) | 31,009 | 35.93 (31.15–39.35) | 27,825 | 36.35 (33.41–40.35) | 27,493 |
| `app.listen()`, now | 34.81 (28.92–38.09) | 28,684 | 32.92 (30.63–34.18) | 30,319 | 36.74 (34.32–43.53) | 27,208 |
| `http.createServer(app)`, before | 85.77 (83.23–92.74) | 11,650 | 93.44 (87.79–112.37) | 10,688 | 275.87 (262.62–305.53) | 3,625 |
| now | 31.04 (29.52–31.91) | 32,179 | 34.09 (30.88–37.91) | 29,331 | 38.66 (35.42–46.28) | 25,766 |
| now, a second listener of 'request' | 32.32 (31.18–33.88) | 30,832 | 35.46 (32.52–48.92) | 28,023 | 37.28 (36.80–58.72) | 26,739 |
| `(req, res) => app(req, res)`, before | 89.14 (86.97–98.87) | 11,190 | 93.29 (90.27–143.38) | 10,701 | 277.42 (270.14–304.06) | 3,576 |
| now | 38.76 (37.47–56.02) | 25,075 | 41.90 (38.13–60.53) | 23,787 | 71.88 (69.32–84.11) | 13,895 |
| Express, `http.createServer(app)` | 103.13 (100.61–115.99) | 9,691 | 109.78 (108.87–164.57) | 9,108 | 312.44 (291.60–315.67) | 3,200 |

On Node 22 whatever changes the prototype of a request is slow, and Express and the bridge to node:http do: there two
objects do not share a hidden class after the same `Object.setPrototypeOf()` (`%HaveSameMap()` is false on Node 22, true on
24 and 26), so all code that comes after finds an object it has not seen before.

A connection for each request, 16 at once:

| | Node 26 | req/s | Node 24 | req/s | Node 22 | req/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `app.listen()`, before | 89.73 (86.22–93.90) | 10,039 | 93.64 (91.12–113.09) | 9,451 | 94.17 (88.22–104.91) | 9,444 |
| `app.listen()`, now | 90.19 (87.92–93.45) | 9,701 | 94.59 (89.47–111.38) | 9,141 | 92.95 (89.33–104.92) | 9,957 |
| `http.createServer(app)`, before | 216.21 (208.37–222.67) | 4,529 | 229.23 (220.45–247.54) | 4,259 | 472.80 (467.31–503.91) | 2,104 |
| now | 115.73 (109.60–118.40) | 8,111 | 119.23 (110.07–124.04) | 7,756 | 112.48 (109.44–114.17) | 8,773 |
| now, a second listener of 'request' | 114.54 (110.60–121.46) | 8,255 | 119.77 (110.41–138.64) | 7,344 | 115.88 (111.52–120.61) | 8,112 |
| `(req, res) => app(req, res)`, before | 223.07 (204.97–229.77) | 4,380 | 223.76 (202.81–242.19) | 4,399 | 466.88 (451.97–496.96) | 2,138 |
| now | 124.67 (117.87–128.49) | 7,671 | 125.39 (117.67–135.67) | 7,175 | 154.12 (149.38–178.37) | 6,465 |
| Express, `http.createServer(app)` | 222.35 (219.77–286.14) | 4,403 | 246.15 (231.40–278.57) | 3,931 | 510.27 (487.53–786.66) | 1,957 |

So a connection costs 20 to 25 µs more than one of `app.listen()`: libuv accepts it, makes a handle for it and closes that
again. (Both tables are from before the last changes to the JavaScript, those that the rest of this section tells of.)

The 21 scenarios of `benchmark/express` on Node 26, 100 connections, 7 rounds; CPU of the server per request in µs, median
(min–max), and instructions per request in user space, median:

| | CPU: `app.listen()` before | now | `http.createServer(app)` now | instructions: before | now | `createServer` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 19.6 (18.6–22.3) | 20.0 (18.3–30.9) | 20.8 (20.7–24.6) | 21,913 | 22,072 | 22,471 |
| json | 23.4 (21.0–30.7) | 23.9 (22.3–30.0) | 23.4 (21.7–25.9) | 25,552 | 25,689 | 26,094 |
| params | 23.7 (22.9–32.9) | 26.8 (23.6–32.3) | 29.0 (26.1–36.8) | 25,400 | 25,597 | 25,907 |
| query | 28.1 (25.0–33.1) | 26.4 (25.5–44.2) | 29.1 (27.4–35.2) | 39,441 | 39,608 | 40,028 |
| headers | 30.8 (26.9–33.3) | 30.9 (30.3–34.1) | 30.5 (27.7–33.8) | 37,651 | 37,679 | 38,129 |
| middleware | 27.2 (22.8–29.4) | 24.6 (22.6–28.9) | 22.8 (21.8–26.6) | 23,688 | 23,796 | 24,096 |
| router | 28.9 (26.4–36.7) | 33.1 (26.2–40.2) | 29.6 (28.7–32.0) | 28,695 | 28,843 | 29,264 |
| cookies | 31.9 (29.4–49.3) | 37.4 (33.7–52.2) | 38.4 (31.9–53.2) | 39,615 | 39,822 | 40,125 |
| post-json | 55.1 (48.5–75.6) | 52.8 (49.5–63.5) | 52.0 (45.1–52.7) | 50,999 | 52,292 | 52,057 |
| not-found | 28.0 (22.5–31.7) | 27.0 (24.0–35.0) | 27.4 (25.5–44.5) | 29,171 | 29,337 | 29,726 |
| conditional | 40.8 (34.4–46.8) | 43.1 (35.9–61.4) | 40.8 (37.5–52.6) | 44,380 | 44,285 | 44,747 |
| write | 20.3 (17.4–22.4) | 18.9 (17.5–31.8) | 19.1 (17.6–24.4) | 19,688 | 20,090 | 20,517 |
| buffer | 44.6 (37.6–56.9) | 38.1 (37.3–43.3) | 38.7 (35.7–41.3) | 121,983 | 122,161 | 122,580 |
| json-100k | 419.2 (374.3–600.5) | 378.9 (369.5–441.7) | 383.5 (363.2–539.4) | 2,346,097 | 2,346,305 | 2,349,895 |
| static | 78.7 (72.8–116.7) | 77.7 (70.7–133.2) | 82.5 (70.6–90.5) | 81,415 | 72,151 | 73,228 |
| static-304 | 45.7 (36.4–54.5) | 50.8 (34.0–66.4) | 44.0 (37.0–64.2) | 61,331 | 60,931 | 62,560 |
| static-64k | 139.3 (131.3–185.2) | 130.6 (127.4–132.1) | 128.4 (112.1–153.9) | 74,134 | 74,990 | 75,186 |
| static-1m | 254.6 (217.4–276.3) | 269.2 (259.5–293.9) | 251.7 (222.2–300.4) | 91,207 | 89,382 | 95,624 |
| static-32m | 5,106 (4,934–5,644) | 5,017 (4,543–6,122) | 5,300 (4,688–5,576) | 197,509 | 205,643 | 245,890 |
| static-range | 256.0 (247.5–306.1) | 300.0 (248.6–395.2) | 259.4 (246.7–395.5) | 93,816 | 114,978 | 105,830 |
| sendfile | 84.7 (77.7–110.1) | 100.0 (77.9–138.7) | 93.8 (79.7–128.4) | 81,692 | 81,489 | 81,711 |

The CPU time of `app.listen()` did not change beyond what the runs differ by. It takes 30 to 210 instructions more per
request, at most 0.8 % (in `write` 400 of 19,700): for the note which request has a handler that runs ([above](#the-end)),
and the look whether the application has set `shouldKeepAlive`, as NestJS does. With three processes each of the old and the
new code it is 173 for `text`, 72 for `json`, 139 for `params`, 109 for `middleware`, 27 for `conditional`, 202 for
`post-json`. The scenarios with files tell nothing at this scale. All of them ran twice, and the old code alone took 105,686
instructions and then 93,816 for `static-range`, 242,350 and 197,509 for `static-32m`, 71,844 and 81,415 for `static`.

At first it was 400 everywhere, for a reason that one does not see in the code. V8 puts `app.handle()` with what it calls
into the server's `_serve()` as long as all of that is within a budget of bytecode (920 bytes,
`--max-inlined-bytecode-size-cumulative`), and before this work 33 bytes were left of it. `app.handle()` had grown by 52. What
it does for a request that comes from elsewhere is in a function of its own now, and `app.handle()` has 239 bytes, where 259
are the most. `node --trace-turbo-inlining` tells.

A test suite with supertest 7: one request after the other, each with a server of its own, three GETs of 30 bytes of JSON to
one JSON POST. Client and server are in one process. Per request, instructions in user space, in millions (two runs), and ms
of CPU, median (min–max) of 7 rounds of 1,000 requests, the subjects taking turns; other work on the machine made the times
differ by a factor of five, the instructions not:

| | Node 26 | ms | Node 24 | ms | Node 22 | ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Express | 1.19, 1.27 | 2.05 (1.21–6.83) | 1.25, 1.27 | 3.18 (1.45–6.85) | 2.20, 2.22 | 3.79 (1.91–5.99) |
| this package, before | 1.17, 1.24 | 1.58 (1.13–6.94) | 1.23, 1.27 | 3.23 (1.63–6.87) | 2.09, 2.13 | 3.28 (1.73–7.08) |
| this package, now | 1.18, 1.22 | 1.55 (1.22–7.35) | 1.18, 1.21 | 2.96 (1.42–6.82) | 1.48, 1.49 | 2.78 (1.32–6.77) |

So the second server that each server has costs a test what the faster request saves. At first it cost half as much again
(1.8 million): every server made the constructors of its requests and responses, with which V8 made 54 hidden classes for
each test, and no code had seen its objects before. The servers of one application have the same constructors now. Express's
own suite, 1,261 tests of which nearly each makes servers, takes as much CPU in all three modes (43.5 to 45.3 s in user space,
8.2 to 9.3 in the kernel, three rounds each).

## How it was checked

- **Against node:http, case by case** (`tests/express/take-over.js`): 209 programs (207 on Node 22), each with this package
  and with Express on node:http, and what the server's listeners, the handlers and the client see compared: the events and
  their order, every option of `createServer()`, properties and listeners set before `listen()`, after it and while
  connections are open, 15 forms of requests at the moment node:http gets a connection, listeners of 'connection' that read,
  write, pause or end, each method that closes connections and `process.exit()` called in a handler, behind an `await`, in a
  callback, at 'finish', before and after the answer, for both kinds of server, apps used again, `listen()` again, patched
  `emit()`, functions around the application and what they see of a request. Each case also says who has to have served each
  request, uWS or node:http. On the tree before, 94 of them fail, 33 of these with `app.listen()`.
- **Against node:http, at random** (`tests/express/take-over-random.js`): a server lives 40 steps drawn from a seed: properties
  set to another value and back, listeners added and removed, `listen()`, `close()`, the close methods, clients that come, ask
  (one request, two at once, one in parts, nonsense), wait, leave or are sent away. The same is done at the same time to a
  server of Express on node:http, and what each step leaves is compared. With the code as it is, 9,000 servers on Node 22, 24
  and 26 together, 360,029 steps, 40,502 connections and 34,233 requests, of which uWS served 15,590 and node:http 1,630 on a
  connection that uWS had had: no difference. What some 37,000 servers before them found is mended, or named
  [below](#where-it-differs-from-nodehttp) and left out of the check with its reason.
- **Express's own suite**: 1,261 of 1,261 on Node 22, 24 and 26, with `app.listen()`, with the server taken over
  (`run.js --node-http`: supertest as it is), and with the bridge (`--bridge`).
- **The compatibility harness**: none of its 321 scenarios made its server itself, so `--create-server` has all of them do
  it: 320 of 323 behave the same on Node 22, 24 and 26, and 3 as `known.js` says, as with `app.listen()`. Through the bridge
  (`--node-http`) all 323. Over TLS, where only the bridge and `app.listen()` are, 312 and 11 known.
- **NestJS 12** (`software/nestjs`): controllers with parameters and bodies, a pipe, a guard, an exception filter, an
  interceptor, middleware, shutdown hooks with open connections. Its adapter takes `res.writeHead` of the application's
  response and sets `shouldKeepAlive`: it did not work on the bridge before, and does now.
- **The tests of the server of `app.listen()`**, with `CREATE_SERVER=1`: `node-server.js` (423 checks, no difference),
  `lifecycle.js` (53 probes, and 5 with unix sockets), `cluster.js` (17 programs), `tracing.js` (17), `upgrade-random.js`,
  `upgrade-tls.js`, `socket-io.js`, `connection-random.js` (3,750 connections over TCP and as many over TLS, of which nothing
  is left). On all three versions.
- **V8** (`garbage.js`, `tier-up.js`): nothing of a request outlives the young generation, and no function of the layer
  stays unoptimized, in 48 kinds of request.
- **Without the channel**, as before Node 22.3: such servers are taken over by their first request.

## Where it differs from node:http

- Timeouts come up to 8 s late: uWS looks at its connections every 4 s ([timeouts.md](timeouts.md)). One that a program
  changes counts from the next request or connection on, and the `Keep-Alive` header says what is set when the answer is
  sent.
- A listener of 'clientError' or 'checkContinue' that is added while connections are open hears of these from their next
  request on: until then uWS answers what its parser refuses with 400, and an `Expect: 100-continue` with `100 Continue`. A
  request with that field which comes just when node:http gets the connection is told to continue twice, which HTTP allows.
  One that is pipelined behind another on such a connection can get the head of its answer before its `100 Continue`: Express
  on node:http does the same with any stream that is no socket of Node, and no client is known to send that.
- `closeAllConnections()` in a handler, before its answer: the response emits 'finish' where on node:http the request emits
  'aborted'. The client gets nothing from either.
- `closeIdleConnections()` or `close()` in a handler right after its answer closes that connection with the answer. On
  node:http it is not idle yet, and stays until `keepAliveTimeout`.
- A socket kept from 'connection' cannot write between two requests later on: it throws `ERR_METHOD_NOT_IMPLEMENTED`. It is
  no `net.Socket`, as on `app.listen()`, and its 'close' does not say whether there was an error.
- Pipelined requests are handled one after the other, and those behind one with `Connection: close` are answered too
  ([protocol-edges.md](protocol-edges.md)).
- What a handler has answered before `process.exit()` is sent, but not where it has read the body of the request first.
- Code that calls a method of `http.ServerResponse.prototype` on a response works on node:http's and not on the layer's.
  A program that does needs the switch.
- What it leans on: the channel, `_handle.onconnection`, `_events`, `_connections` and `_emitCloseIfDrained()` of `net.Server`,
  `http._connectionListener`, and the server's list of connections (`Symbol(http.server.connections)`; without that a server
  stays with node:http). They are the same on Node 22, 24 and 26, and the tests above fail when one of them changes.

## Tried and dropped

- **uWS accepts**, as for `app.listen()`: 72 µs of CPU for a connection with one request where handing it over costs 81
  (server alone, Node 26), but nothing that only node:http does could be decided for a single connection.
- **The application's prototypes from the beginning** also where a function comes first. `app.handle()` would take 1.5 µs of
  a request and not 11, and the function would see `req.ip`, `req.get()` and `res.send()` where Express has none of them.

## What is left

Both kinds of server are served, the one whose listener is the application and the one with something in between. What could
follow:

- **Two calls in the bindings** would take work out of the JavaScript:
  - One that sends what the running handler has answered by now (`res.uncork()` or the like). The methods that close
    connections would need no turn of the loop, and `process.exit()` would lose no answer, also after a body was read.
  - `app.closeIdleConnections()` with a flag for the connections that have not asked yet. On Node 26 the layer would not have
    to keep an object, a callback and an entry of a `Set` for each connection.
- **The two tables of `GET /api/users/:id` once more**: they are from before the last two changes to the JavaScript. That of
  the 21 scenarios is from after the first (`app.handle()` within V8's budget), that of supertest from after both (the
  constructors that the servers of one application share).
- **macOS** was not tried, all of this ran on Linux. The code leaves out Windows only, and asks for no more than POSIX has.

## Reproduce

```sh
node tests/express/take-over.js                      # [part of a name]
LIVES=5000 node tests/express/take-over-random.js    # SEED=, STEPS=
node tests/express/run.js --node-http                # the server taken over; --bridge: node:http
node tests/express/compat/run.js --create-server     # --node-http: the bridge
CREATE_SERVER=1 node tests/express/lifecycle.js      # and cluster, node-server, tracing, upgrade-*, socket-io, connection-random
```
