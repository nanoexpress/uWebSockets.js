# Bun adapter: request bodies and streamed responses (`src/bun.js`)

Kept: (1) `onData` reads a body with a content-length without making `request.body` first, +5.6 %
req/s on a JSON POST; (2) `bytes()` copies binary chunks of streamed responses with the typed-array
copy constructor, +4.7 % to +10 % req/s on responses written in pieces. Passes 3–5 dropped (below).

One A/B round, as run inside one `benchslot` call (`ab.sh`): both servers on `$BENCH_SERVER_CPU`, then
`timeout -s KILL 9 stdbuf -oL taskset -c $BENCH_CLIENT_CPU http_load_test 16 127.0.0.1 <port> [1 1]`
against A and B in turn (B first on even rounds), reading `/proc/<pid>/stat` utime+stime before and after.

Machine: Intel Xeon E5-2696 v3 @ 2.30GHz (36 logical CPUs, shared), Linux 6.12, Bun 1.4.5.
Every timing run went through `.tools/perf/benchslot`: the server pinned to `$BENCH_SERVER_CPU`, the
load generator (`http_load_test` from uSockets, 16 connections) to `$BENCH_CLIENT_CPU`. "A" is the
untouched base (`.tools/base/dist/bun.js`), "B" the worktree `src/bun.js`. Both servers run at the same
time on the same CPU; the load alternates A,B / B,A every round. `http_load_test` prints req/s every 4 s,
a round is 9 s (two readings). CPU/request is the server's utime+stime over the round divided by the
requests it answered.

End-to-end server (`server.js`, run as `bun server.js <bun.js> <port> post`), the same handler as the
`http/json-post` scenario of `benchmark/scenarios.js`:

```js
const app = require(process.argv[2]).App();
app.post('/', (res) => {
  let body;
  res.onAborted(() => { res.aborted = true; });
  res.onData((chunk, isLast) => {
    body = body ? Buffer.concat([body, Buffer.from(chunk)]) : Buffer.from(isLast ? chunk : chunk.slice(0));
    if (isLast) res.end(String(JSON.parse(body).key));
  });
});
app.listen(+process.argv[3], () => {});
```

Load: `http_load_test 16 127.0.0.1 <port> 1 1` (a 10 byte JSON POST with a content-length).

## 1. `onData`: read a body with a content-length without creating `request.body` first

**What changed.** `HttpResponse.onData`. The base asked `request.body === null` first and only then
looked at the content-length to choose between `request.arrayBuffer()` (up to 1 MB) and streaming. Now
a request whose content-length is up to `WHOLE_BODY_LIMIT` goes straight to `request.arrayBuffer()`,
and `request.body` is only looked at for the other requests (no or a large content-length), in the
same order as before.

**How it works.** On Bun, reading the `body` getter of a server `Request` materializes a
`ReadableStream` for the body (stream object, controller, native source binding). `arrayBuffer()` on
a request whose stream was never made takes Bun's buffered fast path and hands over the bytes it
already has; once the stream exists it has to go through it. A request that has no body (Bun gives
`body === null` for a `GET` with a content-length, or any `Content-Length: 0`) reads as a 0-byte
`ArrayBuffer`; that is mapped to the same shared `EMPTY` the base handed over, so the handler still
gets `(EMPTY, true)`, once, asynchronously.

**Why it is faster.** One `ReadableStream` (plus its controller and promise plumbing) less per
request, and `arrayBuffer()` stays on the buffered path. The profile of the base (`bun --cpu-prof`)
had 13.6 % self time in `onData` itself, almost all of it the `body` getter.

**Micro (raw `Bun.serve`, same request mix, 3 rounds × 2 readings, req/s).** `probe.js` routes a POST
to one of these handlers; `cur` is the base logic, `hdr` the new one:

| handler | what it does | req/s (6 readings) |
| --- | --- | --- |
| `cur` | `headers.get` + `body === null` + `arrayBuffer()` | 35 836 – 36 463 |
| `hdr` (new) | `headers.get` + `arrayBuffer()` | 41 501 – 42 268 (+16 %) |
| `ab` | `arrayBuffer()` only | 42 765 – 43 444 |
| `body` | `body === null` + `arrayBuffer()` | 36 928 – 37 382 |
| `bytes` | `bytes()` only | 41 787 – 42 777 |
| `reader` | `body.getReader()` loop | 23 902 – 23 993 |

**End-to-end** (`benchslot ./ab.sh post 7 9 1 1`, 7 rounds, ABBA order, 14 readings each):

