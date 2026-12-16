# Express layer: an application as the request listener of node:http (`express-node-http`)

Area: `http.createServer(app)`, `https.createServer(options, app)`, `supertest(app)` and the `use(app)` of connect.
With Express they work because an application is a function of node:http's request and response. The requests and
responses of the layer are uWS's, so an application given to a server of Node threw on its first request. New:
`src/express/node-http.js` (60 lines) and two lines in `src/express/application.js`; the typings of the
application's call (`docs/index.d.ts`); `tests/express/node-server.js`, the switch `--node-http` of
`tests/express/run.js` and of `tests/express/compat/run.js`, two type tests.

Since then the package serves this way by itself where its addon does not load: see "Where the addon does not load"
(`src/index.js`, `src/json.js`, `tests/express/no-addon.js` and the switch `--no-addon`).

And since then uWS serves the first of these servers, `http.createServer(app)`, and with it `supertest(app)`: see
[express-create-server.md](express-create-server.md). What this page says holds for the others, for such a server where
something in it needs node:http, and with `UWS_NODE_HTTP=1` in the environment, which the tests of this page set now: the
switch of `tests/express/run.js` for it is `--bridge`, that of `tests/express/compat/run.js` still `--node-http`.

Engines: Node 26.15, 24.23 and 22.23; Bun 1.4.5 for behaviour. Performance measured on `c1aa8cc5` (submodule
`1ebb4ea`) with this change, release build, Node 26; the checks ran on the tree as it is here.

## In short

| | |
| --- | --- |
| What works now | `http.createServer(app)`, `https.createServer(options, app)`, the HTTP/1.1 clients of `http2.createSecureServer({ allowHTTP1: true }, app)`, `supertest(app)` (6 and 7), an application mounted in connect or in an application of Express, and one application on node:http and on `app.listen()` at once |
| Who serves such a request | Node. `req` and `res` stay Node's `IncomingMessage` and `ServerResponse`, Node's own `write()`, `end()` and `setHeader()` write the response, and uWS takes no part. The layer adds what Express adds: routing, `req.query`, `res.send()`, `res.json()`, `res.sendFile()` |
| Express's own tests through it | 1261 of 1261 on Node 26, 24 and 22 (`run.js --node-http`, supertest as it is) |
| The differential harness through it | 205 of 205 scenarios the same as Express 5.3.0 on Node 26, 24 and 22, with no known difference; over `https.createServer` as well (Node 26) |
| Cost for `app.listen()` | none measured while no request of node:http came: the hook is one property read. After the first one, 3–8 % more instructions per request of uWS, no difference in CPU time beyond the spread |
| Speed through node:http | text 16.4k requests/s against Express's 14.3k on the same server, JSON 15.3k against 13.0k. `app.listen()` gives 40.2k and 35.7k: node:http is for where something else must own the server |

## How it works

Express does one thing to the request and the response a server hands it: `app.handle()` gives them the prototypes
`app.request` and `app.response`, whose chains end in `http.IncomingMessage.prototype` and
`http.ServerResponse.prototype`. `res.send()` is found on the first, `res.setHeader()` on the last.

In the layer the chains are longer. Between `express.response` and node:http's class stands the layer's own
`ServerResponse` (`src/express/http.js`), which has the same members written over uWS, and extends node:http's so
that `instanceof` and what programs patch on node:http's prototypes hold. A response of Node given that chain would
find the layer's `setHeader()` first and call uWS with nothing behind it.

`node-http.js` puts one object in front of each of the two classes of the layer, between it and `express.request` /
`express.response`. For every member the class owns, the object has an accessor of the same name:

```js
get() {
    if (this[layerField] === undefined) return Reflect.get(nodeClass, key, this);   // an object of Node: node:http's member
    return get === undefined ? value : get.call(this);                              // an object of the layer: the layer's
},
set(assigned) {
    Reflect.set(this[layerField] === undefined ? nodeClass : layerClass, key, assigned, this);
},
```

`layerField` is the field only the layer's constructor sets: `_uwsReq` on a request, `_uws` on a response. So an
object of Node finds, under every name the layer took over, what it would find without the layer, and an object of
the layer finds the layer's member as before. Everything above the classes (`res.send()`, `res.json()`, `req.query`,
what an application adds to `app.response`) is the same code for both, and it only calls members that both have.

