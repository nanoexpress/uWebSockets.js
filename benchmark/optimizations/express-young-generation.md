# Requests that outlived the young generation (`express-young-generation`)

Area: `src/express/router.js`, where a router makes the `next()` of a request (two lines), the same pattern in
`src/express/lib/on-finished.js`, and `src/express/http.js`, where the emitter of a socket is set up (15 lines). With
them a test, `tests/express/garbage.js`.

Base: `c267d242` with the fourteen trees that wait on it, `uWebSockets` at `269eb93` with its two. Engines: Node
26.15, 24.23 and 22.23 (V8 14.6, 13.6, 12.4). Nothing native changed.

## In short

V8 collects its young generation often and cheaply, because it only looks at what is reachable from the roots **and
from the old generation**, and it does not ask whether an old object is itself alive: that is a full collection's
question. An old object that is dead and still points to a request keeps the request, with all that hangs on it,
through every young collection. The layer made such objects in two places, and with them each request was copied
twice, went to the old generation and waited there for a full collection. Neither showed in a test of behaviour, and
the second one showed in no benchmark either.

**1. The `next()` of a router, for the first thousands of requests of a process.** A JSON body of 100 kB then cost
more on this package than on Express, and the collector stopped the server for 23 ms at a time.

| JSON `POST` through `express.json()`, 32 connections | before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: |
| 219 B, the first 0.7 s of a server: requests per second | 11,704 (10,856–12,643) | 15,097 (14,090–15,429) | 4,185 (3,803–4,338) |
| CPU per request, µs | 85.34 (78.78–91.93) | 66.22 (64.80–70.77) | 238.91 (230.49–256.42) |
| 2 kB, the first 0.7 s: requests per second | 8,314 (8,194–8,377) | 11,434 (10,629–11,609) | 3,816 (3,762–3,888) |
| CPU per request, µs | 120.21 (119.28–121.92) | 87.44 (86.08–94.07) | 262.22 (257.14–265.68) |
| 16 kB, seconds 1.5 to 4.5: requests per second | 3,062 (3,047–3,187) | 4,666 (4,556–4,755) | 3,384 (3,354–3,406) |
| CPU per request, µs | 326.41 (313.77–327.97) | 214.21 (210.29–219.06) | 295.49 (293.56–298.13) |
| 100 kB, seconds 1.5 to 4.5: requests per second | 666 (652–668) | 1,039 (1,008–1,041) | 892 (875–913) |
| CPU per request, µs | 1,500.29 (1,496.57–1,531.50) | 960.28 (959.37–962.18) | 1,107.82 (1,094.94–1,132.97) |

**2. The listeners of a socket, for as long as the server runs**, where a connection had waited for its request and
something listened on the socket for the time of the request: `morgan`, `on-finished`, `res.sendFile()`,
`res.download()`. Here "before" already has the first change.

| JSON `POST` behind `morgan('tiny')`, 4,000 connections, 8 of them with a request, seconds 1.5 to 4.5 | before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: |
| 219 B: requests per second | 10,322 (8,242–10,832) | 12,686 (12,054–12,957) | 4,723 (2,817–4,834) |
| CPU per request, µs | 95.65 (91.04–118.94) | 77.80 (75.88–81.51) | 209.08 (202.99–235.18) |
| 2 kB: requests per second | 7,514 (6,872–7,662) | 10,314 (9,771–10,455) | 4,097 (3,917–4,437) |
| CPU per request, µs | 131.12 (127.99–141.40) | 95.93 (94.55–101.18) | 237.58 (220.42–245.71) |
| 16 kB: requests per second | 2,843 (2,755–2,887) | 4,323 (3,712–4,394) | 2,342 (2,243–2,436) |
| CPU per request, µs | 349.44 (346.01–359.88) | 230.78 (226.86–264.91) | 421.80 (409.25–433.87) |
| 100 kB, 256 connections: requests per second | 630 (618–646) | 1,002 (999–1,003) | 874 (863–874) |
| CPU per request, µs | 1,587.05 (1,548.25–1,618.83) | 997.95 (997.32–1,001.00) | 1,144.70 (1,143.85–1,158.47) |

What the collector took (`--trace-gc`, its pauses by kind, per request):

