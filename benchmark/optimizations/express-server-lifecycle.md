# Express layer: the server from `listen()` to the end of the process (`express-server-lifecycle`)

Area: the server `app.listen()` returns, apart from how it serves a request: how it listens, alone and in a worker
of node:cluster, the errors of `listen()`, host names, unix sockets, `ref()` and `unref()`, `close()` in every
state, and how the process or a worker thread ends. The measure is Express on node:http, on Node 22, 24 and 26.

Changed: `src/express/server.js` (it only serves now), new `src/express/net-listener.js` (listens and closes on
Node), `src/express/uws-listener.js` (the same on Bun and on Windows) and `src/express/uws-app.js`;
`src/AppWrapper.h` (`app.listen_fd()`, `app.adoptSocket()` on a duplicate, `app.getConnections()`,
`app.closeIdleConnections()`, `app.closeAllConnections()`), `src/addon.cpp` (`us_listen_socket_ref()`,
`us_listen_socket_unref()`, the end of a thread), an accessor each in `App.h`, `HttpParser.h` and
`HttpResponseData.h` of `uWebSockets/src`, `docs/index.d.ts`. Tests: new `tests/express/cluster.js` and
`tests/express/lifecycle.js`, more in `tests/express/uws-app.js`, `tests/api.js` and the type tests.

Engines: Node 26.15, 24.23 and 22.23; Bun 1.4.5. Release builds (`-O3 -flto -march=x86-64-v3`) with gcc 14.2, and
with clang 18 for Node 26. Linux. Compared with `c1aa8cc5` and the three commits after it (submodule `1ebb4ea`).

## In short

"Now" is what Express on node:http does on the same version of Node, but for what "Where it still differs" says.

| | before | now |
| --- | --- | --- |
| node:cluster: 'listening' in the primary, `worker.state` | never; stays `online` | once per worker, with address, port and addressType; `listening` |
| who gets a connection | the kernel spreads them over the listen sockets of the workers (SO_REUSEPORT) | the scheduling policy: round robin by the primary, or `SCHED_NONE`; `exclusive` and `reusePort` as Node means them |
| `worker.disconnect()`, `cluster.disconnect(callback)` | the worker goes on answering and never exits; the callback is never called | no new connections, the requests in flight are answered, the worker exits with code 0; the callback is called |
| `server.unref()`, `ref()` | nothing | the process ends by itself, or stays |
| `listen()` on a server that listens | an 'error' event a tick later, with a message of its own | throws `ERR_SERVER_ALREADY_LISTEN`, or goes unnoticed, where Node does |
| a `listen()` that fails | always EADDRINUSE, without `errno` | Node's error: EADDRNOTAVAIL, EACCES, ENOTFOUND, … |
| `listen(port, 'localhost')` | `address()` gives the name, family IPv4 | looked up, and the address it was bound to: `::1`, IPv6 |
| unix sockets | the file stays after `close()`; a path in use is taken over | the file goes; EADDRINUSE; `readableAll`, `writableAll` |
| `fd`, `backlog`, `signal`, `ipv6Only` of `listen()` | not used | used |
| `close()` | all connections, once no request is in flight | the idle ones at once, the others when they were idle for `keepAliveTimeout`, or with the answer to their next request |
| a worker thread that ends with its server open | Node ends the whole process ("uv_loop_close() while having open handles") | the thread ends |
| `maxConnections` on an app with WebSockets | every WebSocket there ever was counts: after that many, no connection is taken | only open HTTP connections count |

Outside a cluster nothing is paid for it: the same instructions for a request and for a connection. In a worker, a
connection the primary hands over costs about 250 µs of CPU more than one the worker accepts itself, which is
Node's default policy and can be switched off; a request costs nothing more. See "What it costs".

## How it works

### Node binds, uWS accepts

The server is a `net.Server` (`net-listener.js`), and Node's own code does what comes before the first connection:
it takes the arguments of `listen()`, looks the host up, binds, makes the errors, emits the events, removes the
file of a unix socket, and in a worker of a cluster asks the primary. So they are Node's on each version, also
where versions differ: Node 22 cuts the path of a unix socket that is too long and listens there, 24 and 26 refuse
it.