| | median req/s | min – max | CPU/request (median) |
| --- | --- | --- | --- |
| A base | 30 419 | 29 976 – 30 981 | 36 852 ns |
| B new | 32 117 | 31 243 – 34 338 | 34 876 ns |
| delta | **+5.6 %** | B min > A max | **−5.4 %** |

**Correctness.** `runtests all` lines equal the baseline (node PASS, bun PASS, cpp FAIL exit 2 as on the
base). Differential check `diffsrv.js` / `diffcli.js`: the base and the new `bun.js` run side by side,
a client sends the same randomized raw requests to both — methods GET/POST/PUT/PATCH/DELETE/OPTIONS,
bodies with a content-length (0 B … 2.5 MB, including 1 048 575 / 1 048 576 / 1 048 577), chunked
bodies with random chunk sizes, no body, `Content-Length: 0`, read with `onData` or `collectBody`
(max 0 / 5 / 1000 / 1 MB / 4 MB) — and each server answers with: all chunks `ArrayBuffer`, total
length, SHA-1 of the concatenated bytes, single vs multi call, `isLast` exactly once and last, not
called synchronously. 5 400 requests on the final code and the pass-1 code (seeds 7, 12345, 4242), 0
differences. (An earlier run that also compared the exact number of chunks of a streamed body, a path
this change does not touch, differed once in 2 000: how many 64 KB reads a socket gives is timing.)
Calling `onData` twice on the same request (GET with a content-length, `Content-Length: 0`, no body,
a 3-byte body) gives the same calls as the base: twice `(0 bytes, true)` for no body, once for a body.

## 2. `bytes()`: copy a binary chunk with `new Uint8Array(view)` instead of `ArrayBuffer.prototype.slice`

**What changed.** The helper `bytes()` (used by `_enqueue`, so by every `write()`, `tryEnd()` and
`end()` on a streamed response). A `Uint8Array` (and so a `Buffer`) is now copied with
`new Uint8Array(value)`, an `ArrayBuffer` with `new Uint8Array(new Uint8Array(value))`. Strings
(`encoder.encode`) and every other view (`DataView`, `Int16Array`, …, the old
`value.buffer.slice(...)`) are unchanged.

**How it works.** Both forms still make a private copy (the caller may reuse its buffer once the call
returns) into a fresh `ArrayBuffer` of exactly the chunk's length. `new Uint8Array(typedArray)` is
JSC's typed-array copy constructor: one allocation and a `memcpy`. The base built a sliced
`ArrayBuffer` and then wrapped it in a second object.

**Why it is faster.** On Bun (JSC) `ArrayBuffer.prototype.slice` costs about 300 ns of fixed
overhead (species lookup, generic slow path), far more than the copy itself. The typed-array copy
constructor is a fast path inside JSC.

**Micro** (`micro_bytes.js`: 200 000 calls per sample, 7 samples, the first 2 dropped, median of 5 and
min–max, result lengths summed into a sink, `taskset` on the benchslot server CPU):

| input | base (`slice`) | new | delta |
| --- | --- | --- | --- |
| `Uint8Array` 1 KB | 468.6 ns (464.1–471.6) | 231.9 ns (225.4–237.6) | −51 % |
| `Buffer` 1 KB | 468.6 ns (468.1–474.2) | 236.9 ns (234.2–243.4) | −49 % |
| `ArrayBuffer` 1 KB | 448.4 ns (444.0–455.0) | 293.5 ns (286.2–295.7) | −35 % |
| `Uint8Array` 16 B | 343.0 ns (339.9–351.6) | 55.0 ns (48.1–62.2) | −84 % |
| `Buffer` 16 B | 331.4 ns (323.3–345.0) | 53.2 ns (46.6–64.3) | −84 % |
| `ArrayBuffer` 16 B | 308.4 ns (300.1–311.2) | 106.6 ns (97.8–127.6) | −65 % |

```js
'u8 buffer.slice': () => new Uint8Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)),
'u8 new Uint8Array(u8)': () => new Uint8Array(u8),
'ab slice': () => new Uint8Array(ab.slice(0)),
'ab new U8 copy': () => new Uint8Array(new Uint8Array(ab)),
```

**End-to-end** (`server.js` scenarios, `http_load_test 16` GET; A = the code after optimization 1, B =
this change on top; same ABBA procedure as above):

