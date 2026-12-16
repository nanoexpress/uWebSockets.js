# Express layer: tracing and APM (`express-tracing`)

Area: what OpenTelemetry, dd-trace, Sentry and tools like them learn of a request that `app.listen()` serves. The
measure is the same program on Express 5.3.0 over node:http, on Node 22, 24 and 26.

Changed: `src/express/server.js` (the diagnostics channels, a patched `emit()`), `src/express/uws-listener.js` (an
instance of `http.Server` on Bun and Windows too), `src/express/http.js` (the AsyncLocalStorage of the events of a
request), new `src/express/router-tracing.js` with its calls in `router.js` and `router-layer.js` (the channel of the
routers), `src/AppWrapper.h` (`enterWith()` on Node 22). Test: new `tests/express/tracing.js`, with the tools as test
dependencies. The same patch has two fixes of `listen()` that are not about tracing: see "listen() again" in
[express-server-lifecycle.md](express-server-lifecycle.md).

Engines: Node 26.15, 24.23 and 22.23; Bun 1.4.5. gcc 14.2 release builds, AddressSanitizer with
UndefinedBehaviorSanitizer for Node 22, whose addon alone changed. Compared with `c267d242`.

## In short

| | before | now |
| --- | --- | --- |
| OpenTelemetry's `instrumentation-http` | no server span, no metric, no trace in a handler; an incoming `traceparent` ignored | the spans, attributes, parents, errors and metrics it makes with Express on node:http, over TCP and TLS |
| its `instrumentation-express` | not applied | given the package by hand (a line, below): the spans of each middleware and handler, `http.route`, server spans named `GET /users/:id` |
| dd-trace, Sentry | nothing of a request | the same spans and transactions, the context in the handlers, `traceparent` and `sentry-trace`; names of routes with a few lines, below |
| the diagnostics channels of node:http | silent | published where Node does, with what Node's messages carry |
| the channel of Express's routers, `express.router.request` | not there | as router 2.3 publishes it |
| `AsyncLocalStorage.enterWith()` in a handler, Node 22 | the store stayed for every later request, of any client | ends with its request |
| a request without a tool, Node 26 | `text` 21,349 instructions, `post-json` 53,222, a small body read as a stream 39,316 | 21,450, 53,280 and 41,420 |

## For users

Load the tool first, as with Express (`node --require ./tracing.cjs app.js`): it patches what is loaded after it. The
server spans, their context and the metrics of requests then come by themselves.

What a tool knows of Express itself it does not find. It looks for a module named `express` of version 4 or 5, or for
files of Express, and this package is neither: not under another name (`require('uWebSockets.js')`), and not under
the name `express` (an alias or an override of npm), as its version and its files are its own. So both ways to move
need the same:

```js
// OpenTelemetry: the instrumentation is given the package. Spans, names and http.route are those of Express then
const express = new ExpressInstrumentation();
registerInstrumentations({ instrumentations: [new HttpInstrumentation(), express] });
for (const definition of express.getModuleDefinitions()) definition.patch(require('express'));
```

The other tools hook into Express's files and cannot be given another package. The routers publish each call of a
handler on the tracing channel `express.router.request`, as those of Express 5.3 do, and that has what they miss:

```js
const { tracingChannel } = require('node:diagnostics_channel');

// dd-trace: the resource "GET /users/:id" and the tag http.route
tracingChannel('express.router.request').start.subscribe(({ req }) => {
    if (req.route) tracer.scope().active()?.setTag('http.route', req.baseUrl + req.route.path);
});

// Sentry: the transaction "GET /users/:id"
tracingChannel('express.router.request').start.subscribe(({ req }) => {
    if (!req.route) return;
    const name = `${req.method} ${req.baseUrl + req.route.path}`;
    Sentry.getIsolationScope().setTransactionName(name);
    const span = Sentry.getActiveSpan();
    if (span) Sentry.updateSpanName(Sentry.getRootSpan(span), name);
});
Sentry.setupExpressErrorHandler(app);   // errors, as with Express
```

With `http.createServer(app)` the server is Node's own, and all of this holds by itself but for the names of routes.

**Bun.** Its node:http publishes nothing on the channels, and so does this package there. dd-trace and `@sentry/bun`
patch `Bun.serve()` and trace the server there, one span per request, named after the route uWS has for the
application: `GET /*`. With `@sentry/bun` the path is the name when its `BunServer` integration is left out. The
other things above hold on Bun too.

