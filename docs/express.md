# Express on uWebSockets.js

The main export of this package is Express: a function with Express 5.3.0's API and behaviour, served by uWS instead of
node:http. The uWS API (`App`, `SSLApp`, …) is on the same export, unchanged. The layer is part of the package
(`src/express/`), has no dependencies, and is loaded when it is first used.

```js
const express = require('@nanoexpress/uWebSockets.js');   // was: require('express')

const app = express();
app.use(express.json());
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }));
app.listen(3000);
```

## Switching

- Change the specifier, as above (`import express from '…'` works the same), or
- install this package under the name `express`, so that every `require('express')` gets it, those inside other
  packages too: an alias in `dependencies` (`"express": "github:nanoexpress/uWebSockets.js#<release>"`) or an
  `overrides` entry of the package manager.

The typings declare what `@types/express` 5 declares, under the same names, so TypeScript code written for Express
compiles unchanged.

## What it is measured against

- **Express's own tests** (tag `v5.3.0`): 1261 of 1261 pass on Node 22, 24 and 26.
- **321 scenarios, each run on Express over node:http and on this package and compared** byte for byte and event for
  event (`tests/express/compat/`): the API (57), patterns of applications (85), middleware (83: body parsers,
  sessions, CORS, helmet, compression, multer, passport, proxies, loggers, rate limiters, …), programs built on
  Express (65: Apollo Server, tRPC, GraphQL Yoga, Feathers, Slack Bolt, MCP servers, server rendering with Vite,
  React Router and Angular, …) and what takes a connection over (31: `ws`, `socket.io`, SockJS, WebSocket proxies,
  `CONNECT`). 318 behave the same on Node 22, 24 and 26; the others differ as listed below and in
  `tests/express/compat/known.js`, each with its reason.

## The server

`app.listen()` returns a server that listens, closes and ends as one of node:http does: `address()`, `close()`,
`closeIdleConnections()`, `unref()`, `'listening'`, `'close'`, `'error'`, unix sockets, `node:cluster` and pm2's
cluster mode ([express-server-lifecycle.md](../benchmark/optimizations/express-server-lifecycle.md)).

- **TLS**: `app.listen(express.SSLApp({ key_file_name, cert_file_name }), 443)`.
- **WebSockets**: what listens for `'upgrade'` on a server works on this one (`new WebSocketServer({ server })`,
  `new Server(server)` of socket.io). The WebSockets of uWS do the same for less: `app.listen(uwsApp, port)` serves
  the application from a uWS app that also has `uwsApp.ws(...)`, and socket.io can use it (`io.attachApp(uwsApp)`)
  ([express-upgrade.md](../benchmark/optimizations/express-upgrade.md)).
- **`CONNECT`** goes to the `'connect'` listeners of the server, with its connection, as a proxy needs it, and without
  one the connection is closed.
- **Timeouts**: `server.keepAliveTimeout`, `headersTimeout`, `requestTimeout` and `timeout` do what they do on
  node:http, with its defaults. Behind a load balancer or proxy set `server.keepAliveTimeout` longer than it keeps its
  idle connections, as with Express (`server.keepAliveTimeout = 65000` for the usual 60 s)
  ([timeouts.md](../benchmark/optimizations/timeouts.md)). On Bun `keepAliveTimeout` is 251 s at most and clients are
  not told of it, and `headersTimeout` does nothing: a connection has 8 to 12 s there for its first request.
- **`req.socket` and `'connection'`** are of the connection: one socket for all of its requests, the event once when it
  opens ([express-connection.md](../benchmark/optimizations/express-connection.md)).
- **ETag**: on by default, as in Express, and switched as in Express: `app.disable('etag')`,
  `app.set('etag', 'strong')` or a function, `express.static(dir, { etag: false })`,
  `res.sendFile(path, { etag: false })`. The tag of a body has its SHA-1, as in Express. With
  `app.set('etag', express.fastETag)` it has a hash that costs a fourteenth of that and is not cryptographic (XXH64):
  enough to tell whether what the server makes has changed
  ([express-large-responses.md](../benchmark/optimizations/express-large-responses.md)).
- **Files**: `express.static()`, `res.sendFile()` and `res.download()` let the kernel send a file above 64 kB
  (`sendfile(2)`), and read a smaller one without a thread where the kernel has it in memory
  ([express-sendfile.md](../benchmark/optimizations/express-sendfile.md),
  [express-files-in-memory.md](../benchmark/optimizations/express-files-in-memory.md)).
- **Tracing**: OpenTelemetry, dd-trace and Sentry get their server spans, the context in handlers and the metrics as
  with Express, when they are loaded first. For the names of routes (`GET /users/:id`) they need one line to a few,
  as they look for a module that is Express by name and version
  ([express-tracing.md](../benchmark/optimizations/express-tracing.md)).
- **`http.createServer(app)`, `https.createServer(options, app)`, `supertest(app)`** work: the application is a
  request listener of node:http too. Requests that come that way are served by node:http, at its speed
  ([express-node-http.md](../benchmark/optimizations/express-node-http.md)).
- **Where the addon does not load** (a platform or Node version without a binary), `app.listen()` serves through
  node:http and warns once (`UWS_NO_ADDON`): the application runs, at Express's speed.