```js
// write: KIND=buf|ab CHUNK=1024 PIECES=4 → three write(chunk) and end(chunk)
app.any('/', (res) => { for (let i = 0; i < PIECES - 1; i++) res.write(CHUNK); res.end(CHUNK); });
// tryend: KIND=buf CHUNK=16384 PIECES=8 → eight tryEnd(chunk, total)
app.any('/', (res) => { for (let i = 0; i < PIECES; i++) res.tryEnd(CHUNK, total); });
```

| scenario | rounds | A median (min–max) req/s | B median (min–max) req/s | delta req/s | CPU/req A → B |
| --- | --- | --- | --- | --- | --- |
| write, 4 × 1 KB `Buffer` | 7 | 33 266 (32 871–33 504) | 36 628 (36 079–36 917) | **+10.1 %** | 33 834 → 30 601 ns (−9.6 %) |
| write, 4 × 1 KB `ArrayBuffer` | 7 | 31 580 (30 141–32 175) | 33 074 (31 200–33 481) | **+4.7 %** | 35 523 → 33 918 ns (−4.5 %) |
| tryEnd, 8 × 16 KB `Buffer` | 7 (4 A / 5 B rounds had readings) | 25 214 (24 193–25 377) | 26 746 (26 265–27 133) | **+6.1 %** | 44 600 → 42 000 ns |
| write, 4 × 1 KB string (control, path unchanged) | 5 | 34 431 (32 083–34 793) | 34 466 (33 974–34 956) | within noise | 32 492 → 32 597 ns |

On the tryEnd scenario `http_load_test` printed no reading in some rounds, for A and B alike (it is not
an HTTP parser and loses track on 128 KB chunked bodies); those rounds are left out. A second 7-round
run of the same scenario gave A 23 349–23 979, B 24 324–25 465 (+6.5 %).

**Correctness.** `runtests all` equal to the baseline. Edge cases checked old vs new helper directly
(`edge.js`): detached `ArrayBuffer` and detached view both throw `TypeError` as before;
`SharedArrayBuffer` throws as before; resizable buffers, length-tracking views, sub-views, pooled
`Buffer`s, `Int16Array`, `SharedArrayBuffer` views give the same bytes. Wire differential
(`diffw.js` / `diffwc.js`): base and new server side by side, 3 000 seeded random responses, each
0–5 `write()`s plus `end()` or a `tryEnd()` sequence, with chunks drawn from strings (multi-byte
UTF-8), `Uint8Array`, `Buffer`, `ArrayBuffer`, sub-views, `Int16Array`, `DataView`, pooled `Buffer`s,
0 B to 300 KB (so backpressure: `write()` returning false occurs), random status and late headers.
Compared: status line and headers (minus `Date`), framing (content-length vs chunked), SHA-1 and length
of the de-chunked body, and the logged return values of every `write()` / `tryEnd()` and every
`getWriteOffset()`. 6 000 / 6 000 identical (seeds 1… and 100000…), framing identical in all.

## Tried and rejected

Numbers are req/s of the benchslot runs (A, B interleaved on the same CPU), unless said otherwise.

**Pass 3 — dropped (no measured win by minute 30; all edits reverted).** Kinds tried: allocation /
closure count per streamed response, promise count per streamed upload, branch elimination.
- *Underlying source as a class instance plus one shared queuing strategy* (`_stream()` without the
  three arrow functions and the strategy object per response): write 4 × 1 KB string, 7 rounds:
  A 33 009–34 079, B 33 913–34 460, medians 33 700 vs 34 100 (+1 %), ranges overlap → noise.
  In a raw `Bun.serve` probe the class source alone measured −4 % to +1 % depending on the run.
- *`reader.readMany()` loop instead of `for await` for bodies that are streamed* (it returns the
  queued chunks at once and synchronously when data is there, so fewer promises): 3 MB bodies with a
  content-length, 2 connections, 7 rounds: A 2 767–2 962 req/s, B 2 866–2 972 (+1 %); 10 B chunked
  bodies, 16 connections: A 68 285–69 792, B 69 334–71 328 (+1.2 %). Ranges overlap: the cost of
  a streamed upload is in Bun's socket reads and copies, not in the JS iteration. A
  `getReader().read()` loop measured the same as `for await`.
- *Knowing that a request has no body from its headers* (no content-length and no
  transfer-encoding ⇒ no body, RFC 9112 §6.3) instead of `request.body === null`, for `GET` +
  `onData`: a raw probe showed +4 %, the real adapter 7 rounds: A 54 861–58 257, B 52 282–58 849:
  no difference, the extra `headers.has()` eats what the getter cost.
- *`type: 'bytes'` stream for responses* (byte length counted natively, no JS `size` callback): same
  bytes and framing on the wire, but −7 % in the raw probe (32 000–33 300 vs 34 500–35 700).