## How it works

### emit()

While the application is the only listener of 'request' the server calls it without `emit()`. It now compares its
`emit` with that of `EventEmitter` once for each request: when someone has put another there, on the server, on
`http.Server.prototype` or on `net.Server.prototype`, 'request' is emitted through it. Over TLS the server's `emit` is
that of `https.Server`, read when it is called: tools patch both, and know https by whose was called. A response that
no one listens to emits nothing here; with a patched `emit()` it does, as tools wrap or listen to it to end their span.

### The channels

`http.server.response.created`, `http.server.request.start` and, on the response's 'finish',
`http.server.response.finish`, with the request, the response, the socket and the server; `net.server.socket` where
the server emits 'connection'. Each is looked at once for a request and costs nothing else without a subscriber. The
address of a socket is read before the response is out when someone waits for `finish`: uWS does not know it later.

### An instance of http.Server

On Node the server was one already; on Bun and Windows its class is put in front of `http.Server.prototype` now.
What Node has there (`close`, `closeAllConnections`, `closeIdleConnections`, `setTimeout`, `Symbol.asyncDispose`, the
rejection of an async listener) is the layer's or works on it, and the test fails when a version of Node adds a
member that is not accounted for. http-terminator asks for such an instance, and its answers on Bun say
`Connection: close` since: a known difference less in the compatibility harness.

### AsyncLocalStorage

uWS calls JavaScript for no request in particular, where Node has the parser's or the socket's context. So 'end' and
'close' of a request that ended in its handler, 'drain' and what is written after it had no store, and the first
'data' of a body neither. They have that of who ended the response, waits for 'drain' or reads the body now. For the
rest of a body it stays as in Node, where `AsyncLocalStorage.run()` in a middleware does not reach the 'end' of a body
that came later (`express-http-context` shows it, and so does the harness). Under Bun the end of a response waits for
the body of its request, and 'finish' has the store of who called `end()` there too.

Until Node 24 `enterWith()` keeps its store on the object a callback is made for. The addon made all callbacks for
the global object, so the store of one request was there in every later one. It makes them for the response now.

### The channel of the routers

`router-tracing.js` publishes `start`, `end`, `asyncStart`, `asyncEnd` and `error` for each call of a middleware, a
handler of a route, an error handler and a `router.param()` callback, with the fields and the order of router 2.3. Its
code is its own. A router notes at the start of its walk whether someone listens; one that is not traced runs the
code it did, with a test of that note.

## What it costs

Node 26, gcc, `benchmark/express` (`text`: 13 bytes of text; `post-json`: a JSON body parsed and answered), one core
for the server. Instructions per request, median (min–max) of fresh processes, each warmed up for 2.7 s and measured
for 1.5 s, the builds in turn: V8 settles into different states from one process to the next, so rounds in one process
would not show it.

| without a tool | | instructions per request | CPU µs per request |
| --- | --- | ---: | ---: |
| `text`, 10 processes each | before | 21,349 (21,304–21,421) | 18.52 (16.73–20.06) |
| | now | 21,450 (21,423–21,520) | 18.36 (18.09–20.32) |
| `post-json`, 10 processes each | before | 53,222 (53,072–53,849) | 47.83 (45.17–53.38) |
| | now | 53,280 (53,146–53,529) | 46.30 (44.56–50.12) |
| a body of 98 bytes read with 'data' and 'end', 5 processes each | before | 39,316 (39,285–39,383) | 35.00 (33.51–35.56) |
| | now | 41,420 (41,319–41,752) | 36.51 (35.57–38.70) |

So the smallest request pays about 100 instructions, 0.5 %: nine looks at a channel and one comparison. For the JSON
POST that is inside what the processes differ by, and no CPU time shows for either. A body that a handler, or a body
parser from npm, reads as a stream pays 5 % for the AsyncLocalStorage of its events: an `AsyncResource` per request.
What `express.json()` and the other parsers of the package read does not.

