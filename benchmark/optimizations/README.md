# Optimization write-ups

One file per area. Each says what was changed, why that is faster, how it was measured, what was tried and
dropped, and how it was checked that behaviour stayed the same.

The `combined-*` files, `json.md`, `http-protocol.md`, `tls.md`, `portability.md`, `raw-api.md`, `bun-parity.md`,
`flow-control.md` and the `express-*` files describe the code as it is in the tree, measured together: start there.
The area files are the separate explorations the combined code was made from. Each ends with an "As combined"
section that says where the tree differs from its text.

## As it is in the tree

| Write-up | Covers | In short |
| --- | --- | --- |
| [combined-cpp.md](combined-cpp.md) | The C++ core in `uWebSockets/src`: request parser, router, query lookup, response writer, WebSocket frames | Server CPU per request with clang, the release compiler: −13 % to −19 % for pipelined GETs, −21 % for hits and −38 % for near misses among 500 routes, −37 % for a WebSocket echo of Cyrillic text. A request without pipelining is dominated by the kernel and stays within noise. |
| [combined-addon.md](combined-addon.md) | The V8 bindings of the Node addon (`src/*.h`) on Node 22, 24 and 26 | Server CPU per request: −4 % to −11 % for hello world, −27 % to −30 % when all headers are read into an object, −26 % for a non-ASCII JSON response on Node 26. Lists the three cases that got slower. |
| [combined-bun.md](combined-bun.md) | The Bun adapter (`src/bun.js`) | Server CPU per request on Bun 1.4.5: −9 % for a realistic application, −19 % for a matched parameter route, −17 % for `getQuery(key)`, −30 % for the remote address. Also lists every difference between the adapter and the addon. |
| [json.md](json.md) | `json.validate`, `json.compile`, `json.get` (`src/Json.h` on stage 1 of simdjson, `src/json.js` for Bun) | `validate` is 1.5 to 10.8 times as fast as `JSON.parse` of the same bytes. Says when each function pays and when `JSON.parse` stays faster, and why no serializer ships. |
| [http-protocol.md](http-protocol.md) | The HTTP/1.1 core against Node's HTTP server (`uWebSockets/src`), in ten items | HTTP/1.0, heads up to 16 KiB and 1000 headers, pipelining, absolute URLs and any Host are answered as Node answers them. Requests are framed as Node frames them and checked before the handler, and answers a client does not read no longer pile up. 169–170 of 202 compatibility scenarios pass (164–165 before). A pipelined GET costs 0.5 % (clang) to 1.6 % (gcc) more instructions; server CPU stays within noise. |
| [tls.md](tls.md) | The HTTP/1.1 core and WebSockets over TLS (`SSLApp`), checked by a new `tests/tls.js` | Two fixes: requests held behind a large answer were never read again (over TCP too), and `removeServerName()` freed a router that open connections still used. Two defects of uSockets reported: TLS input is dropped on a write while a full read is handed over, and a request in the same read as the client's `close_notify` gets no answer. 100 000 TLS connections of pipelining fuzz with sanitizers: 0 failures. Unread answers stay bounded. Over TLS the HTTP/1.1 items cost 0.6 % (clang) to 1.8 % (gcc) more instructions for hello world; req/s and server CPU stay within noise. |
| [express-request-path.md](express-request-path.md) | How the Express layer (`src/express/`) takes a request in: `req.getHeaders()`, `req.getFullUrl()`, `req.getBody()` in the addon and the Bun adapter, and the layer on top of them | Instructions per request of the layer on Node 26: −6.6 % for hello world, −11.2 % with seven browser headers of which three are read, −22.5 % for a JSON POST through `express.json()`. Raw uWS requests cost the same. Header values are Latin-1, as `node:http` gives them. |
| [express-response-path.md](express-response-path.md) | How a response of the Express layer reaches uWS: `res.respond()`, `res.writeHead()`, `res.writeInterim()`, `res.omitDate()`, `uWS.etag()` | The layer's CPU per request on Node 26: −24 % for a text response, −29 % for JSON, −37 % for a 404. 45 of 52 response heads are the bytes Express sends, line for line (none before). Static files and 100 kB of JSON did not change. |
| [express-router.md](express-router.md) | Routing in the Express layer (`src/express/router*.js`): from `router.handle()` to the handler of a route, `next()` between layers, mounted routers, parameters | `router.handle()` on Node 26: a static route 431 → 154 ns, the last of 50 routes 3,406 → 171 ns, a pass-through middleware 118 → 41 ns, a miss 253 → 44 ns. End to end the scenario with 50 routes loses 13 % of its CPU per request; text, middleware and params stay inside the noise in CPU time and lose 3–7 % of their instructions, a 404 is unchanged. Three edge cases with a double `next()` inside a route differ from `router` 2.3.0 and are listed. |
| [express-files.md](express-files.md) | How the Express layer answers a file: `express.static()`, `res.sendFile()`, `res.download()` (`src/express/lib/send.js`), on the new `uWS.readFile()` (`src/FileReader.h`, and `src/bun.js` for Bun) | A file of up to 64 kB is stated, read and sent in one trip to the thread pool. The layer's CPU per request on Node 26: −51 % for a 1 kB file through `express.static()`, −49 % through `res.sendFile()`, −37 % for 64 kB, −19 % for a 304; Node 22 and 24 gain about as much. Larger files were left to the stream: see the next row. |
| [express-sendfile.md](express-sendfile.md) | How a file above 64 kB leaves the server: the new `res.respondWithFile()` of the raw response (`uWebSockets/src/FileTransfer.h`, `src/FileSender.h`), with which the kernel sends it (`sendfile(2)`), and its use for `express.static()`, `res.sendFile()` and `res.download()` | The layer's CPU per request on Node 26, on tmpfs and on ZFS: −82 % and −62 % for a file of 1 MB, −86 % and −67 % for 32 MB, −81 % and −61 % for a range of 1 MB; at 1 MB 5.7 and 2.7 times the responses per second. Over TLS, where the file is read and encrypted natively, a third less CPU per byte. Windows and Bun stream as before; macOS is compiled, not run. |
| [express-second-pass.md](express-second-pass.md) | What the Express layer still adds to a request beyond the same answer by hand on uWS: the time in the kernel, the ETag, large responses, the calls into the addon (`res.respondWithETag()` in `src/HttpResponseWrapper.h`, `res.send()` in `src/express/`) | `res.send()` leaves the built-in ETag to one native call that tags and sends the body: 6 to 13 % fewer instructions per request for text, JSON and header-heavy responses on Node 22, 24 and 26. The kernel time is the same system calls running slower after more work in user space; large responses already go out as one write |
| [express-third-pass.md](express-third-pass.md) | The JavaScript the Express layer runs for each request (`src/express/`): the request's headers read when asked for and kept after the handler as one string (`req.getJoinedHeaders()` in `src/HttpRequestWrapper.h`), the response's header store, `res.send()`, `req.get()`, `res.set()`, and the method names the addon gives | Instructions per request of the layer on Node 26: −31 % for text, −28 % for JSON, −27 % with three request fields read and three response fields set, −24 % for a 404, −13 % for a JSON POST; CPU per request of these −13 % to −30 %; on Node 24 and 22 alike (instructions −9 % to −30 %, CPU −13 % to −30 %); 2,047 bytes allocated per text response instead of 3,263. A QUERY with a matching `If-None-Match` now gets 304, as with Express. |
| [express-node-http.md](express-node-http.md) | An application of the Express layer as the request listener of node:http: `http.createServer(app)`, `https.createServer(options, app)`, `supertest(app)`, `use(app)` of connect (`src/express/node-http.js`); and the package itself served so where its addon does not load (`src/index.js`) | Requests of node:http are answered by Node's own methods, with the layer's routing and response code on top: Express's tests pass 1261 of 1261 through it and the harness finds no difference in 205 scenarios, on Node 22, 24 and 26. Nothing measured for `app.listen()` until a request of node:http comes; after that 3–8 % more instructions per request, no difference in CPU time. Through node:http about 15 % faster than Express on the same server, `app.listen()` 2.4 times as fast. Where the addon does not load (musl libc, Node.js 23 and 25, a processor without AVX2) the package no longer fails at `require()`: it is Express on node:http, after one warning. |
| [portability.md](portability.md) | The targets of CI besides Linux x64: x64 processors without AVX2 (`build.c`, `src/ProcessorCheck.h`), `char` signedness in the parsers, a difference between gcc and clang in the PROXY parser, the UTF-8 written for lone surrogates, and what was compiled and run for each target | On x64 without AVX2, BMI2 or FMA, `require()` throws an error that says so (on macOS: one line and exit code 1) instead of `Illegal instruction`; startup unchanged. Two parser answers that differed on Linux arm64 now match x64, and the address of a short PROXY header no longer ends in bytes that nothing wrote (with clang, which CI builds with). A lone surrogate goes out as U+FFFD, as `Buffer.from` writes it: no measured cost through the encoder, up to 4.5 % for dense two-byte text where V8 writes it. Not shown here: the Windows link with Microsoft's library, and any run on macOS. |
| [raw-api.md](raw-api.md) | The raw API of the addon given what it was not meant to get (`src/*Wrapper.h`, `uWebSockets/src`): nine reported defects, and every method called with wrong arguments, on wrong objects and in every state; checked by a new `tests/api.js` | Of 25 892 such calls, 929 ended the process on Node 26; now none does, on Node 22, 24 and 26. CR and LF in a header value no longer split a response, `getMethod()` and `getQuery(key)` no longer change the request, a WebSocket has its remote address, a request reaches no handler of another method, empty lines in front of a request are skipped, and a body is as long as its head says. Every request pays 116 more instructions (1.9 % of hello world), below what CPU time shows here; a `writeHeader()` pays about 93. |
| [bun-parity.md](bun-parity.md) | What an application sees when the same uWS code runs on Bun (`src/bun.js` over `Bun.serve`) and on Node (the addon): what the adapter now does as the addon does, what `Bun.serve` decides and the adapter cannot change (the list for the user documentation), and what each fix costs; checked by `tests/engines.js` on both engines | 129 engine checks pass on both engines. On Bun `tests/api.js` runs 204 of its 208 checks (122 before), 155 of 205 compatibility scenarios behave as on Express (136), Express's own suite passes 1251 of 1261 tests (1247), and `res.send()` leaves the ETag to `respondWithETag()`: 5.8 % and 8.7 % fewer instructions for text and JSON. Every answer pays 1.8 % more instructions; header values outside ASCII, methods beyond Bun's nine for `any('/*')` and late answers pay for their fixes, and `express.static()` costs 2.6 % more CPU. |
| [flow-control.md](flow-control.md) | Holding the body of a request back: `res.pause()` and `res.resume()` (`uWebSockets/src`), and whatever reads a body slowly on the Express layer, over TCP and TLS; checked by a new `tests/flow.js` | A pause stops the reading alone, at once and until `resume()`: before, it stopped the response too, and up to 120 of 128 MB came in spite of it. An upload that is echoed arrives whole at any size and speed (most echoes of 64 MB to a late or fast client were cut, and nearly all over TLS), and 100 uploads of 100 MB read at 1 MB/s take 200 MB of memory, not all that they send. A write while a long TLS read is handled no longer breaks the connection. A request that never pauses pays 0.2 to 0.3 % more instructions, below what CPU time shows here. |

