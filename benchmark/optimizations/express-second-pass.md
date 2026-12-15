# Express layer: what it still adds to a request, second pass (`express-second-pass`)

Area: what the Express layer (`src/express/`) costs a request beyond the floor, the same answer written by
hand on the uWS API: the time the server spends in the kernel, the ETag, large responses, and the calls into
the addon. Changed: `src/HttpResponseWrapper.h` (`res.respondWithETag()`), `src/addon.cpp` (the tag of
`uWS.etag()` made by a function both use), `src/express/response.js` and `src/express/http.js` (`res.send()`
leaves the built-in ETag to that call), `docs/index.d.ts`, `tests/respond.js`, `tests/api.js`,
`tests/express/lib/etag.js`, `tests/types/uws/respond-with-etag.ts`.

Engines: Node 26.15 (V8 14.6), 24.23 and 22.23; Bun 1.4.5 for behaviour. Release builds (`-O3 -flto
-march=x86-64-v3`), gcc 14.2, and clang 18 for Node 26. Measured on `31eae702` (submodule `1ebb4ea`).
The layer has been merged with later work since (`app.listen(uwsApp)`, node:http's classes, the body of a HEAD
request decided when it arrives): the change is the same there, with one more condition in `sendsTagged()`
(`res._forHead`), and the numbers below are those of `31eae702`.

## In short

| lead | what it turned out to be | change | effect |
| --- | --- | --- | --- |
| A. kernel time, 10–11 µs per request against the floor's 5.5–6 | the same system calls, one `recvfrom` and one `sendto` per response; `sendto` takes 1.65–1.95 × as long. The floor's `sendto` slows the same way when it writes 256 kB of memory per request: the kernel's work follows the cache footprint of what runs between two calls | none in the layer's calls, which are already the fewest | — |
| B. ETag | the tag was made in one call to the addon and sent in another; `req.fresh`, `res.set('ETag')` and the head line were JavaScript in between | `res.respondWithETag()`: one call converts the body, hashes it and sends it with the `ETag` line; `res.send()` uses it when nothing can see the difference | instructions per request: text −10 %, json −8.5 %, headers −9 %, buffer −2 %, post-json −4 %, json-100k −3.5 % (at the edge of the spread); CPU time: text −11 % and json −9 % in the last run, the rest within the noise; one call into the addon less per response |
| C. large responses | head and body already go out as one write: the head with `MSG_MORE`, then the body, as for the floor. The fifth segment is the server's delayed ACK of a request that waits more than 40 ms for its answer when 100 connections are served at once | none | — |
| D. calls into the addon | per call: `getHeaders` 0.74 µs, `onAborted` 0.33, `getFullUrl` 0.14, `getCaseSensitiveMethod` 0.13, `isAncient` 0.05; `etag` + `respond` 2.2 µs for a text response against 1.4 for `respondWithETag` | the `etag` call is gone (B) | 6 → 5 calls per response |

CPU per request, end to end, Node 26, medians of seven interleaved rounds (min–max). "before" is the package
built from `31eae702` untouched, "after" with this work, the floor the same answer by hand on the uWS API:

| scenario | floor µs/req | before µs/req | after µs/req | instructions/req before → after | kernel µs/req before → after (floor) |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 8.47 | 26.69 (25.84–27.35) | 23.82 (22.69–25.22) | 34,842 → 31,349 (−10.0 %) | 10.05 → 9.28 (5.33) |
| json | 10.41 | 29.37 (28.16–29.64) | 26.78 (25.92–27.89) | 38,080 → 34,825 (−8.5 %) | 10.25 → 9.98 (6.34) |
| headers | 10.87 | 30.61 (30.33–31.20) | 30.74 (30.42–30.95) | 52,177 → 47,592 (−8.8 %) | 9.84 → 9.97 (6.01) |
| buffer | 11.04 | 38.26 (37.29–38.96) | 37.28 (36.49–37.83) | 134,090 → 130,970 (−2.3 %) | 10.99 → 10.91 (7.39) |
| post-json | 19.16 | 50.91 (49.36–51.25) | 50.68 (46.70–51.37) | 62,242 → 59,764 (−4.0 %) | 14.01 → 13.85 (8.37) |
| json-100k ¹ | 215.73 | 509.56 (499.34–574.07) | 497.59 (488.00–509.20) | 3,623,776 → 3,497,018 (−3.5 %) | 35.16 → 32.86 (31.53) |
| conditional ² | 18.05 | 32.28 (28.75–33.54) | 31.23 (27.46–32.84) | 39,651 → 39,973 (+0.8 %) | 12.29 → 11.29 (8.78) |
| not-found ² | 11.36 | 28.64 (27.52–29.77) | 26.24 (24.89–27.53) | 37,072 → 37,303 (+0.6 %) | 11.22 → 10.21 (6.65) |

¹ A run of its own, with text beside it (text: 26.21 → 23.44 µs, 34,723 → 31,445 instructions), before the last
edit, which moved the check next to the ETag block it replaces (the same operations). The before side measured
3,525,679 instructions in another run: −3.5 % is at the edge of the spread.
² From the first full run, before the last two edits; their path is the one of before on both sides.

The CPU time moves by up to 8 % between runs of the same code on this shared machine: `not-found` and
`conditional` take the same path before and after (the final handler's 404, and a 304 that needs the tag
first), and differ by −8 % and −3 % in CPU with +0.6 % and +0.8 % in instructions. The instruction count, steady
to about ±3 % between rounds, is the measure of what changed. In CPU time text (−10.8 %) and json (−8.8 %) gained
beyond that in this run, less in the first full run (−3.3 % and +0.2 %); headers, buffer and post-json are
within the noise in both.

Node 24 and 22, the same method, the scenarios of the head path, on the final behaviour before the last edit
(CPU µs per request, instructions per request):

| scenario | Node 24 floor | Node 24 before → after | instructions | Node 22 floor | Node 22 before → after | instructions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text | 8.64 | 24.65 → 23.94 | 36,115 → 32,211 (−10.8 %) | 9.12 | 27.52 → 26.90 | 36,636 → 31,883 (−13.0 %) |
| json | 11.05 | 30.56 → 29.51 | 40,568 → 38,079 (−6.1 %) | 10.95 | 31.01 → 28.95 | 41,709 → 37,604 (−9.8 %) |
| headers | 11.22 | 31.87 → 30.33 | 54,013 → 49,321 (−8.7 %) | 11.82 | 32.72 → 32.50 | 53,848 → 50,626 (−6.0 %) |
| not-found | 11.90 | 26.87 → 27.93 | 39,339 → 38,893 (−1.1 %) | 11.58 | 28.83 → 27.81 | 40,582 → 40,056 (−1.3 %) |

## Method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz, no SHA extensions), a shared machine. Every timing run had two
  physical cores to itself: the server pinned to one, the load generator to the other and its hyperthread
  sibling.
- End to end: `benchmark/express/run.js`, 100 keep-alive connections, one request in flight on each; seven
  rounds of 1 s warm-up and 3 s measured per subject, the three subjects interleaved and their order turning
  every round. CPU time of the server from `/proc/<pid>/stat`, instructions from `perf_event_open` on its threads
  (user space only), TCP segments both ways. "before" ran as a third subject in the same run: `app.js` on the
  package built from the untouched commit, which the copy of the runner used here resolves `express` to.
- Per call: a uWS handler times one way of answering with `process.hrtime.bigint()` around it, the ways
  turning from one request to the next, under 50 connections for 8 s, the first 50,000 requests dropped and an
  empty pair of timer calls subtracted; about 20,000 calls per way for the response ways (one of them sends
  100 kB) and 150,000 for the request ways. Two runs each, both shown.
