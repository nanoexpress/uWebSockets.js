# Express layer: the request in one native call each (`getHeaders`, `getFullUrl`, `getBody`)

The Express layer (`src/express/`) took a request in through the uWS API one piece at a time: `forEach` with a
callback per header, `getUrl` and `getQuery` joined in JavaScript, and the body through `onData` into a Node.js
`Readable` that `express.json()` read to its end. Three methods of `uWS.HttpRequest` now give each of these in one
call, and the layer uses them:

- `req.getHeaders()`: all headers in one flat array, `[name0, value0, name1, value1, ...]`, in the order they came,
  the names in lowercase as `forEach` gives them, the values in Latin-1 (one character per byte) as `node:http` gives
  them.
- `req.getFullUrl()`: the request target as it came, path and query (`/a/b?x=1`), what `getUrl()`, `?` and
  `getQuery()` made in JavaScript before.
- `req.getBody()` / `req.getBody(view)`: the body, when all of it came in the packets that carried the head, as an
  `ArrayBuffer`, or copied into a given `TypedArray` or `DataView` (the length is returned). `undefined` when it is
  not all there yet.

`express.json()` (and the other parsers of `src/express/lib/body-parser.js`) take such a body whole, without making
the request's stream. The parser of uWS (`uWebSockets/src/HttpParser.h`) records where a body begins for
`getBody`, and no longer trims bytes from 0x80 up off the ends of header values.

The base is commit 1704eedc, the tree before this work. Files: `src/HttpRequestWrapper.h`,
`uWebSockets/src/HttpParser.h`, `src/express/http.js` (the request half, `release`), `src/express/server.js`
(`_serve`), `src/express/lib/body-parser.js` (`readBody`), `src/bun.js`, `docs/index.d.ts`, `tests/request.js`.
Nothing changes for an application of raw uWS: `getHeader`, `forEach`, `getUrl`, `getQuery` and `getParameter` keep
their decoding, and raw uWS requests cost the same (below).

## In short