- **Bun**: the same code runs on `Bun.serve` through `src/bun.js`. Express's tests pass 1251 of 1261 there and 200 of
  the 321 scenarios behave the same; what `Bun.serve` decides differently is listed in
  [bun-parity.md](../benchmark/optimizations/bun-parity.md).

## What differs from Express on node:http

On Node, over plain TCP, in the 321 scenarios:

- A `Content-Length` that the application sets and that is not the length of what it writes: the length of the body
  is sent. Node sends the header as it was set.
- `res.write()` returns `false` when the kernel does not take a write whole. node:http returns it earlier, by how
  much was written in one turn of the loop. Backpressure works either way, and `'drain'` comes.
- A request that asks for an upgrade and expects `100-continue` is sent the `100 Continue`.

Outside of the scenarios: some requests that Node serves are refused with 400, such as one with two `Host` fields
([protocol-edges.md](../benchmark/optimizations/protocol-edges.md) has the list).

Over TLS eight more scenarios differ on Node 26 (310 of 321 behave the same), which `known.js` lists.

## How fast

Responses per second on Node 26, the same application on each, 100 connections, the server on one core
([express-comparison.md](../benchmark/optimizations/express-comparison.md) has every scenario and how to read them):

| | this package | Express | ultimate-express | hyper-express ¹ |
| --- | ---: | ---: | ---: | ---: |
| a text | 41,907 | 11,944 | 20,440 | 27,345 |
| a route with two parameters | 43,121 | 12,625 | 20,548 | 32,670 |
| five middlewares | 44,367 | 11,594 | 19,077 | 29,573 |
| a JSON POST | 21,637 | 9,149 | 11,963 | 18,925 |
| a file of 1 kB | 14,298 | 4,042 | 5,766 | 10,897 |
| a file of 1 MB | 4,429 | 477 | 667 | 1,504 |
| 100 kB of JSON | 2,680 | 2,197 | 2,244 | 4,181 |

¹ By its own API, which is not Express's.

Against Express that is 2.3 to 3.8 times the responses, 8.6 to 9.3 times for the files the kernel sends, and 1.2
times for 100 kB of JSON: a third of that response is the SHA-1 of the `ETag` that Express sends by default. With
`app.disable('etag')` it is answered 4,140 times a second (Express 3,019, ultimate-express 4,096, hyper-express
4,137), and nearly as often with a tag of `express.fastETag`.

V8 keeps its young generation small where nothing survives it, and collects it often. A server of small answers
that has the memory can give it a larger one from the start, `node --min-semi-space-size=16 server.js`: 1 to 3 %
fewer instructions for a request, for 23 MB
([express-young-generation.md](../benchmark/optimizations/express-young-generation.md)).

## Beyond Express: JSON

`express.json()` makes `req.body` from the bytes of the request, without the string that `JSON.parse` needs: the same
values and the same errors, 1.1 to 3.1 times as fast. `express.json` also carries the functions it is made of
(`express.json.parse()`, `validate()`, `compile()`, `get()`).

`express.validate({ body: schema })` checks the body against a JSON Schema in any route, after the one `express.json()`
of the application:

```js
app.use(express.json());
app.post('/users', express.validate({ body: userSchema }), (req, res) => res.json(createUser(req.body)));
```

- A body that does not fit goes to `next()` as an error of the kind the body parsers make: `status` 400, `type`
  `'entity.validate.failed'`, a message (`body/age must be >= 18`) and `errors`, as Ajv describes them.
- The verdict comes from what `express.json()` found out about the bytes, not from the value. Once something has read or
  set `req.body`, it is the value that is checked, as the handler gets it.
- With a first `express.validate()` in the process, `req.body` is an accessor on the prototype of the requests, not a
  property of each: `req.body` and `'body' in req` as before, `Object.keys(req)` without it. Without one, nothing differs
  from Express.

How both work, what a schema may have in it, and the measurements: [json.md](../benchmark/optimizations/json.md).

## Beyond Express: compression

`express.compression()` goes where an application has `compression()` of the npm package, with the options, the filter
and the `res.flush()` of that package:

```js
app.use(express.compression());   // was: app.use(compression())
```

It compresses the responses that `compression` 1.8 compresses, with the same encoding and the same headers. The package
makes a stream of node:zlib for each of them. Here a body that is given whole, as by `res.send()` and `res.json()`, is
compressed in one call: a request that is answered with 1.6 kB of JSON takes 62 µs of CPU with `gzip` and 83 µs with
`br`, where it takes 335 and 435 µs with the package on this server.

- A body below 4 kB (with `br` 2 kB) is compressed on the event loop, in at most 0.1 ms, a longer one on a thread. One
  from 1 MiB on, and one that is written in parts, piped or flushed, goes through a stream, as with the package.
- A body compressed in one call has a `Content-Length`. The package sends it chunked.
- `express.compression({ zstd: true })` answers with `zstd` where the client accepts it, which the package does not
  know: about as small as `gzip`, for 240 µs instead of 429 for 16 kB. Node.js has it from 22.15.
- On Bun all of it goes through node:zlib: that request takes 115 µs with `gzip`, and 267 µs with the package.

What else differs, and the measurements: [express-compression.md](../benchmark/optimizations/express-compression.md).