## The areas

| Write-up | Area |
| --- | --- |
| [cpp-http-parser.md](cpp-http-parser.md) | 11: HTTP/1.1 request parser (`HttpParser.h`, `BloomFilter.h`) |
| [cpp-router.md](cpp-router.md) | 12: router (`HttpRouter.h`) |
| [cpp-query-params.md](cpp-query-params.md) | 13: query-string lookup and parameters (`QueryParser.h`) |
| [cpp-response-writer.md](cpp-response-writer.md) | 14: response writer (`HttpResponse.h`, `AsyncSocket.h`, `AsyncSocketData.h`) |
| [native-websocket.md](native-websocket.md) | 15: WebSocket frames, unmasking, UTF-8 validation, `ws.send` |
| [addon-request-accessors.md](addon-request-accessors.md) | 08: `getHeader`, `getUrl`, `getQuery`, `getParameter`, `getMethod`, `forEach` |
| [addon-response-marshalling.md](addon-response-marshalling.md) | 09: how strings and buffers given to the response reach uWS |
| [addon-dispatch.md](addon-dispatch.md) | 10: from a matched route into the JavaScript handler |
| [bun-url-path.md](bun-url-path.md) | 01: URL, path and method |
| [bun-route-compiler.md](bun-route-compiler.md) | 02: which routes Bun matches itself, and the fallback router |
| [bun-lifecycle-middleware.md](bun-lifecycle-middleware.md) | 03: request and response objects, the `use()` chain |
| [bun-query-headers.md](bun-query-headers.md) | 04: query, headers, remote address |
| [bun-response-writer.md](bun-response-writer.md) | 05: status, headers and body into a `Response` |
| [bun-body-streaming.md](bun-body-streaming.md) | 06: request bodies, responses written in parts |
| [bun-websocket.md](bun-websocket.md) | 07: WebSockets |