- System calls: counters opened without privileges on the kernel's tracepoints of the 62 system calls a server
  makes (mmap, munmap, madvise, mprotect, brk, futex, read, write, recvfrom, sendto, epoll_pwait, epoll_ctl, close
  and the rest; counted on entry, in user space, which `perf_event_paranoid` 2 allows), on every thread of the
  server, over the measured window of the same load. The time of each call: the server run with a small
  preloaded library that wraps the socket and epoll calls of libc and adds up the cycles of each, with its
  bytes and flags. Counts were taken in the benchmark's slots for text, and on shared cores for json-100k
  (counts only).

## What changed

### 1. The ETag made where the body is sent: `res.respondWithETag()`

`res.respondWithETag(status, headerLines, body, weak, closeConnection)` is `res.respond()` with the entity tag
of the body, as `uWS.etag(body, weak)` makes it, written as the last header line (`ETag: <tag>`), and returns
the tag. The body is converted once (a string to UTF-8 on the addon's pool, as `end()` writes it; bytes as they
are), hashed and sent from the same memory; before, `uWS.etag()` converted it in one call and `res.respond()`
again in the next. The tag is written by the same function `uWS.etag()` now calls (`addon.cpp`), into a
buffer on the stack. The method checks its receiver as every method does since `31eae702`, and a body that is
not text or bytes throws as `uWS.etag()` does; undefined is no body to tag and throws too.

Per call, Node 26:

| answer | `uWS.etag()` + `res.respond()` ns | `res.respondWithETag()` ns |
| --- | ---: | ---: |
| 13 bytes of text | 2,186 / 2,213 | 1,422 / 1,400 |
| an 8 kB Buffer | 13,027 / 13,126 | 12,474 / 12,558 |
| a 100 kB string (`Buffer.from()` first, as Express does) | 155,785 / 144,895 | 136,607 / 135,688 |

### 2. `res.send()` leaves the built-in ETag to it

When the application keeps the built-in ETag (`etag` setting true, `'weak'` or `'strong'`), set no ETag of its
own, and the response can go out whole in one call, `res.send()` no longer makes the tag: `res.end()` runs as
before, and where it would call `res.respond()` it calls `res.respondWithETag()`, then keeps the tag it returns
in the response's headers, as `res.set('ETag', tag)` would have (`res.getHeader('ETag')`, `res.getHeaders()`
and `res._header` say the same as before). Saved per response: the call to `uWS.etag()`, the JavaScript around
it, `res.set('ETag')` with its checks, and `req.fresh`, which for a request without `If-None-Match` and
`If-Modified-Since` is false whatever the tag is.

The single call is taken only where nothing could tell: a response of this server (`res._uws` set, which a
response of `node:http` handed an app by `http.createServer(app)` has not) whose addon has the method (the
adapter for Bun has not, see below); `res.end` and `res.writeHead` as the layer defines them (`compression`
or `on-headers` wrap them and see the headers); a status from 200 to 999 other than 204, 205 and 304; no
`Transfer-Encoding` of the application; not HEAD; and, for a GET with a 2xx status, a request without
`If-None-Match` and `If-Modified-Since`, since `req.fresh` needs the tag before the status is chosen. For
other methods and statuses `req.fresh` is false without reading the request's fields, and the check does not
read them either: it reads `req.headers` exactly when `req.fresh` would have. Everything else takes the path of
before.

Strings of 16,384 characters or more still become a Buffer first, made by Node, which then crosses to the
addon without a copy. Sending such a string as it is, converted once in the addon, was tried: it made
json-100k 11 % dearer (496 → 552 µs, +100,000 instructions per request), as the addon's string conversion
falls back to V8's own UTF-8 writer for strings beyond its pool, slower than Node's.

## Lead A: the kernel time

System calls per response of the server's main thread, text, the benchmark's load (two windows of 3 s each):