What Node would do last is to have libuv listen. There the handle's `listen()` is replaced: `app.listen_fd(fd,
backlog)` has the uWS app accept on a duplicate of the descriptor Node has bound, and `close()`, `ref()` and
`unref()` of the handle act on that listen socket as well. So no connection becomes a socket of Node, and the path
of a connection and of a request is the one of before. uSockets listens only where it has bound itself;
`listen_fd()` does what it does after that, with its internal functions, and uSockets is not changed.

### In a worker of a cluster

With `exclusive` or `reusePort` Node's code binds in the worker, and all is as above. Otherwise it asks the
primary, and gets one of two handles:

- with `SCHED_NONE` one with a descriptor, the listen socket of the primary, which the workers share: uWS accepts
  on it as above;
- with round robin (Node's default except on Windows), one without: the primary accepts, and sends each connection
  to a worker. The worker hands it to uWS on a duplicate of its descriptor (`app.adoptSocket(fd, undefined, true)`)
  and closes Node's: two owners, two descriptors.

node:cluster knows the server now, since it is a `net.Server` that listened through it, so 'listening', the states
and the disconnect are its own. Its disconnect calls `server.close()` and waits for 'close', which comes after the
last connection.

A worker that exits as soon as `server.close()` calls back can lose a connection, on node:http as here: the primary
has sent it, the worker ends before it reads it, and the primary does not take it back, so the client waits until
its own timeout. With 4 and with 16 clients that open a connection for each request, that were 32 requests in 240
reloads on node:http and 30 in 240 here (Node 22, 24 and 26 together). A worker that calls `worker.disconnect()`
before it exits waits for an answer of the primary: none in 800 reloads there, and none in 920 here. With
`SCHED_NONE` the workers accept from one queue, and none was lost here however the worker exits (49,038 requests in
180 reloads).

### close()

`close()` closes the connections that have all they asked for, as node:http does. Any other gets its answer and
then stays for a next request, which is answered with `Connection: close`, or until it was idle for
`keepAliveTimeout` (5 s). uWS had no way to close one connection that has no request; the app has one now
(`closeIdleConnections()`), with the number of connections left for the server to know when it is done. On an app
the caller gave (`app.listen(uWS.SSLApp(…), port)`) all this concerns the HTTP connections to the port of that
`listen()`, and neither its WebSockets nor its other listen sockets.

### An answer, and the end in the same turn

`res.send('bye'); server.close();` in a handler lost the answer, and so did the same in a promise, at 'finish', or with
`process.exit()`: what a handler answers uWS sends when the handler has returned, with the ticks and microtasks it left,
and by then the connection was closed, or the process gone. `close()`, `closeIdleConnections()` and
`closeAllConnections()` that come after an answer in its turn now close when that is over, and at `'exit'` the connection
of the request that is worked on sends what it has. An answer that comes after a request body was read is still lost when
the process ends in its turn. It had been so on this server from the beginning, and was found with the servers of
[express-create-server.md](express-create-server.md), which says how the layer knows whether a handler still runs, and has
the checks.

### listen() again

`close(callback)` followed by `listen()` in the same turn of the loop: the callback and 'close' are of that
`close()`, and come before 'listening', as on node:http. On an app the caller gave the connections were counted a
turn of the loop later, and a server that listened again by then never said that it had closed. They are counted in
`close()` itself now, and again when as many have closed as there were.

A `listen()` without an app is on the one the caller gave last. A server that had listened on an SSLApp
(`app.listen(uWS.SSLApp({ … }), port)`), was closed and listened again with `listen(port)` served plain HTTP on that
port, from an app of its own. The app stays the caller's and keeps the application as its route after `close()`, and a
server of node:https stays one, so the server goes on with it. The other choice was to refuse: then a program that
opens its server again, or tries again after EADDRINUSE, would fail where it can go on. Another app given later takes
its place, and one that the caller closed is opened again. Four cases in `tests/express/lifecycle.js`, for an app of its
own, one given and one for TLS; the compatibility harness had two known differences over TLS for it, which are gone.

### 'request', 'connection', and what ends a server by its sockets

Found with the programs that are built on a server of node:http (`tests/express/compat/scenarios/software`), after
the rest of this page.

The application is a listener of 'request', as with `http.createServer(app)`: `server.listeners('request')` has
it, and what wraps the listeners of a server finds it. @godaddy/terminus puts its health checks there; with no
listener to wrap, their paths answered 404. While the application is the only listener it is called directly,
without `emit()`; with others, or once it was removed, 'request' is emitted and the listeners run in their order.

'connection' is emitted when a connection opens, with the socket that all of its requests have
([express-connection.md](express-connection.md)). stoppable, @godaddy/terminus, http-terminator,
http-graceful-shutdown and the drain plugin of Apollo Server note each socket at 'connection' and each request at
'request', to end the idle sockets at once and the others with their answers. Without the event they counted
requests on sockets they had never seen, and kept every one: with stoppable the heap grew from 6 MB to 1,052 MB in
400,000 requests (now it stays near 6 MB; Express has about 9), and none of them could end a request that
outlasts its timeout.

Bun.serve tells of no connections: there the event comes with a socket for each request, ahead of 'request', once
something has listened for it. Such a socket closes with its response, has the response as `_httpMessage`, and one that
a listener destroys closes its connection before the application is called. Whether something listens is noted when the
listener is added ('newListener'), not asked at each request: to V8 the listeners of an emitter are a dictionary, and
to look there for a name that is not in it took about 130 instructions per request, more than the rest of this
together (see "What it costs").

These programs end a server by ending its sockets, each when its answer is out. `stop()` of stoppable with one
connection that waits for its answer took 5,072 ms, the `keepAliveTimeout` that `close()` leaves such a connection,
and took 72 ms with the event, as on Express (71 to 73).

### unref(), and a thread that ends

An open listen socket is a poll handle on Node's loop, found by its descriptor and unreferenced like any handle. A
thread that ended with such a handle open, by `terminate()`, by `process.exit()`, or on its own now that `unref()`
works, took the process with it: Node checks that a loop has no open handles when it closes it. The addon closes
its apps when the environment ends, as Node closes its own handles; no handler is called then.

A thread that ends while requests come to it took the process with it in another way, with `abort()`: the handler
that Node.js cut, or no longer called, had returned without a response. That is the raw API's, and is in
`raw-api.md` ("A thread that ends while it serves"); the probe for it here gives what Express on node:http gives.

### Bun, and Windows

Bun has no such handles, and on Windows Node gives no descriptors. uWS binds there itself, as before
(`uws-listener.js`); the rest was brought as near as it goes: names are looked up, the error of a failed `listen()`
is asked of Node's `net` with the same arguments (only then), `ERR_SERVER_ALREADY_LISTEN` is thrown, and in a
cluster a worker whose channel closes closes its server and exits.

## What it costs

Node 26, gcc, 32 connections, 9 interleaved rounds of 3 s, server and client on a core each; median (min–max), no
errors. In the cluster rows primary and worker share one core.

| | | requests/s | CPU µs per request, all processes | instructions per request |
| --- | --- | ---: | ---: | ---: |
| no cluster, one request per connection | before | 16,496 (15,819–17,097) | 60.22 (57.90–62.80) | 46,974 (45,925–47,502) |
| | now | 16,284 (15,293–16,907) | 60.80 (58.75–64.95) | 47,034 (46,156–48,016) |
| no cluster, keep-alive | before | 35,743 (34,007–37,972) | 27.89 (26.25–29.41) | 31,821 (31,713–32,211) |
| | now | 35,544 (33,878–37,333) | 28.04 (26.87–29.52) | 31,836 (31,619–31,966) |

| one worker | | requests/s | CPU µs per request, all processes | of them the primary |
| --- | --- | ---: | ---: | ---: |
| round robin, one request per connection | before ¹ | 16,287 (16,100–16,687) | 60.99 (59.33–61.46) | 0 |
| | now | 3,215 (3,169–3,261) | 311.78 (305.70–315.68) | 125.22 |
| | node:http | 2,420 (2,376–2,442) | 413.22 (408.19–419.47) | 133.79 |
| `SCHED_NONE`, one request per connection | before ¹ | 16,369 (15,406–16,810) | 60.48 (58.69–64.48) | 0 |
| | now | 16,202 (15,499–17,008) | 61.10 (58.07–63.88) | 0 |
| | node:http | 5,598 (5,180–5,822) | 178.05 (170.62–192.41) | 0 |
| round robin, keep-alive | before ¹ | 37,725 (33,024–41,539) | 26.42 (23.99–30.28) | 0 |
| | now | 38,791 (36,777–41,268) | 25.78 (24.23–27.10) | 0 |
| | node:http | 12,781 (12,226–13,066) | 78.24 (76.54–81.79) | 0 |
| `SCHED_NONE`, keep-alive | before ¹ | 40,484 (33,237–43,463) | 24.70 (23.01–30.09) | 0 |
| | now | 39,620 (37,534–41,192) | 25.16 (24.28–26.55) | 0 |
| | node:http | 12,942 (12,515–13,543) | 77.45 (73.84–79.91) | 0 |

¹ The worker listened itself, whatever the policy.

Outside a cluster, with `SCHED_NONE`, and per request on an open connection, nothing differs beyond the noise. The
handover of round robin is Node's: the primary accepts, writes a message and passes the descriptor over the
channel, the worker reads it. For many short connections the policy is the thing to change.

The application as a listener, 'connection', and a request that has no `body` and no `route` until they are set
(found with the same programs: `'body' in req` is how middleware asks whether a body parser has been there).
`benchmark/express`, the layer over the addon, Node 26, gcc; instructions per request, median (min–max) of 15
rounds in five runs before, and of 9 rounds in three runs for the other two:

| | before | now | with a look into the listeners for 'connection' at each request |
| --- | ---: | ---: | ---: |
| text | 21,296 (21,260–21,355) | 21,292 (21,265–21,308) | 21,421 (21,384–21,427) |
| middleware | 22,772 (22,746–22,785) | 22,830 (22,805–22,858) | 22,949 (22,896–22,966) |
| params | 24,655 (24,566–24,720) | 24,733 (24,686–24,793) | 24,875 (24,732–24,917) |
| post-json | 52,400 (52,283–52,789) | 52,518 (52,393–52,932) | 52,601 (52,498–52,913) |

The smallest request costs what it did. The others cost 58 to 118 instructions more, 0.2 to 0.3 %, which for
`params` and `post-json` is inside what the runs of one build differ by, and for `middleware` just outside. It
came with `body` and `route`: a request gets them as new fields when they are set, as on node:http, and no longer
has them from its constructor. V8 still keeps `route` in the object (`%DebugPrint`: 27 fields in the object, none
outside it). Setting `req.params` ahead of `req.route` in the router, so that this store sees one hidden class,
changed nothing (`middleware` 22,834) and was dropped. CPU time per request does not differ beyond the noise.

A process that makes and closes 6,000 servers grows from 88 to 405 MB (before: from 86 to 374, on node:http from 82
to 142): the addon frees no app before its thread ends, which is older than this work. Descriptors do not grow.

## How it was checked

- **node:cluster** (`tests/express/cluster.js`): 17 programs, each on Express over node:http and on this package,
  and what the primary and the workers see compared: the events with their addresses, the states, who answered each
  of 60 requests, both policies, plain and TLS, the disconnect of a worker with a request in flight and of all, a
  worker killed, the primary dying, `exclusive`, `reusePort`, a port in use, a unix socket, and rolling reloads. On
  Node 22, 24 and 26.
- **A rolling reload under load**: three workers are replaced one after the other, while keep-alive clients and
  clients with one request per connection go on. By `disconnect()`, over TCP and over TLS, and by a signal on which
  the worker closes its server, disconnects and exits, as with pm2. No request failed in ten runs of the three on
  each of Node 22, 24 and 26: 185,418 requests, of which 110 were asked again, as a client must when the server
  closed a kept connection at that moment. The slowest old worker was gone after 54 ms. On node:http the reload by
  `disconnect()` did not end within 40 s: its workers stay as long as busy keep-alive clients do. pm2 itself was
  not run: its steps were read in its source (7.1.4) and are done by the test.
- **Everything else** (`tests/express/lifecycle.js`): 49 probes, each a process of its own on both engines:
  addresses, errors (class, code, message, first line of the stack, fields and their order), the order of events,
  `close()` in every state, descriptors, `signal`, whether the process ends, unix sockets, worker threads. On Node
  22, 24 and 26.
- **What ends a server by its sockets** (`tests/express/compat/scenarios`): `software/stoppable`,
  `software/terminus`, `software/http-terminator`, `software/http-graceful-shutdown`,
  `software/apollo-server-drain` and `api/server-connections`, each on Express over node:http and on this package,
  plain and over TLS; what still differs there is in `tests/express/compat/known.js`.
- **Memory and descriptors**: AddressSanitizer and UndefinedBehaviorSanitizer over these, the raw API's tests, the
  compatibility harness, and two fuzzers: one against a model of which connection is idle, busy or half asked
  (62,065 requests, 24,718 calls of the new functions from handlers, aborts and the filter: no difference), one in
  which the connections `closeAllConnections()` closes upgrade, answer and close others in their abort handlers
  (17,000 aborts). No report. Descriptors: 20 before and after 10,000 connections handed over, and after 2,000
  `listen_fd()` and `close()`; 19 after 120 threads that ended with their server open.
- **Suites**: Express's own 1,261 of 1,261 on Node 22, 24 and 26; the compatibility harness one scenario more than
  before (195 of 205 on Node 24 and 26, 192 on Node 22: `api/shutdown-keepalive`, the `close()` above), 136 on Bun
  as before; the security, header, prototype, library and type checks as before.

## Tried and dropped

- **Connections accepted by Node and handed to uWS in JavaScript**, also outside a cluster. It needs no
  `listen_fd()`, but a connection cost 97 µs instead of 66, and 63,500 instructions instead of 47,700.
- **The primary's connections taken over without a duplicate.** Node closes the descriptor it owns, and has no way
  to give it up.
- **Closing at `close()` the connections that have not asked for anything.** Node does from 26 on, and fails the
  first request of a client that has just connected: in the reloads by signal above, node:http on Node 26 reset 62
  of 191,502 requests, on Node 22 and 24 none of 146,380, and this package none of 234,217. They stay open here, on
  all versions, and their first request is answered with `Connection: close`.
- **`closeAllConnections(port)` that begins anew after each connection**, since closing one may close or upgrade
  others. With 4,000 connections on each of two ports it held the loop for 13.8 s. uSockets keeps an iterator in
  its list for that case: 62 ms.

## Where it still differs

- **Round robin costs** what the table says. For many short connections: `cluster.schedulingPolicy =
  cluster.SCHED_NONE` before the first `fork()`, or `NODE_CLUSTER_SCHED_POLICY=none`. `listen({ port, reusePort:
  true })`, the way of "before" in the table, is as fast, but each worker has a queue of its own there, and one
  that stops resets the connections that wait in it: 25 of 16,729 requests in 60 reloads, on node:http 78 of
  34,368.
- `close()`: a client that goes on asking keeps its connection, and with it the worker of a cluster, on node:http;
  here the first request after `close()` is the last. A connection that has not asked yet stays open (above); if it
  never does, uWS closes it after 10 to 12 s. An answer that has ended but is not sent yet arrives whole; node:http
  cuts it, on all three versions.
- An open WebSocket of an app given to `listen()` is none of the server's connections: `getConnections()` and
  `maxConnections` leave it out, and 'close' does not wait for it. On node:http it is one, whatever library serves
  it.
- Under Bun 'connection' comes once for each request, not once for each connection, and the requests of one
  connection have a socket object each: who counts connections by it counts requests in flight. No 'drop' event. No
  connection becomes a socket of Node (`tests/express/compat/known.js`).
- A socket that is ended after its answer, on a server that closes, closes all idle connections of that server,
  not its own alone.
- Requests pipelined behind the one that is answered with `Connection: close` are dropped; the client asks again.
- TLS session tickets: each worker has its own keys, so a client that comes to another worker makes a full
  handshake. node:cluster gives its workers common ones; an app of uWS has no way to set them yet.
- **Windows**: not compiled or run here. The workers share the port as before, the primary hears no 'listening',
  `close()` waits for all requests. **macOS**: not run; the code is the one of Linux.
- **Bun**: of 44 probes 18 give what they give on node:http (before: 13 of 43), and 23 with the two functions
  `unref()` needs in the adapter (`src/bun.js`), which are a change of their own. `signal`, `backlog`, `fd`,
  `reusePort` and `ipv6Only` are not used, some errors are Bun's, `close()` waits for all requests,
  `getConnections()` counts requests, and an open connection does not hold an unreferenced server's process.
  Since the fifth round of `bun-parity.md` the adapter has those two functions and `closeIdleConnections()`, which
  closes only the idle connections, as on Node: 33 of the 49 probes of now give what Bun's node:http gives (25
  without them). Of the 16 others, Bun's node:http, the reference there, differs from Node's in 13 (its errors,
  no check of the port, a crash on two `listen()` in a tick or on some names, `listening` after `close()`, not an
  `http.Server`), and in three `close()` of the app, `stop(true)` of Bun, ends all connections at once: one that
  has not asked yet is not answered, and an answer still on its way is cut.
- What it leans on: `net-listener.js` on four members of `net.Server` that Node keeps for those who wrap it
  (`_listen2`, `_handle`, `_connections`, `_emitCloseIfDrained`), the same on Node 22, 24 and 26; `AppWrapper.h` on
  uSockets' `internal/internal.h`. The tests above fail when one of them changes.

Older defects of the raw API found on the way, not changed:

- `res.upgrade()` of a connection that just closed, from the filter's call with -1, which comes before `onAborted`,
  ends the process.
- `app.filter()` is not told when a connection becomes a WebSocket, so who counts by it counts too many.
- `app.close()` leaves connections open when a handler it calls closes another one: 8 of 10 in a test. The loop is
  uSockets' own (`us_socket_context_close`); the one of `closeAllConnections()` does not have this.

## For applications: node:cluster and pm2

An application that runs on node:cluster, or in pm2's cluster mode, needs no change. `app.listen()` listens through
the primary: the workers share the port, the primary spreads the connections, `cluster.on('listening')` and
`worker.state` say when a worker is ready, and `worker.disconnect()` takes no new connections, answers the requests
in flight and lets the worker exit. `pm2 reload` relies on it: it starts the new worker, waits until it listens,
and sends the old one SIGINT, then SIGKILL after `kill_timeout` (1.6 s). As with node:http, the application has to
close the server on that signal, or the requests in flight are lost:

```js
const { worker } = require('node:cluster');

const server = app.listen(port);
process.on('SIGINT', () => server.close(() => {
    if (worker === undefined) process.exit(0);
    worker.once('disconnect', () => process.exit(0));
    worker.disconnect();
}));
```

A worker that exits without `worker.disconnect()`, as many guides have it, does not wait for the primary: a
connection that comes in at that moment can stay without an answer, on node:http as here.

Two things differ from node:http. After `close()` a connection is closed with the answer to its next request, so a
worker does not wait for keep-alive clients that go on asking. And the primary's round robin costs four times what
the rest of a short connection does: an application with many of them does better without it (`cluster.SCHED_NONE`,
or `NODE_CLUSTER_SCHED_POLICY=none` in the environment of the primary). WebSockets of an app given to `listen()`
stay open after `close()`: a worker that does not exit itself lives until the app closes them. On Windows and on
Bun the workers listen each for itself.

## Reproduce

```bash
node tests/express/cluster.js        # --only <text> for one program, VERBOSE=1 for what each side saw
node tests/express/lifecycle.js      # the unix sockets are skipped where binding one is refused
node tests/express/uws-app.js && node tests/api.js
```