Details that the checks asked for:

- A member is listed by `for...in` on an object of Node exactly when node:http lists it: the accessor takes
  node:http's enumerability.
- Three members of the classes are also fields that the layer's constructors set: `aborted` on a request, `_headers`
  and `_headerNames` on a response. On the object in front they stay plain data with node:http's value: as accessors
  their setters would run in every construction of a request or response of the layer. Where node:http itself has
  an accessor under the name (`_headers` and `_headerNames` on Node 22, `aborted` on Bun), there is no choice, and
  the member is an accessor like the others.
- The members are read from the classes as they are when the module loads. `linkNodeHttp()`, which makes the
  classes extend node:http's and is also called when a server of the layer listens, is guarded against a second
  call, so nothing redefines them afterwards.

The module is loaded by the first response that is not the layer's, from `app.handle()` (and called by it since
[express-create-server.md](express-create-server.md), which looks at the server of the request):

```js
if (res._uws === undefined) require('./node-http')(req, this);
```

Nothing else in the layer changed: `http.js`, `response.js`, `request.js`, `server.js` and the adapter of Bun are
as they were. There is no work per request, no `WeakMap`, and no list of names to keep up to date.

## Why `app.listen()` pays nothing

Until a request of node:http comes, the module is not loaded and the prototype chains are those of before: the
only new work is the read of `res._uws`, a field of the response at a fixed place.

| uWS path, text, Node 26, 9 interleaved rounds | req/s | CPU µs/req | instructions/req |
| --- | ---: | ---: | ---: |
| before | 39,637 (39,293–41,735) | 25.14 (23.88–25.49) | 34,622 (33,607–35,534) |
| with the hook | 41,210 (39,791–43,846) | 24.18 (22.81–24.96) | 35,444 (33,675–35,584) |

| uWS path, JSON | req/s | CPU µs/req | instructions/req |
| --- | ---: | ---: | ---: |
| before | 34,464 | 29.01 | 37,977 (37,035–39,085) |
| with the hook | 34,430 | 29.14 | 38,109 (37,156–39,211) |

The instruction counts sit on levels about 1.06k apart, and both builds move between them from round to round. In
a second run of 11 rounds, on the same level, the build with the hook was 80–125 instructions below the other (text
33,545 against 33,625, JSON 36,982 against 37,105). That is inside the spread: no cost, and no gain claimed. One
call of `app(req, res)` took 421.2 ns before (398.1–485.4) and 419.3 ns with the hook (403.7–483.0), 21 runs each.

## A process that serves both

Once the module is loaded, a response of the layer reaches the layer's members through the accessors too. Measured
by sending 500 requests through node:http first and then measuring uWS:

| uWS path after node:http served | instructions/req |
| --- | ---: |
| text | 33,630 → 36,296 (+7.9 %) |
| JSON | +7.6 % over the lowest level |
| text, on another pair of cores | +2.6 % |

CPU time did not differ beyond the spread. It concerns test processes (supertest beside a listening server) more
than servers.

## Through node:http against Express

Node 26, 100 connections, 7 interleaved rounds:

| | req/s | CPU µs/req | instructions/req |
| --- | ---: | ---: | ---: |
| text: Express 5.3.0, `http.createServer(app)` | 14,335 (12,300–14,828) | 69.75 | 120,359 |
| text: this package, `http.createServer(app)` | 16,443 (15,468–16,892) | 60.61 | 114,977 |
| text: this package, `app.listen()` | 40,249 (38,735–41,129) | 24.84 | 34,643 |
| JSON: Express / `http.createServer(app)` / `app.listen()` | 12,959 / 15,276 / 35,703 | 77.16 / 65.46 / 28.01 | 123,555 / 119,940 / 37,954 |

Through node:http the package is Express's API on Node's server, about 15 % faster than Express there, because the
router and the response code are the layer's. The server is the larger part of the cost: `app.listen()` serves the
same application at about 2.4 times the requests per second, with 40 % of the CPU time per request.

## Where the addon does not load