- *`ByteLengthQueuingStrategy`* instead of the `size` function: −4 % in the raw probe.

**Pass 4 — dropped (copy primitive for large streamed chunks; edits reverted).** Profile of a 4 MB
download written as 64 KB `Buffer` pieces with the `write()` / `onWritable()` pattern: 63 % in Bun's
native sink, 33 % in `bytes()`, i.e. the copy that `write()` must make (the caller may reuse its
buffer). Micro, 1 KB / 16 KB / 64 KB / 256 KB `Uint8Array`, `new Uint8Array(u8)` vs
`Uint8Array.prototype.slice.call(u8)` vs `Buffer.allocUnsafeSlow(n).set(u8)`: 249 / 1 676 / 5 374 /
24 222 ns vs 265 / 1 626 / 5 162 / 23 006 ns vs 268 / 1 627 / 5 218 / 23 085 ns — all memory bound,
within 5 %. End-to-end (4 connections downloading, 5 rounds): `slice` 398–434 req/s of 4 MB vs 437–463 for the
kept code (worse, CPU/request +7 %), `allocUnsafeSlow` 447–466 vs 453–461 req/s (equal). The kept
`new Uint8Array(view)` stays.

**Pass 5 — dropped (precomputation: hoisting per-call closures; reverted).** One shared queuing
strategy object for every response stream and one shared no-op rejection handler for
`arrayBuffer()`: write 4 × 1 KB string, 7 rounds: A 35 168–36 513, B 35 965–36 528 (+0.5 %); json
POST, 5 rounds: A 36 405–37 217, B 36 265–37 866 (+1 %). Inside the spread.

**Not possible without changing the wire.** A response written entirely in one tick (`write` … `end`)
costs half as much without a `ReadableStream` (raw probe: 73 000 vs 35 000 req/s), but every
non-stream body changes what Bun sends: a `Uint8Array` or `Blob` body gets
`content-type: application/octet-stream` (Bun adds it when the response is sent, deleting it from
`response.headers` does not help), a `direct` stream changes content-length / chunked framing, and Bun
uses content-length for a prefilled stream only below 256 KB. A lazily created stream would also
turn the synchronous `_answer` path into the promise path. Not done.

**Pass 1 / 2 side measurements.** `request.bytes()` instead of `arrayBuffer()` for small bodies:
42 000–42 800 vs 42 800–43 400 (no gain). `getReader()` loop for a small body with a content-length:
24 000 vs 43 000 (much slower). Bun's streamed request chunks already own their whole `ArrayBuffer`
(64 KB, offset 0), so the `arrayBuffer()` helper hands them over without a copy; nothing to win there.

## As combined

Both changes are in the combined `src/bun.js` as described (`combined-bun.md`).

End to end, combined file against the untouched base: 8 interleaved rounds, a fresh server per run, 32 keep-alive
connections, 1.5 s warm-up then 3 s. CPU = server utime+stime per request; median (min–max).

| scenario | req/s base | req/s combined | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| the JSON POST of 1 (10 bytes, content-length, `onData`) | 34 036 (32 784–34 382) | 37 367 (36 067–38 422) | 29 431 (28 997–30 198) | 26 762 (25 940–27 634) | −8.5 % (−13.1 % … −7.2 %), lower in 8 of 8 |
| three `write(1 KiB Buffer)` + `end(1 KiB Buffer)` | 30 944 (29 969–31 244) | 33 946 (33 222–34 927) | 32 287 (31 890–33 257) | 29 262 (28 727–30 100) | −9.5 % (−12.1 % … −6.9 %), lower in 7 of 7 |

The JSON POST is −8.5 % CPU per round, lower in 8 of 8. The written response is −9.5 %, lower in 7 of 7 (one
run of round 7 did not start). The second row is the scenario of optimization 2 measured against the untouched
base, so it also holds the response-writer change.

The earlier run solved 1 with an extra set of body methods (`BODY_METHODS`). Both versions were measured in the
combined file, with base, this change and that one in turn in one `benchslot` call (8 rounds; CPU ns/request):

| scenario | base | this change (kept) | earlier run |
| --- | --- | --- | --- |
| JSON POST | 29 324 (28 986–30 450) | 26 412 (25 940–31 181) | 26 911 (26 640–28 802) |
| realistic application (`combined-bun.md`) | 29 082 (27 667–30 085) | 25 791 (25 110–26 208) | 25 897 (25 197–29 372) |

They are the same within noise. This one has one condition less.