| with a tool, 5 processes each | `text`, instructions | CPU µs | `post-json`, instructions | CPU µs |
| --- | ---: | ---: | ---: | ---: |
| none | 21,443 | 18.63 | 52,848 | 43.01 |
| one subscriber to `http.server.request.start` | 22,362 | 19.27 | 52,966 | 43.45 |
| one to each of the four channels | 36,950 | 34.78 | 65,851 | 52.97 |
| an `emit()` on `http.Server` that only passes on | 27,319 | 21.60 | 55,566 | 43.50 |
| one subscriber to `express.router.request`, `start` | 22,129 | 19.26 | 54,560 | 44.85 |
| OpenTelemetry for http and Express, its spans dropped when they end | 220,301 | 120.38 | 460,680 | 224.96 |
| Express on node:http, no tool | 128,602 | 80.55 | 192,360 | 120.56 |
| Express on node:http with the same OpenTelemetry | 467,080 | 244.14 | 743,878 | 383.44 |

A subscriber of `http.server.response.finish` is the dear one: the response emits its events for it, and the address
of the client is read. Most of what OpenTelemetry costs is its own.

## How it was checked

- **`tests/express/tracing.js`**, on Node 22, 24 and 26 (17 probes) and Bun (16): each runs the same program on Express
  over node:http and on this package in processes of their own and compares the messages of the channels and their
  order, over HTTP and TLS; what a patched `emit()` sees; the store of an AsyncLocalStorage in 138 places, set by
  `run()`, by `enterWith()` and around a patched `emit()` (more than on Express passes, less does not, nor another
  request's); the router's messages; the spans, attributes, contexts and metrics of OpenTelemetry over HTTP, over TLS,
  with `http.createServer(app)` and with the package installed as `express`; the spans of dd-trace and the events of
  Sentry, with what these two know of Express switched off on both sides, as it finds nothing here. Everything stays in
  memory. On the code before, 13 of the 17 fail.
- **The router's channel against router 2.3** on random applications (nested routers, parameters, lists of paths,
  errors thrown, passed on and rejected, `next('route')`): 38,889 messages of 10,080 requests in 28 seeds, on Node
  26, 24, 22 and Bun, are the same but for the place of one line in one seed, which changes from run to run on Express
  too. Without a subscriber the router gives what it gave before: 10 seeds, 3,600 requests.
- **Sanitizers**, for the addon of Node 22: this test, the suites of the raw API and the layer's server tests. No
  report.
- **Suites**, as before the change: Express's own, 1,261 of 1,261 on Node 22, 24 and 26 and the same 10 that fail on
  Bun; the compatibility harness, 293, 294 and 291 of 305 scenarios on Node 26, 24 and 22, the rest as `known.js`
  says, and over TLS one more than before (287); the suites of the raw API on all engines.

## Tried and dropped

- **The look at the router's channel in the router**, where it belongs. V8 inlines it into the walk and leaves out
  another function for it: in two of three processes a request cost about 300 instructions more. The server looks
  before it serves, in a function that is compiled by itself.
- **The whole body in the AsyncLocalStorage of its reader.** More than Express gives, but a program that behaves
  otherwise here: the harness had a scenario that differed.
- **`AsyncResource.bind()`** for what uWS calls back. It makes a function with properties of its own each time: the
  body read as a stream cost 12,500 instructions more, 32 %. An `AsyncResource` and its `runInAsyncScope()` do the same.
- **The channels under Bun.** dd-trace subscribes to them and patches `Bun.serve()`: two spans for a request.

## Where it still differs

- dd-trace names its server span `web.request` and not `express.request`, and has no tags of Express's code origin.
  Without the lines above OpenTelemetry names a server span by its method alone, and Sentry a transaction by its path.
- 'connection', and with it `net.server.socket`, comes once for each request: uWS gives JavaScript no object for a
  connection. An upgrade emits 'connection' but does not publish `net.server.socket`.
- uWS answers requests without Host and CONNECT itself: no channel and no tool hears of them.
- Who subscribes to `http.server.response.finish` while a request is served hears of the next ones.
- A server of TLS is an instance of `http.Server`, not of `https.Server`.
- Node's own `PerformanceObserver` entries of type `http` and its `node.http` trace events are made in its HTTP server.
- New Relic (14.15) and Elastic APM (4.19) were read, not run. Both look for Express's files or version. Elastic wraps
  `emit()` of `http.Server`, which is called, and `writeHead()` of `http.ServerResponse`, which is not: its
  transactions would come without a result.