The addon is built for Node.js 22, 24 and 26, on Linux with glibc, macOS and Windows, and on x64 for a processor with
AVX2. Anywhere else `require()` of the package threw. An application whose `express` is this package did not start
then: not on Alpine, whose libc is musl, not on Node.js 23 or 25, not on an older processor. Now the package loads
there, and is Express on node:http: `app.listen()` is `http.createServer(app).listen(...)`, as Express's is, and
returns that server. Its requests are served as this file says, at the speed of the table above and not at uWS's.

The loader of `src/index.js` no longer throws. What it exports without the addon:

- the Express API, unchanged;
- a method under `Symbol.for('uWS.nodeHttpServer')`, from which `app.listen()` takes its server when it is there: one
  property read for each `listen()`, nothing for a request;
- the uWS API under its names. What needs the addon throws when it is called, with the text `require()` threw before
  and "Its Express API works without the addon, served by node:http.": `App()`, `SSLApp()`, `H3App()`,
  `us_listen_socket_close()`, the store of the addon and its timers, and `app.listen(uwsApp, ...)`. The rest works:
  `etag()` (on `node:crypto`, the same tags as the addon's), `getParts()` and `readFile()` (those of `src/bun.js`,
  loaded when first called, as loading them costs 55 to 100 ms), the JSON functions (`src/json.js`, in JavaScript as
  under Bun), `DeclarativeResponse` and the constants.

The first `app.listen()` of a process emits one warning, with the code `UWS_NO_ADDON` and the reason, read from what
the loader said: no binary for this Node.js, platform and architecture; musl libc; a processor without AVX2; or a
binary that does not load. `node --disable-warning=UWS_NO_ADDON` silences it. It comes once in a process, whatever
copies of the package it loads (an override of `express` beside a dependency on the package gives two).

A processor without AVX2 is found by `dlopen`, with glibc 2.33 and later, which refuses the addon: that is the case
above, and x64 containers on Apple's processors are such machines. Where `dlopen` does not look (an older glibc that
still loads the addon, macOS on x64), the addon's own check ends the process with one line that says what is missing,
as before: its code is compiled for AVX2, and cannot go on (`tests/processor.js` has both).

Checked with `--no-addon` of `tests/express/run.js` and `tests/express/compat/run.js`, which makes `process.dlopen`
throw in the processes of the tests, as on a system without a binary, and with `tests/express/no-addon.js`, which has
what those do not see, each case in a process of its own: with the addon; a loader that fails as on musl (and a
second copy of the package), as on a processor without AVX2, as on an older glibc (through ESM); no binary at all;
the warning disabled.

| | Node 26 | Node 24 | Node 22 |
| --- | --- | --- | --- |
| Express's tests (`run.js --no-addon`) | 1261 / 1261 | 1261 / 1261 | 1261 / 1261 |
| The harness (`compat/run.js --no-addon`), `known.js` not applied | 207 / 207 | 207 / 207 | 207 / 207 |
| The same over TLS (`--no-addon --tls`) | 207 / 207 | | |
| `tests/express/no-addon.js`: 152 checks | pass | pass | pass |

On musl itself, with the loader and the libraries of Alpine 3.25 and the builds of Node.js 22.23, 24.23 and 26.15 for
musl: Express's tests pass 1261 of 1261 through node:http and the harness finds no difference in its scenarios, with
and without TLS, on all three. Of the versions of Node.js that have no binary, 25.9 serves with all of Express's tests
and all scenarios passing, and 23.11 serves with all of Express's tests passing (the harness itself does not run
there). On Node.js 20.20, 117 of Express's tests fail, all with files: the layer needs Node.js 22.

Where the addon loads, nothing was measured. `require()` takes 4.14 ms (3.50–4.98) before and 4.16 (3.77–5.12) with
the change on Node 26, 3.10 and 3.14 on Node 22, medians of 41 interleaved rounds; the first response and the requests
per second differ within the spread too. Without the addon `require()` takes 1.4 ms.

**gcompat.** On Alpine with gcompat installed, which lends musl the names of glibc, the binary for glibc was loaded
and the process died with SIGSEGV inside `dlopen`, on Node.js 22, 24 and 26, before this change and with it. No
JavaScript can catch that. Now a Node.js built for musl is asked for the binary for musl, never for the one for glibc
(`portability.md`, section 5): where there is none, the package serves as above, with gcompat or without.

