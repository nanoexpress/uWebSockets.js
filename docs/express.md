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
- **326 scenarios, each run on Express over node:http and on this package and compared** byte for byte and event for
  event (`tests/express/compat/`): the API (59), patterns of applications (87), middleware (83: body parsers,
  sessions, CORS, helmet, compression, multer, passport, proxies, loggers, rate limiters, …), programs built on
  Express (66: NestJS, Apollo Server, tRPC, GraphQL Yoga, Feathers, Slack Bolt, MCP servers, server rendering with
  Vite, React Router and Angular, …) and what takes a connection over (31: `ws`, `socket.io`, SockJS, WebSocket
  proxies, `CONNECT`). 323 behave the same on Node 22, 24 and 26, with `app.listen()` and with
  `http.createServer(app)`; the others differ as listed below and in `tests/express/compat/known.js`, each with its
  reason.

## The server

`app.listen()` returns a server that listens, closes and ends as one of node:http does: `address()`, `close()`,
`closeIdleConnections()`, `unref()`, `'listening'`, `'close'`, `'error'`, unix sockets, `node:cluster` and pm2's
cluster mode ([express-server-lifecycle.md](../benchmark/optimizations/express-server-lifecycle.md)).

- **`http.createServer(app)`** is served by uWS too, at the speed of `app.listen()`. It is how express-generator
  (`bin/www`), NestJS, `supertest(app)` and the guides of `ws`, socket.io and Apollo Server start an application, and
  nothing in it has to change: see [below](#a-server-that-the-application-makes).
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
- **Response defaults** — This package omits `X-Powered-By` and uses `express.fastETag` for dynamic
  responses. It produces weak XXH64 validators on Node with the addon and on Bun. The fallback
  without the addon uses SHA-1. Existing clients with an older tag may receive a fresh 200 response
  before revalidation returns 304 again. XXH64 is non-cryptographic. Use it for cache validation
  of server-generated content only. Explicit tags and file validators retain their existing behavior.
  Use `app.disable('etag')` to turn dynamic tags off, or set `'strong'` or a custom function.
  To restore the upstream Express defaults, configure each app before registering routes.

  ```js
  app.enable('x-powered-by');
  app.set('etag', 'weak');
  ```
- **Files**: `express.static()`, `res.sendFile()` and `res.download()` let the kernel send a file above 64 kB
  (`sendfile(2)`), and read a smaller one without a thread where the kernel has it in memory
  ([express-sendfile.md](../benchmark/optimizations/express-sendfile.md),
  [express-files-in-memory.md](../benchmark/optimizations/express-files-in-memory.md)). How browsers and CDNs may keep
  them is the [option `cache`](#beyond-express-files-in-caches).
- **Tracing**: OpenTelemetry, dd-trace and Sentry get their server spans, the context in handlers and the metrics as
  with Express, when they are loaded first. For the names of routes (`GET /users/:id`) they need one line to a few,
  as they look for a module that is Express by name and version
  ([express-tracing.md](../benchmark/optimizations/express-tracing.md)).
- **Where the addon does not load** (a platform or Node version without a binary), `app.listen()` serves through
  node:http and warns once (`UWS_NO_ADDON`): the application runs, at Express's speed.
- **Bun**: the same code runs on `Bun.serve` through `src/bun.js`. Express's tests pass 1251 of 1261 there and 204 of
  the 326 scenarios behave the same; what `Bun.serve` decides differently is listed in
  [bun-parity.md](../benchmark/optimizations/bun-parity.md).

## A server that the application makes

```js
const server = http.createServer(app);
const io = new Server(server);          // socket.io, ws, a health check, a drain plugin, …
server.listen(3000);
```

The server stays the one of Node that the application made, with everything it sets on it and does with it, before
`listen()` and after. Node listens and accepts, and each connection goes to uWS
([express-create-server.md](../benchmark/optimizations/express-create-server.md)).

- Where something stands between the server and the application (`new Server(server)` of socket.io before `listen()`,
  `connect().use(app)`, `(req, res) => app(req, res)`), the package learns of the server by its first request: node:http
  serves the connections that are open then, and uWS those to come, with about a quarter more CPU per request than
  without (on Node 22 almost twice as much, where a change of an object's prototype costs more).
- **node:http goes on to serve**, at its speed, what asks for something that uWS does not do
  ([express-node-http.md](../benchmark/optimizations/express-node-http.md)):
  - `https.createServer(options, app)` and the servers of `http2`; every server on Bun, on Windows, and where the addon
    does not load; an application that is mounted in one of npm's Express;
  - the options of `createServer()` `IncomingMessage`, `ServerResponse`, `maxHeaderSize`, `insecureHTTPParser`,
    `httpValidation`, `requireHostHeader`, `joinDuplicateHeaders`, `uniqueHeaders`, `rejectNonStandardBodyWrites`,
    `optimizeEmptyRequests`, `connectionsCheckingInterval`, `highWaterMark` and `noDelay: false`, and the properties
    `maxHeadersCount`, `maxRequestsPerSocket`, `httpAllowHalfOpen`, `pauseOnConnect`, `blockList` and
    `allowHalfOpen: false`;
  - a listener of `'clientError'`, `'checkContinue'` or `'timeout'`, and one of `'connection'` that reads from its
    socket (one that writes to it has node:http serve that connection alone).

  What is set later counts as well: for the next connection, and for an open one from its next request on.
- **To say no**: `app.enable('node http')` before the server listens leaves the servers of that application to
  node:http, `UWS_NODE_HTTP=1` in the environment those of the whole process. `app.listen()` is not affected.
## Forms and uploads: which way

The package reads `multipart/form-data` itself. `express.multipart()` takes what `multer()` 2.5 takes and gives what it
gives: the options, the methods, the storages, the errors (`express.multipart.MulterError`), `req.body`, `req.file` and
`req.files`. Switching is one line:

```js
const upload = express.multipart({ dest: 'uploads/', limits: { fileSize: 100e6 } });   // was: multer({ … })

app.post('/profile', upload.single('avatar'), (req, res) => {
  res.json({ name: req.body.name, path: req.file.path, size: req.file.size });
});
```

| Node 26 | a form of 5 fields | a file of 100 kB, to memory | a file of 8 MB, to the disk | memory during an upload of 4 GiB |
| --- | ---: | ---: | ---: | ---: |
| `express.multipart()` | 66 µs | 250 µs | 11.1 ms | 59 MB |
| multer on this package | 192 µs | 327 µs | 15.3 ms | 135 MB |
| multer on Express | 274 µs | 547 µs | 27.0 ms | 132 MB |

(Server CPU per request, and the most resident memory of the process.)

- **Storage engines written for multer**, such as `multer-s3`, work as they are.
- **What a form may cost is bounded**, with no limit set: what waits for a slow disk or storage engine stays with the client
  (1 MB of the file that is being read, 1 MB of all those before it), and many small files let other requests in between.
  Files kept in memory are yours to limit: `limits: { fileSize, files }`.
- **One default that multer does not have**: names such as `a[b][c]` may make 1000 objects and arrays in `req.body`, or 4
  for each field if that is more; a form beyond that fails with `LIMIT_FIELD_NESTING`. (With multer a form of 1 MB can
  become some 300 MB in that way.) `limits.fieldNestingDepth` takes its place: a depth, or `Infinity` for none.
- **What differs from multer** is mostly that malformed forms that multer never answers are errors; the list is in
  [multipart.md](../benchmark/optimizations/multipart.md#where-it-differs-from-multer).
- **Staying with `multer`, `busboy`, `formidable` or `express-fileupload`** works too, without a change: `req` is the stream
  they expect. They cost about what the table says for multer.

**On the raw uWS API** there is no stream to give to them. `uWS.readForm()` reads a form while it comes, of any size in the
same memory: each field goes to `field()`, each file to the path that `file()` returns (or to a function), and a disk that is
slow makes the client wait. The callback comes once, whatever happens, when all files are closed; after an error they are
removed. A client that leaves is such an error, `ABORTED`, also when it leaves behind its last byte: the response is gone then.

```js
app.post('/upload', (res, req) => {
  uWS.readForm(res, req.getHeader('content-type'), {
    limits: { fileSize: 100e6, files: 10 },
    field(name, value) { /* … */ },
    file: (file) => path.join('uploads', crypto.randomUUID()),
  }, (error, files) => {
    if (error?.code === 'ABORTED') return;   // the client has left: there is nobody to answer
    res.cork(() => error ? res.writeStatus('400 Bad Request').end(error.message) : res.end(JSON.stringify(files)));
  });
});
```

Those who feed `busboy` from the raw API have three rules to keep. Without the first the files are wrong, without the second
the server holds what the disk has not taken, without the third the beginning of the body can be lost:

```js
const form = busboy({ headers: { 'content-type': req.getHeader('content-type') } });   // and its 'file', 'close' and 'error'
form.on('drain', () => res.resume());
res.onAborted(() => form.destroy());                          // destroy it also when you answer before the end
res.onData((chunk, isLast) => {                               // 3. attached before the first await
  try {
    const hasRoom = form.write(Buffer.from(chunk.slice(0)));  // 1. a copy: Buffer.from(chunk) alone shares its memory
    if (isLast) form.end();
    else if (!hasRoom) res.pause();                           // 2. until 'drain'
  } catch (error) {
    form.destroy(error);                                      // what write() throws here, nobody else catches
  }
});
```

## What differs from Express on node:http

On Node, over plain TCP, in the 326 scenarios:

- A `Content-Length` that the application sets and that is not the length of what it writes: the length of the body
  is sent. Node sends the header as it was set.
- `res.write()` returns `false` when the kernel does not take a write whole. node:http returns it earlier, by how
  much was written in one turn of the loop. Backpressure works either way, and `'drain'` comes.
- A request that asks for an upgrade and expects `100-continue` is sent the `100 Continue`.

Outside of the scenarios: some requests that Node serves are refused with 400, such as one with two `Host` fields
([protocol-edges.md](../benchmark/optimizations/protocol-edges.md) has the list).

Over TLS eight more scenarios differ on Node 26 (312 of 323 behave the same), which `known.js` lists.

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

These historical measurements used the previous defaults. Against Express that is 2.3 to 3.8 times the responses, 8.6 to 9.3 times for the files the kernel sends, and 1.2
times for 100 kB of JSON: a third of that response is the SHA-1 of the `ETag` that Express sends by default. With
`app.disable('etag')` it is answered 4,140 times a second (Express 3,019, ultimate-express 4,096, hyper-express
4,137), and nearly as often with a tag of `express.fastETag`.

V8 keeps its young generation small where nothing survives it, and collects it often. A server of small answers
that has the memory can give it a larger one from the start, `node --min-semi-space-size=16 server.js`: 1 to 3 %
fewer instructions for a request, for 23 MB
([express-young-generation.md](../benchmark/optimizations/express-young-generation.md)).

## Beyond Express: files in caches

The option `cache` of `res.sendFile()`, `res.download()` and `express.static()` says how long a browser, and a proxy or CDN
before the server, may use a file without asking for it:

```js
app.use('/assets', express.static('dist/assets', { cache: 'immutable' }));   // app.3f9a1c.js: the name changes with the content
app.use(express.static('public', { cache: true }));                          // index.html: the next deployment shows at once
app.get('/report', (req, res) => res.sendFile(report, { cache: { private: true, maxAge: '10m' } }));
```

| `cache` | `Cache-Control` | what a browser does when it needs the file again | for |
| --- | --- | --- | --- |
| `'immutable'` | `public, max-age=31536000, immutable` | Uses its copy, for a year. It does not ask on a reload either, only on a forced one | Names that change with the content, as bundlers make them. **Never an `index.html`**: who has it does not see the next one |
| `'1h'`, `3600000` | `public, max-age=3600` | Uses its copy for an hour. Then, and mostly on a reload, it asks: 304 if the file is the same, which starts the hour again | Images, fonts, documents that may be an hour old |
| `true` | `public, no-cache` | Keeps a copy and asks every time: 304 without the file, or the new file | Pages, and everything that has to be current |
| `false` | `no-store` | Keeps nothing and downloads the file every time | What must not be on a disk |
| `{ maxAge, sMaxAge }` | `public, max-age=…, s-maxage=…` | As with `'1h'`, by `maxAge`. A shared cache goes by `sMaxAge` | A CDN that you can purge: `{ sMaxAge: '1d' }` has browsers ask the CDN each time, and the CDN once a day |
| `{ maxAge, staleWhileRevalidate }` | `…, stale-while-revalidate=…` | After `maxAge`, for that long: uses the old copy at once and asks behind it. The use after that has the answer | What may be one use behind and should never be waited for |
| `{ maxAge, staleIfError }` | `…, stale-if-error=…` | After `maxAge`, for that long: asks, and uses the old copy if the server answers 500, 502, 503 or 504, or not at all | To get through an outage. Mostly CDNs heed it |
| `{ maxAge, mustRevalidate: true }` | `…, must-revalidate` | After `maxAge` it never uses the old copy, not even offline: an error is shown instead | Where an old file does harm |
| `{ private: true, … }` | `private, …` | The same as without it. A shared cache keeps no copy | Files of one user |

The table is what RFC 9111, 5861 and 8246 say. A browser that does not know `immutable` or one of the stale times goes by
`max-age` alone, and one that goes back in its history may show the copy it has without asking (RFC 9111, 6).

- **Times** are those of `maxAge` in Express: milliseconds, or a string as `'10m'`, `'1.5h'`, `'30 days'`. A year at most.
- **The other directives** by name: `public: false` leaves `public` out, so that no shared cache keeps the answer to a request
  with `Authorization`; `noCache`, `noStore`, `proxyRevalidate` and `noTransform` are what the field has under these names.
  Without `maxAge`, `max-age=0` is sent: a cache that is told nothing makes up a time.
- **Mistakes throw** a `TypeError`, when `express.static()` is called or at the first `res.sendFile()`: a name there is not, a
  time that is none (Express reads `'1 hors'` as 0), directives that rule each other out (`noStore` with `maxAge`, `private`
  with `sMaxAge`, `mustRevalidate` with `staleIfError`), and `cache` beside `maxAge`, `immutable` or `cacheControl`, which say
  the same thing.
- **`sMaxAge` with a stale time**: by RFC 9111 `s-maxage` forbids a shared cache to use an old copy, so the stale times are for
  browsers then. Some CDNs go by them all the same: see the documentation of yours.
- **The application has the last word**: a `Cache-Control`, `ETag` or `Last-Modified` set before the call, by `headers` or by
  `setHeaders` stays.
- **Errors are not cached.** When a file is found and then cannot be sent (412, 416, 500), the error says `no-store`. With
  Express's `maxAge` and `immutable` it has the `Cache-Control` of the file, with which a CDN may keep it as long.

**Is the `ETag` needed when there is `Last-Modified`?** Either of them gets a 304, and both are on. `Last-Modified` has whole
seconds: a file written twice within one is seen as unchanged; the `ETag` has the size and the time to the millisecond, and
browsers send it back along with the date. With `'immutable'` neither is used for a year, with `false` neither is sent.

**Why not `Transfer-Encoding: chunked`?** A file has a length. With `Content-Length` the browser shows how far it is and goes
on with `Range` where a download broke off, and the kernel can send the file. Chunked is for a body whose length is not known
when it begins: `res.write()` without a `Content-Length` sends that by itself.

`Expires` is not sent, as every client of today goes by `max-age`, and neither is `Age`, which only a cache can know.

**Files compressed beforehand.** With `precompressed: true` a client that takes it (`Accept-Encoding`) is sent `app.js.br`,
`app.js.zst` or `app.js.gz` in place of `app.js`, where there is such a file beside it:

```js
app.use('/assets', express.static('dist/assets', { cache: 'immutable', precompressed: true }));
```

- The quality the client gives decides, then the order `br`, `zstd`, `gzip`, or that of a list: `precompressed: ['zstd', 'gzip']`.
- The answer has the type of `app.js`, the `Content-Encoding`, and the `ETag`, `Last-Modified`, `Content-Length` and ranges of
  the file that is sent. Every answer has `Vary: Accept-Encoding`, so that a cache keeps the two apart.
- The bundler or a build step makes the files (`brotli -k app.js`, `gzip -k app.js`), each time with the file itself: the server
  does not look whether one is older.
- Each encoding that is looked for and not there costs a lookup of a file. Where all files have the same ones, name them.

Measurements: [express-file-cache.md](../benchmark/optimizations/express-file-cache.md).
### With middleware

Middleware costs its own code, and that is the same on every engine. So the more of it stands before a route, the nearer
the two come. CPU per request on Node 26, a route that answers 1.6 kB of JSON, the packages unchanged
([express-middleware-stacks.md](../benchmark/optimizations/express-middleware-stacks.md) has 42 cases):

| in front of the route | this package, µs | Express, µs | |
| --- | ---: | ---: | ---: |
| nothing | 34 | 120 | 3.5 × |
| helmet | 44 | 153 | 3.5 × |
| cors and `express.json()` | 41 | 127 | 3.1 × |
| morgan | 63 | 158 | 2.5 × |
| express-rate-limit | 73 | 159 | 2.2 × |
| express-session, a visitor who returns | 115 | 234 | 2.0 × |
| helmet, cors, morgan, compression, `express.json()`, express-rate-limit | 165 | 277 | 1.7 × |
| the same, the answer compressed with gzip | 528 | 679 | 1.3 × |
| helmet, morgan, compression, cookie-parser, express-session, `express.urlencoded()`, `express.static()` | 230 | 435 | 1.9 × |

What follows from it:

- Give a package only the routes that need it. A session or a rate limiter before `express.static()` or a health check
  costs more than the answer.
- Use `express.json()` and `express.urlencoded()`, not `body-parser` by itself: 23 µs for a small body, not 56.
- gzip for each answer costs more than all else together. A proxy in front can do it, or the `threshold` of compression
  can keep it to large answers.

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
- The schema may be one that Zod (`z.toJSONSchema()`) or TypeBox makes, or one of an OpenAPI document; `format` and
  `pattern` are checked. With `{ allErrors: true }` as the second argument `errors` has every failure, not the first
  alone. A format of your own is named there, `{ formats: { phone: true } }`, and is not checked.
- The verdict comes from what `express.json()` found out about the bytes, not from the value. Once something has read or
  set `req.body`, it is the value that is checked, as the handler gets it.
- A `pattern` that backtracks, as `^(a+)+$`, takes no longer than others on the bytes. On a value, and under Bun always,
  it is a regular expression of the engine, for which 30 characters can take seconds: put `express.validate()` before what
  reads `req.body`, or do not write such patterns.
- With a first `express.validate()` in the process, `req.body` is an accessor on the prototype of the requests, not a
  property of each: `req.body` and `'body' in req` as before, `Object.keys(req)` without it. Without one, nothing differs
  from Express.

How both work, what a schema may have in it, and the measurements: [json.md](../benchmark/optimizations/json.md).

## Beyond Express: cookieParser

`express.cookieParser(secret, options)` goes where an application has `cookie-parser`, with the same results, errors and
statics (`JSONCookie`, `JSONCookies`, `signedCookie`, `signedCookies`):

```js
app.use(express.cookieParser('secret'));   // was: app.use(cookieParser('secret'))
```

Take `require('cookie-parser')` out; `req.cookies`, `req.signedCookies` and `req.secret` are what they were. Only a request
with signed cookies or many of them costs less than with the package.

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