| | before: young collections, full ones | now | Express |
| --- | ---: | ---: | ---: |
| 1: 100 kB, the first 3 s | 464.4 µs (37 of 23.2 ms), 53.8 µs (10) | 25.8 µs (151 of 0.47 ms), 1.6 µs (1) | 22.5 µs (75 of 0.72 ms), 9.8 µs (2) |
| 1: 16 kB | 82.9 µs (35 of 21.1 ms), 7.3 µs (14) | 7.3 µs (326 of 0.30 ms), none | 7.5 µs (117 of 0.56 ms), 0.7 µs (1) |
| 1: 2 kB | 8.0 µs (26 of 10.5 ms), 0.6 µs (5) | 2.2 µs (232 of 0.37 ms), none | 4.5 µs (103 of 0.74 ms), 0.5 µs (1) |
| 2: 16 kB, 4,000 connections, the first 4 s | 63.1 µs (107 of 5.9 ms), 5.0 µs (8) | 6.0 µs (166 of 0.49 ms), 0.5 µs (1) | 17.4 µs (43 of 2.1 ms), 1.6 µs (1) |
| 2: 2 kB, 4,000 connections | 20.8 µs (54 of 10.0 ms), 1.5 µs (7) | 2.4 µs (94 of 0.78 ms), 0.2 µs (1) | 6.8 µs (34 of 2.1 ms), 1.5 µs (2) |

Where neither applies, a request costs what it did, or 1 % more: see "What it costs" below.

## The first: a function made in the old generation

A request that goes through a router is a `Walk`: its state, and the one function made for it, `next()`. The
constructor ended with

```js
this.next = (err) => advance(this, err);
```

V8's parser marks a function literal that is **assigned straight to a property** as one to allocate in the old
generation (`CheckAssigningFunctionLiteralToProperty` in `src/parsing/parser.h`: `left->IsProperty() &&
right->IsFunctionLiteral()` → `set_pretenure()`, for `=`, `||=`, `&&=` and `??=`; the interpreter then makes the
closure in a call to the runtime, `Runtime::kNewClosure_Tenured`, where it otherwise has a builtin; V8 14.6). That is
right for what the pattern usually is, a method set up once: `Thing.prototype.run = function () {}`. Here it runs for
each request.

The closure itself is small and not the matter. It points to its context, that to the walk, that to the request and
the response, and they to everything an application hangs on them: `req.body`, `req.user`, `res.locals`. All of those
are young, and the dead `next()` in the old generation kept them.

With `%InYoungGeneration` (`--allow-natives-syntax`) in a middleware:

```
request 5:     req true, res true, next false
request 2000:  req true, res true, next false
request 20000: req true, res true, next true
```

and for each way of writing it, at first and after 200,000 calls, the same on Node 22, 24 and 26:

| how the function is made | at first | once optimized |
| --- | --- | --- |
| `o.p = () => {}`, `o.p = function () {}`, `o[k] = () => {}`, `this.p = () => {}` in a constructor, `o.p ??= () => {}`, `o.p = async () => {}` | old | young (`o.p = () => {}` on Node 26: still old) |
| `const f = () => {}; o.p = f`, `o.p = cond ? () => {} : null`, `{ p: () => {} }`, `{ m() {} }`, a class field, an argument, a returned function, `f.bind(o)` | young | young |

How long it lasted, for an application of one middleware and one route that is sent `GET /`: the first 16,919
requests on Node 26, 11,488 on Node 24, 4,986 on Node 22. Then V8's optimizing compiler has the code and makes the
function young, until the process starts again. A server with little traffic stays there for hours, one that is
started for each job for good.

**The change:**

```js
const next = (err) => advance(this, err);
this.next = next;
```

The function is the same and is now made young, from the first request on. (It also has a name now, `next`, as the
one of Express has.) `src/express/lib/on-finished.js` had the pattern in a branch for messages without a socket, as
on-finished has it, and got the same two lines.

All JavaScript of the package was searched with a parser for a function literal assigned to a property inside a
function: 21 places, these two on the way of a request, the others where a server, an application or a listen
socket is set up, where the old generation is the right place.

## The second: the table of listeners that a socket had

`on-finished` learns that a response is done from the response, and that its client is gone from the socket: it adds
a listener for `'error'` and one for `'close'` to `res.socket`, and removes both when the response has finished.
`morgan` uses it for every request, and the layer's `res.sendFile()` and `res.download()` do.