Not checked: macOS, Windows and arm64; a real processor without AVX2 and a real older glibc, both simulated with the
message glibc gives; an Alpine container, as Alpine's loader and libraries ran on this machine's kernel.

## Tried and dropped

- **An accessor of its own for requests and for responses**, each testing its field by name instead of
  `this[layerField]`: 0.3k to 1.45k instructions fewer per request in a process that serves both.
- **A test function per kind, or both names tested in one accessor**: about 0.3k fewer.

None changed CPU time beyond the spread between rounds, so the one shared accessor stayed. Worth another look if
processes that serve both ways under load turn out to matter.

- **Serving HTTP/2 requests.** Express 5.3.0 does not serve them either (its response methods throw on an
  `Http2ServerResponse`), so this is no difference and was left alone.

## Checks

All with the package as built (`dist/`), against Express 5.3.0 where there is a reference.

| | Node 26 | Node 24 | Node 22 | Bun 1.4.5 |
| --- | --- | --- | --- | --- |
| Express's tests, supertest wrapping the application in `http.createServer` (`tests/express/run.js --node-http`, now `--bridge`) | 1261 / 1261 | 1261 / 1261 | 1261 / 1261 | 1258 / 1261 |
| The harness with the target on `http.createServer(app)` (`tests/express/compat/run.js --node-http`) | 205 / 205 | 205 / 205 | 205 / 205 | 184 / 205 |
| The same over TLS, the target on `https.createServer` (`--node-http --tls`) | 205 / 205 | | | |
| `tests/express/node-server.js`: 423 checks | 0 differences | 0 | 0 | 2 |
| Express's tests on uWS, as before (`tests/express/run.js`) | 1261 / 1261 | 1261 / 1261 | 1261 / 1261 | 1251 / 1261 |
| The harness on uWS, as before | 194 + 11 known | | | 155 + 50 known |

`known.js` describes what uWS does differently, so it is not applied with `--node-http`: every scenario must behave
as Express does.

`tests/express/node-server.js` runs each case twice, with this package as express and with Express itself, and
compares what the clients got and what the handlers noted: http, https and `allowHTTP1`; supertest 6 and 7; connect
`use(app)` and applications nested both ways; an upgrade on the server; backpressure and aborts; errors before and
after the head; interim responses and trailers; the prototypes and own keys of `req` and `res`; uWS and node:http in
one process; that the module is not loaded before the first request of node:http.

Under Bun, node:http is Bun's:

- The 3 failing tests of Express set `Transfer-Encoding: gzip`, `deflate` or `compress` by hand; Bun's node:http then
  sends `0\r\n\r\n` as the body. Express 5.3.0 on Bun sends the same bytes and fails the same tests.
- The 21 scenarios that differ, differ for Express 5.3.0 on Bun as well (it has 182 of 205): status lines, HTTP/1.0,
  `OPTIONS *`, latin1 headers, the order of events, fields of the socket, `setDefaultEncoding()`.
- The 2 differences of `node-server.js` are on the uWS side of a case that serves both ways, in what `Bun.serve`
  decides (`bun-parity.md`): repeated header fields joined, `set-cookie` in lower case, a `content-type` added.

## What differs from Express through node:http

1. `req._parsedUrl`, the cache of parseurl, is filled when a part of the URL is first read. Express's router fills
   it while routing.
2. The prototype chain of `req` and `res` has two more objects, the layer's class and the object in front of it.
   `'_takeBody' in req` is true, with the value `undefined`: the `in` operator finds the names that only the layer
   has. `instanceof`, the identity of methods (`res.setHeader === http.ServerResponse.prototype.setHeader`), own keys
   and what `for...in` lists are as with Express.
3. An HTTP/2 request gets no answer, as with Express; Express throws two uncaught TypeErrors for it, the layer one.
4. For the rest of the process, once the module has loaded: requests of uWS cost 3–8 % more instructions (above),
   objects of the layer take node:http's enumerability for the layer's members, and on Node 22 and Bun the
   construction of a request or response of the layer runs 2–3 setters.

Not measured: the cost for a process that serves both on Node 22 and 24, and anything on Bun. Not tested: HTTP/2
beyond `allowHTTP1` and one HTTP/2 request. Linux x64 only.