| call | floor | before | after |
| --- | ---: | ---: | ---: |
| recvfrom | 1.0001 / 1.0000 | 1.0008 / 1.0007 | 1.0007 / 1.0007 |
| sendto | 1.0001 / 1.0000 | 1.0008 / 1.0007 | 1.0007 / 1.0007 |
| epoll_pwait | 0.0100 / 0.0102 | 0.0101 / 0.0101 | 0.0101 / 0.0100 |
| epoll_ctl | 0.0006 / 0.0006 | 0.0018 / 0.0017 | 0.0016 / 0.0017 |
| close | 0.0003 / 0.0003 | 0.0009 / 0.0008 | 0.0008 / 0.0008 |
| futex | 0.0001 / 0.0001 | 0.0005 / 0.0005 | 0.0006 / 0.0005 |
| mmap, munmap, madvise, mprotect, brk | 0 | 0 | 0 |

`epoll_ctl` and `close` are the generator's 100 connections, about 200 and 100 per window whatever the rate:
per response they are three times the floor's because the layer answers a third as many. The other threads
(V8's helpers) make 0.0002 (floor) and 0.0007–0.0008 (layer) `futex` calls per response.

The time of each call, ns (two runs):

| call | floor | before | after |
| --- | ---: | ---: | ---: |
| recvfrom | 1,580 / 1,585 | 1,855 / 1,787 | 1,692 / 1,844 |
| sendto | 4,833 / 5,280 | 9,422 / 8,823 | 7,982 / 8,897 |
| epoll_pwait (about 100 events each) | 11,748 / 14,886 | 14,540 / 16,094 | 15,634 / 16,747 |

Timed from user space, these calls take 6.6–7.0 µs per response for the floor and 9.8–11.4 µs for the layer (the
kernel time the process is charged: 5.5–6.1 and 9.7–11.2 µs). The layer makes no call the floor does not; its
`sendto` (which on loopback also delivers the segment to the client's socket) takes 1.65–1.95 × as long, its
`recvfrom` 1.07–1.17 ×.

To see what that follows from, the floor's text answer was run with K kB of memory written before each
response (one write per cache line), the calls timed the same way:

| written per request | 0 | 64 kB | 256 kB | 1 MB | 4 MB |
| --- | ---: | ---: | ---: | ---: | ---: |
| sendto ns | 4,882 | 5,912 | 8,352 | 8,797 | 10,225 |
| recvfrom ns | 1,570 | 1,661 | 1,928 | 1,946 | 1,847 |

The same two calls become as slow as the layer's once the user space between them goes through a few hundred
kB: the kernel finds its socket, TCP and buffer state evicted from the core's caches (256 kB of L2 here). The
layer allocates 3.25 kB per text response and runs 31,000 instructions over V8's heap and code; the floor 7,000.
Nothing in the calls themselves can be removed: one `recvfrom` and one `sendto` per request is the least, and
both are the floor's. What lowers the kernel time is a smaller footprint of the layer per request, which is the
JavaScript work of the next step.

## Lead C: large responses

json-100k, on shared cores (counts, not timings):

| | floor | layer |
| --- | ---: | ---: |
| `sendto` per response | 2.00 | 2.01 |
| of them with `MSG_MORE` | 1.00 | 1.00 |
| sizes | head < 256 B, body 64–128 kB | the same |
| TCP segments per response, 100 connections | 4.01 | 4.99 |
| TCP segments per response, 20 connections | 4.00 | 4.01 |

Head and body already go out as one write: uWS flushes the corked head with `MSG_MORE` and the kernel holds it
until the body follows, then sends them in the same segments. The fifth segment is a pure ACK of the request
from the server: under 100 connections the layer serves about 100 requests per wake-up at about 0.54 ms each,
so the last of them waits some 50 ms, past the 40 ms of the delayed ACK, which then goes alone. With 20
connections the wait is about 11 ms and the layer sends the floor's 4 segments. The buffer scenario's 8 kB
body fits the cork buffer and goes out with its head as one segment (2.00 segments per response, the request's
included); a file sent whole goes through the same `res.end(bytes)` (not measured separately). Nothing to
change in the write path; a faster layer sends one segment fewer.

## Lead D: the calls into the addon

Per call, ns, Node 26, the request of the text scenario (six header lines), two runs:

| call | ns |
| --- | ---: |
| `req.getCaseSensitiveMethod()` | 126 / 132 |
| `req.getFullUrl()` | 154 / 135 |
| `req.getHeaders()` | 739 / 737 |
| `req.isAncient()` | 45 / 47 |
| two `req.getHeader()` | 169 / 157 |
| `res.onAborted()` (a response that outlives its handler) | 326 / 338 |

Calls per text response: `getCaseSensitiveMethod`, `getFullUrl`, `getHeaders`, `isAncient`, `etag` and
`respond` before; the same with `respondWithETag` for the last two after. `getHeaders` is the dear one, and it
is made for the ETag's sake: `req.fresh` reads `req.headers`. Two `getHeader()` calls for the two conditional
fields would cost 0.17 µs instead of 0.74; see "What is left" for why they are not used yet.

SHA-1: the addon's BoringSSL hashes 1 MB at 1.26–1.38 ns per byte, Node's OpenSSL at 1.27–1.29: the same
AVX2 code (CRYPTOGAMS), the fastest this CPU has without SHA extensions, about 14 instructions per byte.

## Behaviour kept identical, and how it was shown

- **Old layer against new, every byte.** The layer before and after loaded in one process, two servers, the
  same requests over raw sockets, every byte the client receives compared (Date's value masked), and the
  response's state after `finish` (`getHeaders()`, raw names, `_header`, `headersSent`, `writableEnded`,
  `writableFinished`, status). 22,720 requests: bodies empty, 1 byte, 999–1,001, 8 kB, around 16,384, 43,690,
  65,536, 131,072, 100 kB and 1 MB; ASCII, Latin-1, two-byte, lone surrogates and pairs; strings, Buffers,
  typed arrays and objects through `res.json()`; GET, HEAD and POST; no conditional field, a matching and an
  other `If-None-Match`, `If-Modified-Since`; the `etag` setting default, `'strong'`, false and a function; an
  ETag set by the application; statuses 200, 201, 204, 205, 304, 404, 500; the application's Content-Length,
  Transfer-Encoding or `Connection: close`; HTTP/1.1, HTTP/1.1 with `Connection: close`, HTTP/1.0 with and
  without `Connection: keep-alive`; every request with a second one pipelined behind it, which must be
  answered. 0 differences of bytes and 0 of state, with the gcc build, the clang build, and the
  AddressSanitizer and UndefinedBehaviorSanitizer build (no report). Under Bun, with the adapter change below
  applied, 16,720 of them: 0 differences.
- **The new call against the two it replaces.** `tests/respond.js` sends 1,008 requests to `respondWithETag()`
  and to `respond()` with the line of `uWS.etag()` added, over the cases the new rules of the core tell apart
  (GET and HEAD; HTTP/1.1, HTTP/1.0 with and without keep-alive; 200, 201, 204, 304; a Content-Length,
  chunked or `Connection: close` among the lines; closing or not; six bodies), each with a request pipelined
  behind: the same bytes, and the tag returned is `uWS.etag()`'s. `tests/api.js` checks the receiver (the
  method taken off `res` throws a TypeError), a missing body (throws), and `respondWithETag()` after `write()`
  (nothing of its head after the body).
- **Tags.** The `etag` check of `tests/express/lib` now also sends 2,013 bodies through `respondWithETag()`
  (the suite's, edge cases, 1 MB, and random strings and Buffers) and compares the tag on the wire and the one
  returned with the `etag` package: 48,396 cases, 0 differences (40,343 before).
- **Suites**, on `31eae702`, the untouched package and this one, test for test the same: the repository's tests
  on Node 26, 24 and 22 and on Bun (the protocol checks 105, 0 failed; TLS 415, 0 failed; the API checks 203 → 208
  on Node and 122 → 123 on Bun, the new cases; the C++ tests); the type tests (all configurations hold); the
  Express suite (1,259 passed and 2 failed on Node 26, 24 and 22, 1,245 and 16 on Bun, the same failures before
  and after); the compatibility harness (170 of 202 scenarios as Express on Node 26, 120 of 202 on Bun, the same
  scenarios before and after); and the checks of the helpers, the same but for the etag check's new cases (48,396
  on Node; 40,344 on Bun, where the method is missing). Once, while that run shared its cores with the run of the
  untouched package and three differentials, the `send` helper found one descriptor left open after 60 aborted
  downloads; it passed in the eight runs on this package after that and in one on the untouched one, and this
  work does not touch the path of files.

## Tried and dropped

- **A long string converted once, in the addon** (json-100k): 11 % dearer end to end, see 2. In the per-call
  harness the same 100 kB string was faster as a string (136 µs against 145–156 µs), and the end-to-end run
  decided.
- **The two conditional fields read by name** (`getHeader('if-none-match')`, `getHeader('if-modified-since')`)
  instead of `req.headers`, 0.57 µs less per response: the layer then reads no request field in the handler for
  a plain `res.send()`, and the request's fields read later, in a `finish` listener (morgan's user agent and
  referrer, the Connection that `res._header` renders), come out empty, see below. Not done until that is fixed.