An emitter of Node keeps its listeners in `this._events`. When the only listener of an event is removed
(`EventEmitter.prototype.removeListener`, the same in Node 22, 24 and 26):

```js
if (this[kShapeMode]) {
  events[type] = undefined;
} else if (this._eventsCount === 0) {
  this._events = { __proto__: null };
} else {
  delete events[type];
}
```

With its last listener an emitter takes a **new** table and leaves the old one as it is: with the listener it is
about to forget still in it. The layer has one socket object for all requests of a connection. Between two requests
its table is empty and waits with the connection; after two young collections, or a full one, it is in the old
generation. The next request puts its listeners there, takes them away, and the socket gets a new table. The old one
is dead, and old, and points to the two listeners, they to on-finished's state, that to the response, the request and
`req.body`.

So it needs a connection that waits for longer than two young collections take, which no benchmark with a few
connections and one request behind the other has, and every server with clients has. Of eight requests on a
connection, the first after a full collection stayed (`A` is alive after two young collections):

```
on-finished on the response:   --------  A-------  A-------      (three rounds, a full collection before each)
```

and with one connection for each of the eight, as `tests/express/garbage.js` now sends them, all eight.

Node's own sockets do not have this: a stream sets `_events` up before the emitter's constructor runs, with its usual
events as fields that are `undefined`, and the emitter then takes the first branch above (`kShapeMode`). A
`net.Socket` of Node 22, 24 and 26 has the fields `close`, `error`, `prefinish`, `finish`, `drain`, `data`, `end` and
`readable` from the start, and after a listener was added and removed, `_events` is the same object and the field is
`undefined`. So Express on `node:http` passes the test, and the layer did worse than it here.

**The change:** the layer's socket is set up the same way.

```js
function SocketEvents() {
    if (!isBun) {
        this._events = { __proto__: null, close: undefined, error: undefined, prefinish: undefined, finish: undefined, drain: undefined, data: undefined, end: undefined, readable: undefined };
    }
    EventEmitter.call(this);
}
class Socket extends SocketEvents { /* ... */ }
```

The table has no prototype, as it had none. `socket.eventNames()` leaves out the fields without a listener, as the
emitter of Node 24 does and as Node's streams do on Node 22. On Bun a socket is made for each request, and nothing
changes there. An application that calls `socket.removeAllListeners()` gets the emitter's old way back for that
socket, as it does with a socket of Node.

## What it costs

**The first change.** V8 sizes the young generation by what survives it. While requests survived, it grew to 26 MB,
and stayed there when the optimizing compiler had ended the cause; now it stays at 4 MB, as it does under Express. The
standard `post-json` scenario of `benchmark/express` (200 bytes of JSON, 100 connections), measured from second 4 to
second 10 of a server, five servers each in turn:

| | before | now |
| --- | ---: | ---: |
| requests per second | 23,869 (21,736–24,238) | 22,355 (19,772–23,227) |
| CPU per request, µs | 41.89 (41.26–46.01) | 44.73 (42.55–49.90) |
| instructions per request | 52,828 | 53,486 |
| young collections in the 6 s | 21 to 23, of 0.67 ms | 132 to 155, of 0.40 ms |
| their pauses per request, µs | 0.11 | 0.43 |

The ranges overlap, and what a server gets differs more from one start to the next than the two differ; "now" was the
slower one in four of the five pairs. The instructions are 1.2 % more. A collection of little garbage costs its
set-up, and V8 runs it on helper threads beside the main one, which on the single core this benchmark gives a server
is time taken from requests.