## Reading them

The write-ups were written while the work was done, and name the tools that were used for it. Those tools are
not in the repository; this is what the names stand for.

- **base, A and B.** The base is the tree before the change; the commit is named at the top of each write-up.
  A is the base and B the changed code, unless a table says otherwise.
- **Interleaved rounds.** The machine (Xeon E5-2696 v3, 18 cores, shared and loaded) drifts by more than most
  of the differences measured. So base and changed code always ran in the same run, alternating (ABBA…), for at
  least 7 rounds, and a table gives the median with the lowest and highest round. A difference inside that
  spread is called noise. Where wall-clock time was too noisy, the tables give server CPU time per request,
  or CPU cycles and instructions from the performance counters.
- **`benchslot <command>`.** A wrapper that waited for two physical cores nobody else was using and exported
  them as `BENCH_SERVER_CPU` and `BENCH_CLIENT_CPU`. The server was pinned to one and the load generator to the
  other with `taskset -c`. Any two idle physical cores do the same.
- **`runtests node|node22|node24|bun|cpp|all`.** A wrapper that ran the suites of the repository as CI runs
  them: `tests/smoke.js`, `strings.js`, `yield.js`, `engines.js`, `esm.mjs` and `json.js` on that Node.js
  version, `yield.js`, `engines.js` and `json.js` on Bun, and `make -C uWebSockets/tests` for `cpp`. From the
  `express-*` write-ups on it also ran `tests/request.js` and `tests/respond.js` on both engines. It printed
  one line per suite, which is what the write-ups quote.
- **`.tools/…`.** A scratch folder, ignored by git, where each harness lived while it was used. The sources a
  result depends on are quoted in the write-up, most of them in an appendix.
- **Area numbers** (01 to 15) are those of the table above. "Pass" and "kept" count the attempts inside one
  area: a pass that showed no measured gain was dropped, and is described with its numbers.
- **"The earlier run", "the inputs".** The area explorations, and a first attempt at combining them, that the
  combined code was made from.