## What is left, and why

Estimates are marked as such; the rest was measured.

- **Request fields read after the handler** (a defect found here, not changed: `src/express/http.js` is being
  rewritten). When a response is sent within the uWS handler, `release()` drops the uWS request without keeping
  its header lines; `req.headers` read for the first time after that is `{}`. Before this work `req.fresh`
  read them in most GET handlers, by chance; where nothing read them in the handler (a POST without a body
  parser, a 404, a 500), a `finish` listener found them empty, and `res._header` renders `Connection` from
  them. Keeping the raw lines in `release()` would cost about what `getHeaders()` costs (estimate); after that
  the ETag check can use the 0.17 µs `getHeader()` pair.
- **The JavaScript of a text response**, from a CPU profile under load (µs per request of self time, inflated
  by the profiler about 1.6 ×): building the head string (`headerLines` 0.85, `respondTagged` 0.73), reading
  `req.headers` (`readRawHeaders` 0.47, `headersOf` 0.42, the call 0.39), `res.get()` four times in `send()`
  (0.54), header checks and the store (`validateHeaderValue` 0.37, `setHeader` 0.28, `headerKey` 0.13) for
  values that are the same on every response (X-Powered-By, Content-Type, Content-Length), `send` itself 0.53,
  then the router and the request and response objects (`_serve`, `handle`, `app`, `Walk`, about 1.2). 3,253
  bytes allocated per response. These are the next step's; by lead A they also cost kernel time.
- **json-100k**: the SHA-1 of 100 kB is about 130 µs of what the layer adds (Express requires the tag); a string
  of that size is converted by Node, which is faster than the addon's fallback beyond its 128 kB pool. A UTF-8
  writer for long strings in `src/Utilities.h` would let the string go as it is (estimate: 10–20 µs per 100 kB).
- **Bun**: the adapter (`src/bun.js`) has no `respondWithETag()`, so on Bun `res.send()` takes the path of
  before. The change for it makes the tag with `Bun.SHA1` and calls `respond()` with the line added; with it
  applied the Bun runs above pass.

## Reproduce

```bash
node benchmark/express/run.js --subjects uws,uws-express --scenarios text,json,headers,buffer,json-100k,post-json,conditional,not-found
node benchmark/express/run.js --profile uws-express text,json
node tests/respond.js && node tests/api.js && node tests/express/lib/etag.js
```

For "before", build the package from the commit before this work elsewhere and run the same with `--target
<that checkout>/dist/index.js` (here both ran in one run, as one more subject).