`--min-semi-space-size=16` on the command line of `node` (V8's flag; `NODE_OPTIONS` does not take it) gives the large
young generation from the start. Five servers each in turn, 5 s measured after 4 s, the layer as it is now:

| | as it is | `--min-semi-space-size=16` | `=32` |
| --- | ---: | ---: | ---: |
| `text`: CPU per request, µs | 18.60 (16.54–20.48) | 17.89 (17.25–19.09) | 17.31 (16.67–18.75) |
| instructions per request | 22,304 | 21,697 | 21,663 |
| young collections in the 5 s | 269 | 42 | 22 |
| `router`: CPU per request, µs | 24.30 (23.47–24.62) | 23.56 (22.32–25.51) | 24.42 (21.46–25.38) |
| instructions per request | 28,664 | 27,678 | 27,616 |
| `post-json`: CPU per request, µs | 43.07 (41.65–44.78) | 44.84 (41.64–45.99) | 44.83 (41.86–45.88) |
| instructions per request | 53,570 | 53,036 | 52,888 |
| memory of the server, MB | 64 to 71 | 87 to 91 | 112 to 117 |

The flag takes back the 1 to 3 % of instructions, for 23 MB of memory; in CPU time only the plainest answer shows
it, the others are within what two starts differ by. `--single-threaded-gc` and `--no-parallel-scavenge` made no
difference that three starts could show. So the guide names the flag for a server of small answers that has the
memory, and recommends none. What the same change does to large responses, where it was found a second time, is in
[express-large-responses.md](express-large-responses.md): a server that answers with 100 kB of JSON takes 70 MB
where it took 207.

**The second change** is paid once for each connection, when its socket object is made. Where connections do not
wait, or nothing listens on the socket, before and now are within what two starts differ by (CPU per request, µs,
three servers each in turn):

| | before | now |
| --- | ---: | ---: |
| behind `morgan`, 32 connections, one request behind the other: 2 kB | 85.29 (84.31–103.04) | 85.41 (82.27–86.15) |
| 16 kB | 244.45 (230.45–244.53) | 235.74 (233.56–238.88) |
| 100 kB | 956.41 (951.89–991.20) | 979.06 (967.75–994.59) |
| without `morgan`, 4,000 connections that wait: 219 B | 57.64 (56.30–59.94) | 59.41 (59.15–60.39) |
| 16 kB | 224.63 (220.90–236.13) | 213.33 (209.16–213.93) |

## Checked

- `tests/express/garbage.js` (new): each of the 42 requests of `tier-up.js`, and one behind `morgan` (new there
  too), goes to a server of its own whose first middleware hangs 0.3 MB of objects on the request and as much on
  `res.locals`. Three rounds of eight requests, each round after a full collection, each request on a connection of
  its own that was there before; then two collections of the young generation (`gc({ type: 'minor' })`) must have
  freed them. The limit is 2 MB of the 4.6 MB of a round.

  | | fail | left after two young collections |
  | --- | ---: | --- |
  | before | all 43 | 4.8 to 4.9 MB |
  | with the first change | 3: `res.sendFile()`, `res.download()`, `morgan` | 4.8 MB each |
  | now, on Node 22, 24 and 26 | none | 0.1 to 0.4 MB |
  | Express 5.3.0 on `node:http`, Node 26 | none | 0.2 to 0.3 MB |

  Skipped on Bun: `gc()` with a kind is V8's.
- `tests/express/tier-up.js` with the request behind `morgan`: no function is put off or deoptimized again and again,
  on Node 22, 24 and 26.
- Express's own suite: 1261 of 1261 on Node 22, 24 and 26, and on Node 26 served by `node:http`; on Bun 1251 and the
  10 that failed before. The harness, all as before: 302 of 312 scenarios the same on Node 26 and 300 on Node 22, 296
  over TLS, 198 on Bun, the others as `known.js` lists them; 312 of 312 where `node:http` serves.
- The tests of connections and sockets (`connection-random.js`, `upgrade-random.js`, `upgrade-tls.js`, `socket-io.js`,
  `lifecycle.js`, `node-server.js`, `cluster.js`) and `tracing.js` pass on Node 22, 24 and 26; `security.js`,
  `node-headers.js`, `node-prototypes.js`, `uws-app.js` and the tests of the helpers on Node 26 and Bun.

## Method

Bodies: `{"items":[{"id":100000,"name":"item-100000","tags":["a","b"]}, …]}` up to the size; the application is
`express.json({ limit: '64mb' })` and a route that answers the number of items, for the second table behind
`morgan('tiny')` that writes into nothing. The client is a Node process on a core of its own, the whole request in
one write. For the first table it has 32 connections with one request in flight on each. For the second it has 4,000
(256 for 100 kB) and 8 requests in flight: each response is followed by a request on the connection that has waited
longest, so a connection waits for 500 requests of others (32) between two of its own. Before and now are copies of
`dist/` that differ in the files of the change; with Express they take turns on the same two reserved cores, a new
server each time: seven starts for the first 0.7 s, three for the others; medians with lowest and highest. CPU is
what the server process used, user and system, by the responses of the window. The collections are those the server
printed in its first 3 or 4 s, their pauses summed by kind.