Node.js 26.15.0, gcc 14.2, user-space instructions per request of the server, 7 rounds interleaved, medians (all
builds and the CPU time are in [Results](#results-base-against-the-final-code)):

| | base | now | |
|---|--:|--:|--:|
| raw uWS, hello | 5,259 | 5,263 | +0.1 % |
| raw uWS, POST of JSON | 27,654 | 27,658 | 0.0 % |
| layer, hello | 47,470 | 44,322 | −6.6 % |
| layer, 7 browser headers, three of them and the query read | 69,135 | 61,423 | −11.2 % |
| layer, POST of 112 bytes of JSON through `express.json()` | 99,381 | 77,047 | −22.5 % |
| layer, three middlewares | 62,056 | 60,035 | −3.3 % |
| layer, body read as a stream by the route | 90,898 | 87,236 | −4.0 % |
| layer, `express.json()` after an asynchronous middleware | 101,063 | 97,274 | −3.7 % |

Node.js 24 and 22 and clang 18.1 give the same picture: −21.6 % to −22.9 % for the JSON POST, −11.2 % to −11.5 %
with headers, −5.1 % to −6.6 % for hello. Server CPU time per request of the JSON POST: 85.14 → 65.48 µs (Node.js 26),
89.09 → 67.64 (24), 83.16 → 64.83 (22), 77.76 → 61.54 (26, clang). In the Express benchmark of the repository the
layer adds 40.96 µs of CPU to a JSON POST over raw uWS, against 53.78 µs before, and 30.51 against 33.70 µs to a
text response.

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 18 cores, 36 threads), Linux 6.12, shared with other jobs. Node.js 26.15.0
  (V8 14.6), 24.23.0 (V8 13.6), 22.23.5 (V8 12.4), Bun 1.4.5. The addon was built with the flags of `build.c`
  (`-O3 -flto -march=x86-64-v3`) by gcc 14.2 and, for Node.js 26, by clang 18.1 (zig c++ 0.13 over the libstdc++ of
  gcc 14, as clang++-18 builds the release; `__clang_major__` 18, `__AVX2__` 1).
- Every timing ran on two physical cores that nothing else used during the run: the server pinned to one, the load
  generator to the other. Base and changed code ran in the same run, in turns (ABBA…), warmed up first.
- **End to end** (the tables of [Results](#results-base-against-the-final-code)): a harness written for this work.
  For each scenario it starts one server per tree, in a child process, and loads them in turn: 100 keep-alive
  connections, one request in flight on each, from a load generator in C (epoll). 7 rounds of 1 s after 1 s of
  warm-up. Per round it takes the server's CPU time (`process.cpuUsage()`) and the user-space instructions and
  cycles of the server's main thread from the performance counters (`perf_event_open`, as `perf stat -e
  instructions:u` counts them), and divides by the responses. The scenarios and the counter are in
  [Appendix](#appendix-the-harness).
- **Why instructions.** On this machine the CPU time of the same binary moves by 5–10 % between runs; instructions
  move by under 1 % for raw uWS. An example: in the final Node.js 26 run, raw hello took 7.86 µs (7.82–7.99) on the
  base and 9.81 µs (9.73–10.52) on the new code, with 5,259 and 5,263 instructions and 5,351 against 7,033 cycles.
  Three fresh pairs of the same binaries gave 0.957, 0.936 and 0.968 for new/base CPU (instructions 1.001, 0.999,
  1.001; cycles 5,385 → 4,862, 5,252 → 4,740, 5,237 → 4,773). The tables give both; where they disagree, the
  instructions are what changed.
- **Function level**, two ways: (a) a raw uWS handler that does one thing before it replies, against one that only
  replies, end to end as above: the difference is what the thing costs per request, with everything around it
  (garbage collection included); (b) CPU time per call of a method called in a loop inside a handler, 300,000 calls
  after a warm-up loop, one fresh process per round, 9 rounds, median (min–max). The CPU clock of a thread ticks in
  steps, which shows as 13.3 ns steps in (b).
- **The Express benchmark of the repository** (`benchmark/express`), for the floor (raw uWS), the layer before and
  the layer after in one run. A third subject was added to a local copy for this: the layer of the base tree, the
  same server code loading the base's `dist/index.js`.

## 1. All headers in one call: `req.getHeaders()`

**Before**: the layer read the headers with `req.forEach(collect)`, a JavaScript callback per header that pushed the
pair into an array. Each call into JavaScript, with its two strings as arguments, costs more than the work it does.

**Now**: one call. The addon walks the headers of the request and makes the strings into a stack array of up to
200 handles (uWS takes at most 100 headers), then makes the JavaScript array from it at once
(`Array::New(isolate, elements, length)`). The layer's `readRawHeaders` is that call. `req.headers` is built from
its array without `toLowerCase()`, since the names are in lowercase already; `req.rawHeaders` is the array.

### The table of header names

A name such as `user-agent` comes with every request. `forEach` makes it as an internalized string: V8 hashes it and
looks it up in its string table, on every request. That is cheaper than a fresh string as soon as the name is used
as a property key (see `addon-request-accessors.md`, change 3), and `headersOf` uses every name as one. `getHeaders`
goes a step further and keeps the strings: a table per isolate, 256 entries, open addressing with linear probing.
An entry holds the bytes of the name (up to 39) and a `Global<String>` of its internalized string. The hash mixes
the first and the last 8 bytes and the length, which tells apart names that begin alike (`sec-fetch-dest`,
`sec-fetch-mode`). A name found is a compare of its bytes and a handle; a name not found is made as `forEach` makes
it, and put into the table while it holds fewer than 128 names. A table never more than half full keeps every
probe short; a name that finds no place any more costs what it did before.

### Seeded with the names that are sent everywhere

The table fills on first sight, so a client could fill it: 128 made-up names in the first requests of a process,
and every common name that came later would never be kept. So when the table is made, 53 names that browsers,
proxies and API clients send are put in first:

- browsers: `host`, `connection`, `user-agent`, `accept`, `accept-encoding`, `accept-language`, `cookie`,
  `referer`, `origin`, `cache-control`, `pragma`, `upgrade-insecure-requests`, `sec-fetch-dest`, `sec-fetch-mode`,
  `sec-fetch-site`, `sec-fetch-user`, `sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform` (the client hints
  Chromium sends on every request), `priority`, `dnt`, `sec-gpc`;
- conditional and partial requests: `if-none-match`, `if-modified-since`, `if-match`, `if-unmodified-since`,
  `range`, `if-range`;
- bodies, APIs and the protocol: `content-type`, `content-length`, `authorization`, `x-requested-with`, `expect`,
  `transfer-encoding`, `te`, `upgrade`, `sec-websocket-key`, `sec-websocket-version`, `sec-websocket-extensions`,
  `sec-websocket-protocol`, and the CORS preflight's `access-control-request-method` and
  `access-control-request-headers`;
- proxies and tracing: `x-forwarded-for`, `x-forwarded-proto`, `x-forwarded-host`, `x-forwarded-port`,
  `x-real-ip`, `forwarded`, `via`, `x-request-id`, `traceparent`, `tracestate`, `baggage`.

Names of one vendor (`cf-*`, `x-amzn-trace-id`) and the client hints a site has to ask for are left to the rest of
the table: 75 of the 128 names it takes are an application's own, and a `static_assert` keeps the list within a
quarter of the table. A name left out costs what it cost before the table, not more.

What the seeding does, function level (b): `getHeaders()` of a browser request with 7 headers (the `headers`
request of the appendix), in a process whose first requests carried 200 made-up names or none, Node.js 26, 9 rounds,
ns per call:

| | no made-up names first | after 200 made-up names |
|---|--:|--:|
| table not seeded | 433.7 (433.1–592.1) | 646.8 (633.6–673.6) |
| table seeded | 432.9 (419.6–433.7) | 433.6 (420.6–446.8) |

Without the seeding, the six names of that request that the made-up requests did not carry (all but `host`) went
through V8's string table on every call: +213 ns, about 35 ns per name. With it, the made-up names change nothing.

What it costs: the 53 names are made once per isolate, when the addon is loaded. Time to `require()` in a fresh
process, Node.js 26, 61 processes each, interleaved, median (min–max):

| | not seeded | seeded | |
|---|--:|--:|--:|
| `require('dist/index.js')` | 4,969 µs (3,151–6,666) | 5,028 µs (3,175–6,809) | +1.2 % |
| `require` of the `.node` alone | 3,618 µs (2,269–4,660) | 3,479 µs (2,298–5,766) | −3.8 % |

Both differences are far inside the spread of the runs, and of opposite sign: no cost that can be measured at load.

### Header values in Latin-1, as `node:http` gives them

`node:http` gives header values as Latin-1 strings: one character per byte, whatever the bytes are. `forEach`
decodes them as UTF-8 (invalid sequences become U+FFFD), so the layer's `req.headers`, `req.rawHeaders` and
`req.get()` differed from Express on `node:http` for any value with a byte from 0x80 up. `getHeaders` copies the
bytes into one-byte strings (`String::NewFromOneByte`). `forEach` keeps its UTF-8, and `getHeader` gave Latin-1
already, so the raw API is unchanged.

The parser of uWS trimmed whitespace off the ends of a value with `value.back() < 33`, where `char` is signed: a
byte from 0x80 up is negative and was trimmed too. `José` in UTF-8 arrived as `Jos`, and a value of bytes from 0x80
up only arrived empty, for `getHeader` and `forEach` as well. The bytes are now compared as `unsigned char`: spaces
and tabs are trimmed, nothing else.

The same raw request bytes went to Express 5.3.0 on `node:http`, to the layer of the base and to the new layer,
which answered with what the request looked like to them: `req.headers`, `req.rawHeaders`, `req.get()`, `req.url`,
`req.path`, `req.query`, and the status. 12 header values (UTF-8 inside, at the start, at the end and alone; invalid
UTF-8; a lone 0xFF; 0xFF inside; Latin-1 `é`; bytes from 0x80 up only; high bytes between spaces; ASCII) times 7
targets (ASCII; percent-encoded UTF-8 and `%FF`; raw UTF-8, raw 0xFF and raw invalid UTF-8 in the path and in the
query): 84 requests.

- The new layer answered as Express on `node:http` in 84 of 84. The base differed in 22: the 11 values with high
  bytes, on the 2 targets that are accepted.
- The targets with raw bytes from 0x80 up get 400 from `node:http`, from both layers and from raw uWS. Neither side
  accepts what the other refuses, so the URL that reaches a handler is ASCII, and the same.
- Raw uWS on the same requests: `getHeader` gives the Latin-1 of the bytes and `forEach` their UTF-8, whole now.
- Under Bun the adapter gives the values as `Request.headers` of Bun gives them, not converted. They were not
  compared with `node:http`.

### Numbers

Function level (a), raw uWS, a GET with 7 browser headers, Node.js 26, 7 rounds, instructions and CPU per request:

| handler | instructions | CPU µs | over a reply |
|---|--:|--:|--:|
| reply only | 5,944 (5,940–6,028) | 7.53 (7.44–7.83) | |
| `forEach` into an array, as the layer did | 14,599 (14,597–14,614) | 10.74 (10.71–10.92) | +8,655 |
| `getHeaders()` | 9,215 (9,213–9,276) | 9.19 (9.15–9.33) | +3,271 |

Function level (b): `getHeaders()` of a POST with 5 headers, 346.5 ns (346.5–359.9) per call.

## 2. The URL in one call: `req.getFullUrl()`

**Before**: `_serve` made the URL as `query === undefined ? getUrl() : getUrl() + '?' + query`, with `getQuery()`
first: two calls and a string concatenation. **Now**: `getFullUrl()` returns the target as the parser holds it, in
one string, through the one-byte path of the accessors (`newUtf8String`). A target that ends in `?` keeps it, as
before (`getQuery()` gave `''` there); a fragment is kept as it came. The method stays a second call
(`getCaseSensitiveMethod`).

Function level (a), raw uWS, Node.js 26, 7 rounds: `getUrl()`, `getQuery()` and `getCaseSensitiveMethod()` on
`/q?name=world&page=2` cost 7,014 (7,008–7,030) instructions per request against 5,942 for a reply: +1,072.
`getFullUrl()` and `getCaseSensitiveMethod()` cost 6,477 (6,473–6,488): +535. `getFullUrl()` alone on `/` of the POST:
7,608 (7,607–7,623) against 7,435: +173. Function level (b): 39.9 ns (39.9–79.8) per call.

## 3. A body that came with its head: `req.getBody()` and `express.json()`

A JSON POST of a few hundred bytes nearly always comes in the packet of its head. The layer still gave it the way of
a large upload: `onAborted` and `onData` registered on the uWS response; per chunk an `ArrayBuffer` made in C++,
copied into a `Buffer` and detached; `push` into the request's `Readable`, made for the purpose with its state and
listeners; `data` and `end` events read by `readBody`, which concatenated the chunks.

**In uWS**: `HttpRequest::getBody()`. The parser records where the body would begin (after the head of this
request) and where the data received ends. When the request has no `Transfer-Encoding`, one `Content-Length` that the
parser will accept (digits only, at most 18, no second one that differs), and that many bytes are there, it returns
them in place. Otherwise there is no body to give yet.

**In the addon**: `req.getBody()` copies them into a new `ArrayBuffer`; `req.getBody(view)` copies them into the
view when they fit and returns their length. A body of 0 bytes is an empty `ArrayBuffer` or 0. Anything that is not
a view throws a `TypeError`.

**In the layer**: `readBody` (body-parser) first asks the request to take its body (`_takeBody`). That is so when
the body is not encoded (no `Content-Encoding` to inflate), its `Content-Length` is within the limit and not 0,
no decoder was set, the uWS handler still runs, the response is open, and nothing has read the request or listened
to it. Then the body is copied with `getBody(view)` into a `Buffer.allocUnsafe(length)` (from Node.js's pool below
4 kB, as raw-body's `Buffer.concat` allocates the body), or as `Buffer.from(getBody())` from 4 kB up. The request
counts as read: `complete`, its listeners as `readBody` would have left them. A stream made later is made as one
that ended. Every other request is read as before.

Function level (b), Node.js 26, a POST of 112 bytes, 9 rounds, ns per call:

| | ns |
|---|--:|
| `getBody(Buffer.allocUnsafe(112))`, as the layer takes it | 145.1 (140.6–147.2) |
| `getBody(buffer)`, the same buffer again | 66.7 (66.7–80.0) |
| `getBody()`, a new `ArrayBuffer` | 387.1 (370.4–518.4) |
| `Buffer.from(getBody())` | 477.9 (464.1–519.1) |

End to end, function level (a): a raw handler that registers `onAborted` and `onData` and replies at the last
chunk costs 12,368 (12,363–12,391) instructions per request, against 7,433 (7,427–7,447) for a reply: +4,935.
`getBody()` into an `ArrayBuffer`: 9,590 (9,588–9,603), +2,155; `Buffer.from(getBody())`: 10,153 (10,145–10,166),
+2,718. With a view: 8,385 (8,378–8,400), +952; that run's view was 2 bytes shorter than the body, so the copy, a few
nanoseconds in (b), is not in it.

### When the body is delivered: left to `onData`

The body is in hand while the handler runs, but `readBody` must not call back then. It calls back when `onData`
gives the last chunk, which uWS does after the handler has returned and the ticks and microtasks it left have run,
and then in a tick, as the stream's `end` would have. `_takeBody` registers that `onData`, and `deliverTaken` hands
over the body. When the response is sent before the handler returns, uWS gives no body to the request, so
`release()` drops the delivery. The base never ran the route then, and neither does the new code.

The first version handed over the body right away, from `readBody`. In an earlier run it took the JSON POST from
99,325 to 72,564 instructions (−26.9 %; the delivery by `onData`: 98,851 → 76,803 in a later run, −22.3 %). Two
checks showed what it changed:

- Order. A middleware before `express.json()` schedules a tick, two microtasks and an immediate; the route logs
  when it runs. A second route reads the body itself, as a stream, behind the same middleware:

  | | the route after `express.json()` | a streamed read |
  |---|---|---|
  | Express 5.3.0 on `node:http` | tick, micro, micro2, route, immediate | tick, data, micro, micro2, end, immediate |
  | layer, base | tick, micro, micro2, route, immediate | tick, micro, micro2, data, end, immediate |
  | first version | tick, **route**, micro, micro2, immediate | tick, **data, end**, micro, micro2, immediate |
  | as it is now | tick, micro, micro2, route, immediate | tick, micro, micro2, data, end, immediate |

- A response ended by a middleware right after `next()`, in the handler. The base never runs the route after
  `express.json()`. The first version ran it, and the route's own `res.end()` threw an uncaught
  `ERR_STREAM_WRITE_AFTER_END`. Now the route does not run, as on the base. (Express on `node:http` runs it; the
  layer differed there before, and still does.)

A third check schedules random trees from a middleware: 1 to 4 callbacks, each a tick, a microtask or a microtask
behind another, and under each up to 2 more, four levels deep; one request in three calls `next()` from a
microtask. 300 requests to a route after `express.json()` and 300 to a streamed read log the order they saw. As it
is now, 0 of the 600 differ from the base, with two seeds.

### Tried and dropped

- **Microtask, then tick.** Instead of `onData`, the body was handed over from a tick queued by a microtask: after
  the ticks the handler left and the microtasks they queue. Every pattern of the order check above matched the base.
  On the random trees, 364 of 600 differed: a tick queued by a microtask that was queued later still came after the
  delivery. Two rounds of microtask and tick: 49 of 600; three or four rounds: 0 of 600. Three rounds cost 4.6 k
  instructions more than one (Node.js 26, 7 rounds, instructions per request):

  | | one round | three rounds | |
  |---|--:|--:|--:|
  | JSON POST | 73,405 | 78,050 | +6.3 % |
  | streamed read | 81,779 | 85,931 | +5.1 % |
  | `express.json()` after an async middleware | 91,610 | 96,163 | +5.0 % |

  Against the delivery by `onData` (another run, 7 rounds, instructions and CPU per request):

  | | base | one round | by `onData` |
  |---|--:|--:|--:|
  | JSON POST | 98,851 / 74.03 µs | 73,058 / 57.07 µs | 76,803 / 60.61 µs |
  | streamed read | 90,900 / 68.82 µs | 81,607 / 64.77 µs | 86,858 / 68.47 µs |
  | `express.json()` after an async middleware | 101,116 / 79.76 µs | 91,590 / 71.17 µs | 97,506 / 73.86 µs |

  The rounds approximate the moment `onData` has by construction: any number of them is right only for the trees
  it was tried on, and three cost as much as `onData`. Dropped for `onData`, which costs 3.7 k instructions more than
  one round on the JSON POST.
- **The whole body pushed into the stream.** Part of the same versions: when the handler returned with the response
  open and the whole body in the packet, the body was pushed into the request's stream at once (in the round
  version, from the tick), without `onData`, for a route that reads the stream itself and for a parser that comes
  after an asynchronous step. That is the gap between one round and `onData` on the streamed read above, 5.3 k
  instructions (81,607 against 86,858), and on the asynchronous middleware, whose `express.json()` then reads a
  stream: 5.9 k (91,590 against 97,506). Pushed at once, `data` and `end` came before the middleware's
  microtasks (the table above); with rounds, they were exact on the simple patterns only, as above. Dropped: a
  streamed read keeps `onData`.

## Results: base against the final code

### The harness of this work

Instructions per request (user space, the server's main thread), base → now, 7 rounds interleaved, medians:

| | Node 26 gcc | Node 24 gcc | Node 22 gcc | Node 26 clang |
|---|---|---|---|---|
| raw/hello | 5,259 → 5,263 (+0.1 %) | 5,808 → 5,810 (0.0 %) | 5,832 → 5,835 (+0.1 %) | 4,636 → 4,639 (+0.1 %) |
| raw/headers | 10,608 → 10,610 (0.0 %) | 11,066 → 11,064 (0.0 %) | 11,454 → 11,455 (0.0 %) | 9,671 → 9,676 (+0.1 %) |
| raw/json | 27,654 → 27,658 (0.0 %) | 28,940 → 28,886 (−0.2 %) | 29,104 → 29,177 (+0.3 %) | 26,775 → 26,829 (+0.2 %) |
| layer/hello | 47,470 → 44,322 (−6.6 %) | 47,305 → 44,467 (−6.0 %) | 48,703 → 46,060 (−5.4 %) | 46,397 → 44,025 (−5.1 %) |
| layer/headers | 69,135 → 61,423 (−11.2 %) | 70,069 → 62,107 (−11.4 %) | 72,336 → 64,088 (−11.4 %) | 68,331 → 60,466 (−11.5 %) |
| layer/json | 99,381 → 77,047 (−22.5 %) | 100,653 → 77,659 (−22.8 %) | 101,418 → 79,530 (−21.6 %) | 98,000 → 75,531 (−22.9 %) |
| layer/mw3 | 62,056 → 60,035 (−3.3 %) | 63,558 → 61,013 (−4.0 %) | 65,525 → 62,677 (−4.3 %) | 61,301 → 58,325 (−4.9 %) |
| layer/stream-json | 90,898 → 87,236 (−4.0 %) | 91,812 → 86,994 (−5.2 %) | 94,047 → 90,020 (−4.3 %) | 89,370 → 85,995 (−3.8 %) |
| layer/async-json | 101,063 → 97,274 (−3.7 %) | 101,460 → 97,232 (−4.2 %) | 103,990 → 99,096 (−4.7 %) | 100,027 → 96,486 (−3.5 %) |

Server CPU µs per request, the same runs:

| | Node 26 gcc | Node 24 gcc | Node 22 gcc | Node 26 clang |
|---|---|---|---|---|
| raw/hello | 7.86 → 9.81 (+24.8 %) | 8.84 → 8.38 (−5.2 %) | 8.16 → 8.41 (+3.1 %) | 7.05 → 7.02 (−0.4 %) |
| raw/headers | 10.67 → 10.33 (−3.2 %) | 11.16 → 10.22 (−8.4 %) | 11.39 → 10.80 (−5.2 %) | 9.00 → 8.77 (−2.6 %) |
| raw/json | 23.29 → 25.36 (+8.9 %) | 26.20 → 27.42 (+4.7 %) | 25.79 → 25.53 (−1.0 %) | 23.24 → 22.82 (−1.8 %) |
| layer/hello | 34.53 → 34.67 (+0.4 %) | 34.20 → 33.64 (−1.6 %) | 36.46 → 37.12 (+1.8 %) | 32.37 → 32.00 (−1.1 %) |
| layer/headers | 43.71 → 42.77 (−2.2 %) | 47.44 → 44.19 (−6.9 %) | 45.12 → 42.59 (−5.6 %) | 38.22 → 41.03 (+7.4 %) |
| layer/json | 85.14 → 65.48 (−23.1 %) | 89.09 → 67.64 (−24.1 %) | 83.16 → 64.83 (−22.0 %) | 77.76 → 61.54 (−20.9 %) |
| layer/mw3 | 41.67 → 40.50 (−2.8 %) | 45.58 → 45.26 (−0.7 %) | 43.34 → 45.91 (+5.9 %) | 40.43 → 38.89 (−3.8 %) |
| layer/stream-json | 72.99 → 72.72 (−0.4 %) | 82.02 → 77.41 (−5.6 %) | 75.12 → 82.32 (+9.6 %) | 70.55 → 64.02 (−9.3 %) |
| layer/async-json | 80.23 → 78.04 (−2.7 %) | 83.25 → 83.81 (+0.7 %) | 81.06 → 80.19 (−1.1 %) | 73.58 → 73.89 (+0.4 %) |

- The JSON POST is the one gain larger than the noise of CPU time on every build: −21 % to −24 %. The other layer
  rows move by 3–11 % in instructions, which CPU time follows only within its noise (±10 %).
- Raw uWS: instructions within ±0.3 %. Its CPU rows are noise: the +24.8 % of raw/hello is the run described in
  [Machine and method](#machine-and-method), which fresh pairs gave as −3 % to −6 %.
- The logs of these runs kept the medians. Where the min–max was kept (the Node.js 26 run), the instructions of raw
  uWS stayed within 0.4 % of the median, and the base layer's hello within 47,407–48,650.

### The Express benchmark of the repository: floor, layer before, layer after

Node.js 26.15.0, gcc, 100 connections, 7 rounds of 1 s warm-up and 3 s measured, the three subjects interleaved,
the server on one core and the load generator on both threads of another. Median (min–max):

| scenario | | uws (floor) | layer, base | layer, now |
|---|---|--:|--:|--:|
| text: `res.type().send()` of 13 bytes | req/s | 116,015 (115,207–117,588) | 23,645 (22,665–24,606) | 25,569 (24,165–26,004) |
| | CPU µs/req | 8.59 (8.50–8.68) | 42.29 (40.64–44.12) | 39.10 (38.58–41.24) |
| | instructions/req | 6,573 (6,572–6,574) | 60,956 (60,497–67,645) | 56,138 (55,590–61,379) |
| headers: three read with `req.get()`, three set | req/s | 90,126 (81,833–92,108) | 21,005 (20,791–22,372) | 21,709 (19,565–22,090) |
| | CPU µs/req | 11.09 (10.86–12.26) | 47.44 (44.63–48.09) | 46.21 (45.12–50.93) |
| | instructions/req | 13,528 (13,348–13,563) | 85,179 (82,226–86,377) | 76,925 (76,353–78,757) |
| query: three parameters from `req.query` | req/s | 102,925 (96,969–105,385) | 20,715 (20,364–22,990) | 22,129 (21,740–23,952) |
| | CPU µs/req | 9.68 (9.42–10.28) | 48.27 (43.49–49.10) | 45.18 (41.75–45.99) |
| | instructions/req | 9,680 (9,678–9,681) | 79,293 (77,412–81,295) | 71,663 (70,951–74,657) |
| cookies: cookie-parser, two read, one set | req/s | 93,950 (92,709–96,999) | 20,233 (19,751–21,629) | 21,758 (21,069–22,194) |
| | CPU µs/req | 10.64 (10.24–10.75) | 49.42 (46.23–50.63) | 45.95 (45.05–47.32) |
| | instructions/req | 10,882 (10,880–10,886) | 78,107 (76,183–80,171) | 71,992 (70,435–74,313) |
| post-json: 200 bytes through `express.json()` | req/s | 51,614 (51,254–52,393) | 13,693 (13,263–14,154) | 16,610 (16,275–17,296) |
| | CPU µs/req | 19.24 (19.08–19.51) | 73.02 (70.64–75.64) | 60.20 (57.81–61.44) |
| | instructions/req | 24,852 (24,815–24,857) | 107,622 (104,952–112,147) | 81,393 (80,136–84,447) |
| router: 50 routes in a nested router, the last hit | req/s | 107,578 (106,773–110,934) | 18,291 (17,875–21,008) | 21,678 (21,090–22,521) |
| | CPU µs/req | 9.28 (8.98–9.36) | 54.67 (47.76–55.94) | 46.12 (44.53–47.41) |
| | instructions/req | 7,709 (7,708–7,711) | 94,416 (91,451–95,784) | 88,202 (86,445–90,050) |

What the layer adds over raw uWS, base → now: CPU µs per request 33.70 → 30.51 (text), 36.35 → 35.12 (headers),
38.59 → 35.50 (query), 38.78 → 35.31 (cookies), 53.78 → 40.96 (post-json), 45.39 → 36.84 (router); instructions
54,383 → 49,565, 71,651 → 63,397, 69,613 → 61,983, 67,225 → 61,110, 82,770 → 56,541 (−31.7 %), 86,707 → 80,493.
The router's −15.6 % of CPU is more than its −6.6 % of instructions explains: the base's rounds spread from 47.76 to
55.94 µs there. The harness's check (`--check`) gave the same answer as Express from every subject in all 15 of its
scenarios.

### Where a request's time goes now

The profile of the same harness (`--profile`), Node.js 26, self time of the functions in µs per request:

- text (37.28 µs of CPU, 53,301 instructions, 4,623 bytes allocated per request): the headers cost 1.37 µs
  (`getHeaders` 0.43, its caller `readRawHeaders` 0.51, `headersOf` 0.43), `getFullUrl` 0.34.
- post-json (66.21 µs, 83,229 instructions, 6,916 bytes): the body 3.16 µs (`getBody` 1.02, `_takeBody` 0.55,
  `onData` 0.59, `readBody` 1.00), the headers 2.34 µs (`getHeaders` 0.55, `readRawHeaders` 0.93, `headersOf` 0.87),
  JSON parsing 3.49 µs.
- The largest items are on the response side: the ETag's hash (`oneShotDigest`) 1.98 and 3.79 µs, `setHeader` 1.76
  and 3.04, `writeHeaders` 1.41 and 2.47, `validateHeaderValue` 0.99 and 1.52 (text and post-json).

## Correctness

- The suites of the repository (`tests/smoke.js`, `strings.js`, `yield.js`, `engines.js`, `esm.mjs` and `json.js`
  on Node.js 22, 24 and 26; `yield.js`, `engines.js` and `json.js` on Bun; `make -C uWebSockets/tests`): pass, as on
  the base. With the seeded table, the Node.js 26 suites with `request.js` pass again.
- The Express suite (`tests/express/run.js`, the tests of Express 5.3.0 against the layer): Node.js 26, 24 and 22,
  1,256 passed and the same 5 failed as on the base (three `res.redirect` Content-Type tests and two of
  cookie-sessions); Bun 1,245 passed and 16 failed, as on the base. The 24 checks of `tests/express/lib` against
  the npm packages they replace: all pass, with the counts they had on the base.
- `tests/request.js`, new: raw requests written byte for byte; `getHeaders` against `forEach` (order, duplicates,
  empty values, UTF-8 and Latin-1 bytes, 180 names and more than the table takes, names longer than 39 bytes);
  `getFullUrl` against `getUrl` and `getQuery`; `getBody` against `onData` for a body that came whole, of
  `Content-Length: 0`, later, in part, chunked, pipelined, and after a head in two packets; values that start with,
  end with and are only bytes from 0x80 up, raw and through the layer; 200 made-up names in the first requests, then
  the common names. 82 checks pass on Node.js 22, 24 and 26, 61 on Bun.
- A differential check of the base against the new code: the same random requests, written byte for byte and split
  into the same packets (all in one, after the head, inside the head, inside the body, pipelined with the next), to
  a server of each tree. Routes with `express.json()`, `text()`, `raw()` and `urlencoded()` at limits of 10, 100 and
  100,000 bytes, reached at once or after an asynchronous step, which look at the request's stream at once or
  later; routes that read the body as a stream at once, later or never. Random methods, queries, header names
  (duplicates, cookies, long names) and values, content types, gzip-encoded and chunked bodies. The responses must be
  the same but for `Date`; with a second flag the routes also answer with the request's state (`complete`, its
  listeners, its stream's state). 1,500 connections per seed: seeds 9, 10, 11, 12 and 14 the same in 1,500 of 1,500
  (about 1,250 answered 200, the rest 400, 413 and 415). Seeds 9 to 11 ran before the Latin-1 values; from seed 12
  on, the bytes from 0x80 up in the answers are masked, since they now differ from the base on purpose. Seed 13,
  with the request's state, at 16 connections at a time: 1 of 1,500 differed, twice: a `complete` read two
  `setImmediate` after the handler, on a route that never reads its chunked body, whose second packet came 25 ms
  later; at 4 at a time it was the same.
- Under ASan and UBSan (the addon built with `-fsanitize=address,undefined` by gcc 14.2, Node.js 26): `tests/request.js`,
  the comparison with Express on `node:http`, the order checks and the differential (seed 14, with the request's
  state): no report from the sanitizers, and the same results. The seeding: `tests/request.js` and the 200 made-up
  names before 330,000 `getHeaders()` calls ran clean. Built by clang 18.1 as well, the seeded table passes
  `tests/request.js`.
- Bun: `getHeaders`, `getFullUrl` and `getBody` are in `src/bun.js` with the same results, except that `getBody()`
  gives nothing while there is a body, since what of it is there is not known before it is read: the layer reads it
  by `onData` there, as before.

## What was left out, and why

- **Calling the handler directly instead of through `node::MakeCallback`.** Raw hello through `app.use()`, which
  calls directly, costs 4,513 instructions against 5,263 through `get()`: 750 per request, 1.7 % of a layer hello.
  But `MakeCallback` is what runs the ticks and microtasks the handler left before uWS goes on (and before the cork
  ends), and the delivery of bodies above depends on that moment. Not changed.
- **Method and URL as arguments of the handler.** Under 1 % of a layer request (the two calls cost 535 instructions
  together). Not built.
- **The remote address in Node.js form** (`req.ip`, `req.socket.remoteAddress`): 12,406 instructions per request
  against 7,434 for a reply (+4,972), of which `getRemoteAddressAsText()` alone is +3,227. Only for requests that
  read it, and it belongs to the response side and the socket: left for that work.
- **The final handler's closure and `res.locals` made only when used.** They are made per request in the router and
  in the response; left to the work on those files.
- **A native query parser.** Not attempted: `req.query` goes through the query parser the application sets
  (`node:querystring` by default), whose results for repeated keys, arrays and bad escapes a native one would have
  to repeat exactly.
- **Bodies over several packets without the stream.** A native collector (as `res.collectBody`) would have to give
  raw-body's errors exactly: 413 with the length received, `request aborted`, `request size did not match content
  length`. Not built.

## What is left on the request path

Estimates, from the numbers above:

- **The method in the same call as the URL**: about 360 instructions per request (`getFullUrl` with
  `getCaseSensitiveMethod` +535, `getFullUrl` alone +173), under 1 % of a layer request.
- **`req.headers` only when read**: the object costs 0.43–0.87 µs per request (`headersOf`), and the array
  0.51–0.93 µs (`readRawHeaders`). Express reads headers on most requests itself (`content-type` for the parsers,
  `fresh`, `accepts`), so this needs native single-header lookups, and a copy of the headers before the handler
  returns, when uWS's memory of the request goes away. Up to about 1 µs for a route that reads few headers.
- **A body read after the handler returned** (any asynchronous middleware before `express.json()`, such as a session
  store) still takes the stream: 97,274 instructions and 78.04 µs for the asynchronous middleware against 77,047 and
  65.48 µs for the JSON POST, about 20 k instructions and 12 µs. Copying the body when the handler returns, and
  handing it over at the moment of `onData` to whichever reader comes, could save most of that; it must keep the
  order checks above.
- **Bodies over several packets**: the stream too, the same 10–20 k instructions as the streamed read (87,236) and
  the asynchronous middleware (97,274) against the JSON POST (77,047).
- **The remote address**: 4,972 instructions for the requests that read it (above).
- What the layer adds now is mostly the response: in the profile the ETag, `setHeader`, `writeHeaders` and the
  header validation take 6–11 µs of the 29–47 µs the layer adds to text and post-json.

## Reproduce

Build the addon with the flags of `build.c` for each Node.js version (`-O3 -flto -march=x86-64-v3`), and the base
(commit 1704eedc) the same way in a second checkout. Then:

```bash
# tests
node tests/request.js && bun tests/request.js
node tests/express/run.js && bun tests/express/run.js    # the tests of Express 5.3.0 against the layer

# the Express benchmark of the repository, on two reserved cores (see benchmark/express/README.md)
node benchmark/express/run.js --check
node benchmark/express/run.js --subjects uws,uws-express --scenarios text,headers,query,cookies,post-json,router
node benchmark/express/run.js --profile uws,uws-express text,post-json
# the layer of the base: the same, with --target <the base checkout>/dist/index.js
```

The functions of (b) and the time to `require()` are the scripts in the appendix, run on one reserved core
(`taskset -c <core>`).

## Appendix: the harness

The servers of the end-to-end harness, one scenario per process (`root` is the tree measured):

```js
const uWS = require(path.join(root, 'dist/index.js'));
const raw = {
    'raw/hello': (res) => res.end('Hello World!'),
    'raw/headers': (res, req) => {
        const agent = req.getHeader('user-agent'), accept = req.getHeader('accept');
        const language = req.getHeader('accept-language'), name = req.getQuery('name');
        res.writeHeader('Content-Type', 'text/plain; charset=utf-8').end(`${name} ${agent.length} ${accept.length} ${language}`);
    },
    'raw/json': (res) => {
        res.onAborted(() => {});
        let body = null;
        res.onData((chunk, isLast) => {
            const part = Buffer.from(chunk.slice(0));
            body = body === null ? part : Buffer.concat([body, part]);
            if (isLast) {
                const value = JSON.parse(body);
                res.cork(() => res.writeHeader('Content-Type', 'application/json; charset=utf-8').end(JSON.stringify({ ok: true, id: value.id })));
            }
        });
    },
};
// served with uWS.App().get('/*', ...) (post for raw/json); the layer's with express = uWS, app = express():
const layer = {
    'layer/hello': (app) => app.get('/', (req, res) => res.send('Hello World!')),
    'layer/headers': (app) => app.get('/q', (req, res) => {
        const agent = req.get('user-agent'), accept = req.headers.accept, language = req.get('accept-language');
        res.type('text/plain').send(`${req.query.name} ${agent.length} ${accept.length} ${language}`);
    }),
    'layer/json': (app, express) => {
        app.use(express.json());
        app.post('/', (req, res) => res.json({ ok: true, id: req.body.id }));
    },
    'layer/mw3': (app) => {
        app.use((req, res, next) => { req.one = 1; next(); });
        app.use((req, res, next) => { req.two = 2; next(); });
        app.use((req, res, next) => { res.set('X-Three', '3'); next(); });
        app.get('/', (req, res) => res.json({ one: req.one, two: req.two }));
    },
    'layer/stream-json': (app) => app.post('/', (req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => res.json({ ok: true, id: JSON.parse(Buffer.concat(chunks)).id }));
    }),
    'layer/async-json': (app, express) => {
        app.use((req, res, next) => Promise.resolve().then(next));
        app.use(express.json());
        app.post('/', (req, res) => res.json({ ok: true, id: req.body.id }));
    },
};
```

The requests (the same bytes on every connection, again on each response):

```js
const BROWSER = 'Host: localhost:3000\r\nUser-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n' +
    'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8\r\nAccept-Language: en-US,en;q=0.9\r\nAccept-Encoding: gzip, deflate, br\r\n' +
    'Connection: keep-alive\r\nCookie: session=7f3a9c2e1b; theme=dark\r\n';
const JSON_BODY = JSON.stringify({ id: 4711, name: 'Ada Lovelace', email: 'ada@example.com', tags: ['math', 'engines'], active: true, score: 98.5 }); // 112 bytes
const requests = {
    hello: 'GET / HTTP/1.1\r\nHost: localhost:3000\r\nUser-Agent: curl/7.68.0\r\nAccept: */*\r\n\r\n',  // also mw3
    headers: `GET /q?name=world&page=2 HTTP/1.1\r\n${BROWSER}\r\n`,
    json: `POST / HTTP/1.1\r\nHost: localhost:3000\r\nUser-Agent: curl/7.68.0\r\nAccept: application/json\r\nContent-Type: application/json\r\nContent-Length: 112\r\n\r\n${JSON_BODY}`,
};
```

The function-level handlers of (a) are raw handlers on the `headers` and `json` requests: a reply alone
(`res.end('Hello World!')`, and for the POST a JSON reply without reading the body), or one of the calls above
before it.

The counter reads the user-space instructions and cycles of the server's main thread whenever the harness asks,
before and after each round:

```c
static int open_counter(pid_t pid, uint64_t config) {
    struct perf_event_attr a; memset(&a, 0, sizeof a);
    a.type = PERF_TYPE_HARDWARE; a.size = sizeof a; a.config = config;   /* PERF_COUNT_HW_INSTRUCTIONS, _CPU_CYCLES */
    a.exclude_kernel = 1; a.exclude_hv = 1;
    return (int) syscall(SYS_perf_event_open, &a, pid, -1, -1, 0);        /* pid: the server process, its main thread */
}
```

The load generator opens 100 connections with `TCP_NODELAY`, writes the request on each, and with epoll writes it
again on a connection as soon as a whole response (by its `Content-Length`) has come back; it counts the responses
for the given time.

Function level (b), `getHeaders()` after made-up names (arguments: the tree's `dist`, then `1` for 200 made-up
names first or `0` for none):

```js
const uWS = require(path.resolve(process.argv[2], 'index.js'));
let sink = 0, result = null;
uWS.App().any('/*', (res, req) => {
    sink += req.getHeaders().length;
    if (req.getUrl() === '/measure') {
        for (let i = 0; i < 30000; i++) sink += req.getHeaders().length;
        const t = process.threadCpuUsage();
        for (let i = 0; i < 300000; i++) sink += req.getHeaders().length;
        const d = process.threadCpuUsage(t);
        result = (d.user + d.system) * 1000 / 300000;
    }
    res.end('ok');
}).listen('127.0.0.1', 0, async (token) => {
    // when argv[3] is '1': 4 requests to /made-up, each with 50 headers x-made-up-<request>-<i>: <i>;
    // then GET /measure with the BROWSER headers; print result
});
```

The calls of the body and the URL were timed the same way, inside the handler of one POST of `JSON_BODY` to `/?a=1`
(`getBody(Buffer.allocUnsafe(112))`, `getBody(buffer)`, `getBody().byteLength`, `Buffer.from(getBody())`,
`getFullUrl()`, `getHeaders()`), each in a loop of 300,000 after one of warm-up.

The time to `require()`, in turns between the two trees:

```js
for (let r = 0; r < 61; r++) for (const tree of r % 2 ? [B, A] : [A, B])
    execFileSync('taskset', ['-c', core, process.execPath, '-e',
        'const t = process.hrtime.bigint(); require(process.argv[1]); console.log(Number(process.hrtime.bigint() - t) / 1e3)',
        path.join(tree, 'dist/index.js')]);   // and dist/uws_linux_x64_147.node for the addon alone
```
