# Express layer: files (`express-files`)

Area: how the Express layer answers a file. `express.static()`, `res.sendFile()` and `res.download()` all go
through `src/express/lib/send.js` (the layer's copy of `send` 1.x; `serve-static.js` calls it unchanged). New:
`src/FileReader.h` (`uWS.readFile`), registered in `src/addon.cpp`, and the same function on Bun in `src/bun.js`.
Also `src/express/response.js` (the callback of `res.sendFile()`), `docs/index.d.ts`, `tests/readfile.js`,
`tests/types/uws/read-file.ts`, the checks `tests/express/lib/send.js` and `serve-static.js`, and four scenarios
of `benchmark/express` (static-304, static-64k, static-1m, sendfile).

Engines: Node 26.15 (V8 14.6), 24.23 (V8 13.6) and 22.23 (V8 12.4); Bun 1.4.5 for behaviour. Release builds
(`-O3 -flto -march=x86-64-v3`) with gcc 14.2; the addon also built and tested with clang 18.1.

## In short

For a response of the layer, a file of up to 64 kB is now stated, opened, read and closed in one trip to
libuv's thread pool, and sent with its head in one call. Before, it took five trips (stat, open, read, a read
that finds the end, close), a read stream and a pipe. A larger file, a HEAD request and a conditional request
get their stat from the same one trip and are then answered as before: streamed, or without a body. A response
of Node's own, when the application is handed to `http.createServer()`, is answered exactly as before.

Since then the kernel sends the larger files, where nobody looks at the stream:
[express-sendfile.md](express-sendfile.md). What this file says of them, and its numbers for more than 64 kB, are of
the stream, which still sends them on Windows and under Bun.

And what the kernel has in memory takes no trip any more, on Linux:
[express-files-in-memory.md](express-files-in-memory.md).

On Node 26 a 1 kB file through `express.static()` takes 88.45 µs of CPU per request instead of 180.45, and
through `res.sendFile()` 101.45 instead of 200.19; a 64 kB file 144.74 instead of 229.69; a 304 64.90 instead of
80.43. Node 24 and 22 gain about as much. Files over 64 kB cost what they did.

The layer's CPU per request, end to end, as `benchmark/express` measures it (see "Method"). The floor is the same
answer written by hand on the uWS API, with a synchronous stat and read. "before" is the layer as it was, and
"after" is the layer with this work. All three ran in one process per scenario, interleaved, seven rounds;
medians, with min–max. Node 26, gcc:

| scenario | floor | before | after | after − before, µs | instructions: floor / before / after |
| --- | ---: | ---: | ---: | ---: | ---: |
| static, 1 kB | 58.57 (58.06–59.35) | 180.45 (176.09–203.83) | 88.45 (85.05–90.05) | −92.00 (−51 %) | 47,907 / 153,737 / 85,605 |
| static, 304 | 38.03 (37.91–38.45) | 80.43 (77.31–83.99) | 64.90 (64.01–67.61) | −15.53 (−19 %) | 37,463 / 89,824 / 68,288 |
| static, 64 kB | 91.91 (90.65–95.09) | 229.69 (223.84–256.85) | 144.74 (141.26–150.44) | −84.95 (−37 %) | 52,185 / 193,577 / 96,584 |
| static, 1 MB | 465.66 (445.37–505.86) | 1518.54 (1441.75–1573.15) | 1520.74 (1381.22–1654.76) | within the spread | 71,302 / 882,545 / 840,544 |
| `res.sendFile()`, 1 kB | 60.77 (58.84–61.28) | 200.19 (198.91–236.50) | 101.45 (97.19–105.75) | −98.74 (−49 %) | 47,231 / 166,196 / 89,875 |
| text | 8.54 (8.27–8.80) | 25.44 (23.68–26.39) | 25.41 (23.97–27.09) | within the spread | 6,721 / 34,814 / 34,550 |
| json | 9.94 (9.78–10.09) | 29.68 (28.82–32.34) | 27.69 (26.82–28.68) | −1.99 (−7 %) | 8,610 / 38,013 / 38,104 |

A 1 kB file, by `express.static()` or by `res.sendFile()`, costs about half of what it did, a 64 kB file 37 %
less and a 304 a fifth less. The 1 MB file is streamed as before. `text` and `json` touch no file and none of the
code changed; they are the control (see below the next tables).

Node 24 and 22, gcc, same method:

| Node 24 | floor | before | after | after − before, µs | instructions: floor / before / after |
| --- | ---: | ---: | ---: | ---: | ---: |
| static, 1 kB | 57.27 (57.24–59.89) | 178.71 (172.37–185.01) | 81.86 (77.36–86.65) | −96.85 (−54 %) | 45,464 / 151,007 / 76,131 |
| static, 304 | 35.31 (35.22–36.17) | 75.33 (75.05–77.43) | 65.44 (65.16–67.15) | −9.89 (−13 %) | 35,551 / 80,151 / 69,696 |
| static, 64 kB | 94.79 (93.07–96.71) | 234.51 (226.89–249.98) | 121.72 (117.85–138.71) | −112.79 (−48 %) | 49,354 / 203,831 / 82,237 |
| static, 1 MB | 626.05 (599.24–652.41) | 1618.84 (1600.64–1666.67) | 1621.77 (1516.68–1650.00) | within the spread | 566,880 / 1,310,224 / 1,274,120 |
| `res.sendFile()`, 1 kB | 61.49 (60.91–62.67) | 203.72 (196.48–248.51) | 95.07 (94.75–99.63) | −108.65 (−53 %) | 45,055 / 163,431 / 84,784 |
| text | 8.79 (8.63–8.93) | 26.84 (24.60–27.63) | 28.15 (27.67–28.61) | +1.31 (+5 %) | 7,277 / 35,355 / 35,643 |
| json | 11.35 (11.21–11.46) | 30.25 (30.02–30.65) | 32.74 (32.57–47.49) | +2.49 (+8 %) | 11,461 / 41,773 / 41,911 |

| Node 22 | floor | before | after | after − before, µs | instructions: floor / before / after |
| --- | ---: | ---: | ---: | ---: | ---: |
| static, 1 kB | 61.64 (60.96–62.53) | 198.22 (196.57–204.62) | 91.44 (90.76–92.25) | −106.78 (−54 %) | 45,816 / 157,553 / 79,628 |
| static, 304 | 41.25 (40.62–42.37) | 85.56 (84.79–100.23) | 76.01 (75.72–92.84) | within the spread | 36,205 / 81,561 / 70,532 |
| static, 64 kB | 94.80 (93.44–110.65) | 242.03 (235.94–244.38) | 146.71 (140.15–155.52) | −95.32 (−39 %) | 49,582 / 167,235 / 118,440 |
| static, 1 MB | 818.11 (792.39–1048.02) | 1661.11 (1632.21–1764.71) | 1710.38 (1573.68–1885.61) | within the spread | 63,712 / 1,033,893 / 1,092,526 |
| `res.sendFile()`, 1 kB | 61.14 (59.85–62.33) | 205.87 (197.93–218.07) | 97.47 (95.66–113.49) | −108.40 (−53 %) | 45,307 / 168,507 / 87,772 |
| text | 10.21 (9.77–15.51) | 29.42 (29.11–38.79) | 30.53 (28.73–34.18) | within the spread | 7,349 / 34,938 / 36,396 |
| json | 11.12 (10.90–11.59) | 33.20 (32.91–34.15) | 31.55 (30.99–34.22) | within the spread | 11,426 / 41,656 / 42,424 |

The 304 on Node 22 is within the spread by one slow round on each side; its instructions are 14 % fewer (13 %
on Node 24, 24 % on Node 26). The instructions of the 1 MB file vary by up to half between the rounds of one
subject (on Node 22, 907,550–1,522,968 after and 980,361–1,357,417 before: the garbage collector), so their
medians say nothing.

The control: `text` and `json` came out 1.31 and 2.49 µs dearer on Node 24, just outside the spread, and `json`
1.99 µs cheaper on Node 26, each time with the same instructions; on Node 22 both are within the spread (the
instructions of `text` before ranged over 34,933–36,412). Run again on Node 24 with eleven rounds, both were
within the spread: `text` 26.08 (25.61–28.13) before and 30.31 (27.40–31.00) after, `json` 36.57 (33.47–44.17) and
36.87 (30.50–44.84). An A/A run, `text` on Node 24 with two copies of each build as four subjects, eleven rounds:
before 28.45 (27.87–30.03) and 25.66 (25.04–29.17), after 25.38 (25.02–35.08) and 25.14 (24.66–26.49),
instructions 36,131–36,371 for all four. Two copies of one build differ by 2.8 µs, more than the gaps of
the first run.

Where the time of a 1 kB static file went, per request, Node 26 (CPU time of the process and of its threads
from the kernel, over a window without the profiler; the split of the main thread from a CPU profile):

| per request | floor | before | after |
| --- | ---: | ---: | ---: |
| CPU of the process, µs | 56.34 | 177.19 | 76.95 |
| instructions | 47,212 | 168,415 | 77,061 |
| main thread, µs | 55.96 | 116.95 | 52.24 |
| of it in the kernel, µs | 25.54 | 45.48 | 21.62 |
| other threads (libuv's thread pool), µs | 0.00 | 59.65 | 24.71 |
| bytes allocated | 2,493 | 16,857 | 8,717 |

After, the main thread's 52.24 µs are the layer's JavaScript 12.35, V8's builtins and Node's bindings 14.97 (of
which 7.37 in the call of `uWS.readFile`, most of that the wake-up of a thread of the pool), Node's JavaScript
1.56, calls into uWS 1.65 and the kernel 21.62. Before, the same main thread spent 15.7 µs in the native side of
`fs.open`, `fs.stat`, `fs.close` and their request objects alone (7.94, 2.53, 1.74 and 3.50 µs of self time),
besides the read stream's buffer, events and ticks. The floor does its stat, open, read and close on the main
thread, so its main thread is busier than the layer's now; the layer's file work is on the pool.

## Method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz), a shared machine. Every timing run had two physical cores to
  itself: the server pinned to one, the load generator to the other and its hyperthread sibling.
- End to end: `benchmark/express/run.js`. 100 keep-alive connections, one request in flight on each; 3 s of
  load first, then seven rounds of 1 s warm-up and 3 s measured per subject, the subjects interleaved and
  their order turning every round. CPU time of the server from `/proc/<pid>/stat` (user + system, all
  threads, the thread pool included) over the window, divided by the responses. Instructions are user space,
  all threads, from `perf_event_open`. "before" ran as one more subject in the same process: the same
  `app.js` on the package built from the code before this work.
- Candidates: each was a copy of the package with only `send.js` (and, for the first, `response.js`) replaced,
  run as one more subject beside before and after, so that every comparison in a table comes from one run.
- Large files: a 1 MB and a 100 MB file through `express.static()`, 8 and 4 connections, throughput, server
  CPU per MB and peak resident memory of the server; then 32 clients that request the file and read nothing
  for 2 s, and the server's resident memory with them.
- Latency of an unrelated request: a probe sends `GET /text` on its own connection, one at a time, 1000
  times, while 100 connections load a 64 kB file; 300 times idle first. Seven rounds, the subjects in turn.
- Micro: a loop of 1,000,000 calls after a warm-up, one process pinned to one core.
- The tree moved during this work to the HTTP/1.1 items of the core (`http-protocol.md`). The tables of the final
  state, the breakdown, the size table, the large files and the latency were measured on top of them, "before"
  built from the same commit without this work. The candidates ("Tried and dropped") were compared before the
  move, each within one run.

## What changed

### 1. `uWS.readFile(path, maxSize, callback)`: a file and its stat in one trip

**What.** A new function of the addon (public, documented in `docs/index.d.ts`):

```ts
readFile(path: string, maxSize: number,
         callback: (error: ReadFileError | null, data: ArrayBuffer | undefined, stat: number[] | undefined) => void): void;
```

On the thread pool, in one job: `stat` of the path; if that is a regular file of at most `maxSize` bytes, `open`,
`fstat` of what was opened (another file may have taken its place since the stat), the bytes up to the size that
stat says (fewer when the file was cut short meanwhile), `close`. What the stat says is a directory, a FIFO or a
device is not opened. The open does not block (`O_NONBLOCK`, which changes nothing for the reads of a regular
file): a FIFO put at the path between the stat and the open is opened at once, told by the `fstat` and not read.
Without that flag such a FIFO held a thread of the pool in `open()` until a writer came; four of them stop all the
pool's work (files, DNS lookups, …) and the exit of the process. A test swaps a file and a FIFO at a path 200
times under 4000 reads. The callback gets the error of the step that failed, as Node's fs makes it (message,
`errno`, `code`, `syscall`, `path`); the bytes, or undefined (too large, not a regular file, or an error); and the
18 numbers of the stat (the 14 of `fs.Stats` in their order, then the nanoseconds of the four times within their
second), or undefined when the stat failed. A file that cannot be opened or read still gives its stat.

**How.** One `uv_queue_work`; the work function calls `uv_fs_stat`, `uv_fs_open`, `uv_fs_fstat`, `uv_fs_read` and
`uv_fs_close` synchronously (no callback), so the steps cost one hop to the pool and one back. The buffer is
`malloc`ed to the size of the stat and handed to V8 as the ArrayBuffer's backing store, no copy. The
milliseconds of the times are computed as Node computes them (`sec * 1e3 + nsec / 1e6`, each step rounded, so
the numbers are the same doubles as `fs.statSync`'s). The callback is made through `node::AsyncResource`: async
hooks see the call, and it runs in the async context of the call (AsyncLocalStorage; see 6). The descriptor is
closed in the work function whatever happens. An environment cleanup hook waits, when a worker or the process
ends, for the jobs in flight, frees what they read and calls nothing back; a thread that ends by
`process.exit()` never runs the callbacks, and the pool, which Node joins on exit, closes what it opened.

On Bun the same function (`src/bun.js`) does the same steps with Bun's fs, a trip each, with Bun's errors and the
same non-blocking open; Bun gives the times in milliseconds only (a double, to about a microsecond), and the
nanoseconds are taken from them.

**Why it is faster.** Each trip to the pool is a hand-off to another thread and back through the event loop,
with a request object and a callback on each side. `fs.stat` + `fs.createReadStream()` took five; the read
stream added a stream object, a 64 kB buffer per read, `pipe()`, and `write()` + `end()` into the response.
The pool's threads spent 59.65 µs per request on the five trips, and 24.71 on the one that makes the same five
calls; the main thread 116.95 µs before and 52.24 now (see the breakdown).

### 2. `send`: a small file read with its stat, and sent in one piece

**What.** `send.js` states a path through `uWS.readFile` with `maxSize` 64 kB (`lookup()`), keeps the bytes
it read, and where `send` streamed the file it now calls `res.end(bytes)` (a part of them for a range), which
the layer answers with one `respond()` of uWS: status, head and body in one call. Everything before that is
send's code as it was: the path checks, the events, `Range` and the conditional headers, the head.

It does so only where the result is the same as streaming:
- a response of the layer: `this.res._uws !== undefined` (see "Behaviour");
- no listener of the `stream` event (whoever listens gets the read stream, as before);
- no option that a read stream takes from send's options (`start`, `end`, `highWaterMark`, `fs`, `encoding`,
  …), own or inherited;
- the path the file was found at is the path being sent: a `file` listener may make send send another one;
- the engine's `fs.Stats` are made the way `send.js` makes them (Node 22, 24, 26 and Bun 1.4 are; checked when
  `send.js` loads).

Anywhere else it uses `fs.stat` and the read stream as before.

### 3. Only the stat for HEAD and for conditional requests

A HEAD request sends no body, and a request with `If-None-Match` or `If-Modified-Since` is mostly answered 304:
for those `lookup()` passes `maxSize` 0 and gets the stat alone, still in one trip. When such a request does
need the body (the file changed), the file is read then with a second call, and sent only when its stat is
the stat the head was made of (device, inode, size, modification and change times to the nanosecond); else it
is streamed as before.

Reading the body for these as well cost more than it saved: the 304 scenario went from 75.23 (72.80–81.11) to
87.50 (85.67–90.88) µs; with the stat alone it is 68.32 (66.31–73.14).

### 4. `fs.Stats` and the time headers without the getters

`send` and the `headers` listeners get an `fs.Stats`: an object of `fs.Stats.prototype` with the own fields in
the order the engine sets them (and, on Node 26, its four nanosecond symbols). `Last-Modified` and the ETag's
time come from `mtimeMs` as the `mtime` getter would compute them (Node rounds the milliseconds, Bun drops their
fraction; which one is checked when `send.js` loads, and a third way falls back to the getter). The getter
makes a Date and keeps it on the object, which costs; `toUTCString()` and `toString(16)` of the time cost
1.57 µs and 0.62 µs on Node 26, and their results are kept for the last 256 times seen. When a `headers`
listener has read or set `stat.mtime`, the getter's value is used, as before.

Micro, Node 26: building the stat 1209 ns as a loop over the field names, 249 ns field by field; the two
headers 4246 ns through the getter, 2864 ns from `mtimeMs`, about 0 when the time was seen before.

### 5. The stat as an array, not a Float64Array

The first version returned the stat as a `Float64Array`. A 1 MB file was then 10 % dearer than before:
1568.42 (1552.80–1612.04) against 1421.08 (1382.83–1457.12) µs, 1,384,626 against 898,635 instructions. The
extra was garbage collection: 16–17 full (mark-compact) collections per 1000 responses against 7. A per-request
ArrayBuffer kept on `send`'s object while the file streams in 64 kB buffers makes V8 collect the old generation
about twice as often; it reproduces without the addon (the old code plus one `new Float64Array(18)` kept per
request: 16 per 1000). A plain array of 18 numbers has no backing store: 8–9 per 1000, and 1 MB is back to
before (see the table).

### 6. Node 22 and 24: the async context of the callback

`AsyncResource::MakeCallback` of Node 22 and 24 runs the callback outside the async context frame of the call.
That frame is where AsyncLocalStorage keeps its stores by default from Node 24 (on Node 22 with
`--experimental-async-context-frame`), so a store was lost in the callback, and with it in `res.sendFile()`'s
callback and in what an application does on `send`'s events. There the addon keeps the frame of the call and
calls back inside a `node::CallbackScope` (async hooks, then the ticks and microtasks, an exception uncaught as
from any callback) with that frame set. Node 26's `AsyncResource` does it itself and is used as it is.

### 7. The callback of `res.sendFile()` and `res.download()`

Express's helper tells an aborted request from a finished one by send's events: the response finishing before
send's `end` is an abort when no file was found yet, or when send had started a read stream (its `stream`
event); after a `file` event without a stream (HEAD, 304) it is not. The layer's helper listened to `stream`
for that, and a listener of `stream` makes `send` stream. It now asks `send` instead: `send` sets `streaming`
where it starts the read stream, where the reference emits `stream`, and also where it would have started one
for a response that has already closed. The rule, and so the callback and its timing, is Express's.

## The event loop

The file work is on the thread pool, as before; the event loop is not held by it. An unrelated request
(`GET /text`, one at a time on its own connection) while 100 connections load a 64 kB file through
`express.static()`, Node 26, seven rounds, each subject a server of its own, interleaved; medians (min–max) over
the rounds:

| | files/s | idle: p50, µs | under load: p50, µs | p90, ms | p99, ms | max, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| before | 4013 (3756–4160) | 171 (160–187) | 173 (149–190) | 10.2 (9.6–10.9) | 20.9 (17.2–24.5) | 41.3 (29.4–45.3) |
| after | 7161 (6926–7466) | 181 (165–197) | 175 (136–511) | 11.0 (10.3–11.6) | 25.3 (23.6–27.5) | 37.5 (30.6–61.9) |
| a synchronous read | 6738 (6616–7069) | 174 (163–189) | 130 (127–146) | 22.8 (22.6–23.0) | 37.8 (35.7–40.2) | 78.2 (67.6–85.1) |

The unrelated request waits in line behind the file responses of the same turn of the loop. After this work the
server answers 78 % more files in the same time; the unrelated request's median and 90th percentile are those of
before, and its 99th percentile is 4.4 ms longer, at the edge of the spread (23.6–27.5 against 17.2–24.5 ms).
With a synchronous read, the floor's way, each read holds the loop: the 90th percentile and the worst case
double.

## The size limit: 64 kB

A file read whole is cheaper than a streamed one at every size measured (Node 26, CPU µs/req; "whole" is the
same code with a larger limit):

| file | floor | before (streamed) | after | read whole (a 1 MB limit) |
| --- | ---: | ---: | ---: | ---: |
| 64 kB | 91.91 (90.65–95.09) | 229.69 (223.84–256.85) | 144.74 (141.26–150.44), read whole | = after |
| 128 kB | 113.10 (111.93–123.64) | 356.09 (338.83–416.49) | 328.52 (313.39–360.40), streamed | 171.14 (156.65–216.23) |
| 256 kB | 173.44 (167.43–208.32) | 568.12 (533.26–632.59) | 533.88 (523.26–561.71), streamed | 304.48 (248.82–327.60) |
| 1 MB | 465.58 (450.70–531.19) | 1477.10 (1431.98–1549.22) | 1503.50 (1431.33–1656.51), streamed | 724.29 (706.71–748.62) |

(64 kB from the first table; the rest from one run of the four, seven rounds. Instructions per request at 1 MB:
926,327 before, 952,952 after, 605,487 read whole; at 128 kB 275,843, 257,125 and 101,723.)

What a larger limit costs is memory. A file read whole stays in memory until the client has taken it, and a
response of the layer holds what the socket did not take. The read stream holds one 64 kB buffer per response
and pauses while the socket is full. 64 kB is that buffer: up to it, reading whole holds no more per response
than the stream. Above it, it is CPU for memory. A 1 MB file through `express.static()`, 8 connections, three
rounds of 4 s, then 32 clients that ask for it and read nothing for 2 s (Node 26; ranges over the rounds):

| 1 MB file | MB/s | server CPU, ms per MB | peak RSS, MB | RSS with 32 slow clients, MB |
| --- | ---: | ---: | ---: | ---: |
| before (read stream) | 632–650 | 1.54–1.58 | 133–140 | 124–140 |
| after (64 kB limit: read stream) | 658–662 | 1.51–1.52 | 132–139 | 131–139 |
| a 1 MB limit (read whole) | 1153–1173 | 0.85–0.86 | 164–181 | 131–145 |

Reading 1 MB whole nearly doubles the throughput and halves the CPU, and the server's peak memory goes up by
30–45 MB at 8 connections: each response's megabyte lives until the garbage collector frees it, and it grows
with the number of responses in flight, which the application does not control. The slow clients' megabytes
mostly sit in the kernel's socket buffers, which is why that column moves less.

The limit stays at 64 kB; a larger one was the owner's choice, and is no gain any more where the kernel sends what is
above it.

## Large files: the stream stays

A pump without stream machinery was tried for files over the limit: `fs.open`, then 64 kB reads with
`fs.read` into the response with `res.write()`, waiting for `drain` when it returns false, `fs.close`. Same
trips, no read stream, no `pipe()`:

Node 26, after the move, the pump as one more subject beside before and after; CPU µs per request (median,
min–max) and instructions over seven rounds, then throughput and memory as for the size limit (ranges over
the rounds):

| | before | after (read stream) | pump |
| --- | ---: | ---: | ---: |
| static, 128 kB: CPU µs/req | 327.65 (307.71–391.93) | 306.75 (304.85–352.53) | 282.56 (270.27–317.19) |
| instructions | 255,555 | 249,963 | 193,419 |
| static, 1 MB: CPU µs/req | 1468.29 (1443.70–1534.91) | 1485.54 (1429.93–1944.26) | 1346.33 (1319.84–1359.31) |
| instructions | 876,279 | 837,105 | 670,593 |
| 1 MB, 8 connections, 7 rounds: MB/s | 644–681 | 619–705 | 711–767 |
| server CPU, ms per MB | 1.47–1.55 | 1.42–1.61 | 1.30–1.41 |
| peak RSS, MB | 134–138 | 133–141 | 130–137 |
| RSS with 32 slow clients, MB | 130–138 | 115–139 | 129–136 |
| 100 MB, 4 connections, 5 rounds: MB/s | — | 716–833 | 770–881 |
| server CPU, ms per MB | — | 1.20–1.40 | 1.13–1.30 |
| peak RSS, MB | — | 127–129 | 125–130 |

It pays a little at 1 MB: about 9 % less CPU and 10 % more throughput, outside the spread. At 128 kB and at
100 MB it is within the spread, and before the move it was within the spread at 1 MB as well (1433.35
(1360.33–1544.84) against 1558.92 (1503.76–1596.59)). Memory is the same: each holds one 64 kB buffer per
response. Against that, it is a second way to send every file over 64 kB, with its own handling of a client
that leaves, of read errors and of backpressure, and the prototype measured here got the first of these wrong:
a client that leaves while the pump waits for `drain` keeps its descriptor open (100 such clients: 22 → 122
open descriptors in the server; with the read stream 21 → 21). For about 10 % at 1 MB the read stream stays,
with the backpressure, ranges and abort handling it has. See "What is left".

## Behaviour kept identical, and how it was shown

- **Only for the layer's responses.** The one shortcut is in `lookup()` of `send.js`, guarded on the response
  object: `this.res._uws === undefined` takes `fs.stat` and the read stream, as `send` 1.x does. The layer
  sets `_uws` when it makes a response and never clears it; `http.ServerResponse` of Node has none, also with
  Express's prototypes in front of it (`'_uws' in res` would not be safe there, a property lookup is). Sending
  the bytes in one piece (`sendContent`) and the second read (`readAndSend`) are reached only from a lookup
  that took the shortcut. What 4 changes (the `fs.Stats` object, the text of `Last-Modified` and of the ETag)
  applies to both kinds of response, and gives the same object and the same text as before.
- **What an application sees differently, on the layer.** No `stream` event where nobody listens to it, which
  is the only case where the file is read whole; `end` comes after `res.end()` was called. The `file`,
  `headers`, `directory`, `error` and `end` events, their arguments and their order are as before, and so are
  `res.sendFile()`'s callbacks. A file that changes while it is sent: before, the head came from the stat and
  the bytes from whatever was read later, so a file truncated or replaced between the two was sent short, cut,
  or as other bytes than its Content-Length and ETag said. Now the bytes are those of the file that was opened,
  read in the same trip as the stat they are sent with.
- **A FIFO at the path.** A path that is a FIFO when it is stated is streamed, as `send` 1.x does (its open waits
  for a writer on a thread of the pool, as before). One put there between the stat and the open was opened the
  same way by the reference; `uWS.readFile` opens it without waiting and does not read it (see 1).
- **The HTTP/1.1 items of the core.** The tree this work started from moved during it to the HTTP/1.1 items of
  the core (see `http-protocol.md`), and everything here was measured and checked again on top of them. The core
  now sends no body to HEAD, 204 and 304 whatever `end()` is given, writes no second Content-Length once the layer
  wrote one, serves HTTP/1.0, and holds a request pipelined behind a response until that response has gone to
  the kernel. Against these, with a 1 kB file (read whole) and an 8 MB file (streamed), and the 1 kB file again
  with `uWS.readFile` taken away (streamed), each beside Express 5.3.0 on `node:http`:
  - the heads of 32 responses (200; HEAD; 304 by `If-None-Match` and by `If-Modified-Since`; HEAD and 304; 206 and
    HEAD 206; 416 and HEAD 416; two ranges; `If-Range`; `res.sendFile()` 200, HEAD, 304 and 206;
    `res.download()`) are byte for byte those of the code before this work, Date aside, both before the move and
    after it; and those of Express but for where Date is and the `Connection: keep-alive` and `Keep-Alive` lines,
    which uWS leaves out for HTTP/1.1, as the code before does;
  - HTTP/1.0 (400 before the move): without keep-alive, `Connection: close` and the connection closes; with
    `Connection: keep-alive`, the file's Content-Length keeps it and a second request on it is answered, as Node
    does;
  - two pipelined requests for the 8 MB file, and the 1 kB file behind it (by `express.static()` and by
    `res.sendFile()`), to a client that takes 64 kB at most every 2 ms: both answers complete and in order, and
    the second request's handler starts only after the first response finished. Before the move the second
    request was never handled; on `node:http` its handler starts while the first file still streams;
  - `tests/protocol.js` with this build: 98 checked, 0 failed on Node 22, 24 and 26; 68 checked, 0 failed on Bun.
- **Checks**, all on top of the HTTP/1.1 items, "before" built from the same commit:
  - Express 5.3.0's own suite on the layer: 1259 passed, 2 failed on Node 22, 24 and 26 and 1245 passed, 16
    failed on Bun, test for test the failures of before.
  - The compatibility scenarios (202 applications, each against Express on `node:http`): 170 behave the same on
    Node 26 and 120 on Bun, the same scenarios as before.
  - `send`'s own tests at the tag of 1.2.1 (139) and Express's tests of `res.sendFile()` and `res.download()` (80),
    on the layer's `send.js`; `serve-static`'s (92; on Bun 90 and 2 that the reference fails as well) and
    Express's tests of `express.static()` (90): all pass, on Node 22, 24, 26 and Bun, with `uWS.readFile` and
    without it.
  - A differential, old code against new, 2000 seeded random requests (paths with dots, slashes, encodings and null
    bytes; ranges; conditional headers; HEAD; send's options, own and inherited; listeners of `file`, and of
    `headers` that change the head) over `node:http`, `send(req, path, options).pipe(res)` as Express does, and
    2000 over the layer: status, headers but Date, body bytes and send's events, 0 differ; 120 clients that leave
    in the middle of a download leave no descriptor open. On all four engines, with and without `uWS.readFile`.
  - Another through the whole layer, old against new, 5000 requests each: `express.static()` with its options,
    and `res.sendFile()` and `res.download()` with theirs and their callbacks: 0 differ, the callbacks and their
    errors the same; Node 22, 24 and 26, and under ASan and UBSan on Node 24 and 26.
  - Files that change under the requests: see "What an application sees differently". The same differential
    truncates, cuts, grows, replaces or deletes the file between the stat and the body: the new code sends the
    3000 bytes that were stated, the old sent no bytes, half of them, other bytes or a 404 after the head was
    decided. Rewritten in place or renamed over while 2000 requests run: the new code always sent a whole
    version or an empty one with a length that says so; the old sent 1 to 4 responses whose length was more
    than what followed, and 3 the start of one version.
  - `tests/readfile.js` (125 checks; 122 on Bun): the errors as the engine's fs gives them, the stat as
    `fs.Stats`, what is not opened or read, the FIFO race, 100,000 calls with errors among them leave no
    descriptor open and the memory within 3.4 MB, `process.exit()` and workers that end with 200 reads in flight,
    AsyncLocalStorage both ways and async hooks, an exception thrown in the callback. On Node 22, 24 and 26 built
    with gcc and with clang, on Bun, and under ASan and UBSan on Node 24 and 26 with no report.
  - A server under load for 10 s per file (1 kB static, 64 kB, 1 kB by `res.sendFile()`, 1 MB): 19 descriptors
    before and after 98,000, 58,000, 92,000 and 5,500 responses; resident memory not higher after.
  - `tests/protocol.js`, the type tests of `docs/index.d.ts`, and the repository's suites on Node 22, 24, 26, Bun
    and the C++ tests: pass.

## Tried and dropped

Each candidate was measured before the move to the HTTP/1.1 items, as one more subject in a run with before and
after; Node 26, CPU µs per request (median, min–max), static 1 kB unless said. Each comparison is within one run.

| candidate | alone | on top of the others | kept |
| --- | --- | --- | --- |
| A. one native call; a small file sent in one piece (1, 2) | 94.01 (90.60–104.25) against 173.55 (170.20–214.29) before; 106,280 against 159,322 instructions | — (the rest is built on it) | kept |
| B. `fs.Stats` and the time headers without the getters (4) | 167.25 (164.16–190.08) against 177.85 (173.60–197.81) before: within the spread | on A: 84.39 (83.30–87.04) against 94.01; 87,383 against 106,280 instructions | kept |
| C. the stat alone for HEAD and conditional requests (3) | static-304: A reading the body as well, 87.50 (85.67–90.88) against 75.23 (72.80–81.11) before | static-304, on A and B: 68.32 (66.31–73.14) against 76.33 (73.96–80.40) | kept |
| D. the stat as an array, not a Float64Array (5) | — | static-1m, on A–C: 1483.87 (1386.32–1517.31) against 1573.68 (1482.21–1612.04) before; with the Float64Array 1568.42 (1552.80–1612.04) against 1421.08 (1382.83–1457.12) | kept |
| E. the same steps driven from JavaScript (`fs.open`, `fs.fstat`, `fs.read`, `fs.close`) | 149.92 (145.27–160.93) against 173.55; 118,294 instructions | in place of A: 149.92 against 94.01 | dropped |
| F. a validated cache of small files | — | on A–C: 99.85 (72.26–107.13) against 84.39 (83.30–87.04) | dropped |
| G. a synchronous read | — | in place of A: 81.80 (80.91–86.34) against 84.39 (83.30–87.04), within the spread; it holds the event loop (see below) | a reference only |
| H. a 16 kB limit, so that 64 kB streams | — | static-64k: 235.30 (220.48–244.99) against 139.28 (119.60–156.53) at 64 kB, and 239.46 before | 64 kB kept |
| I. a 256 kB or 1 MB limit | — | the size table above | not taken (memory) |
| J. a pump in place of the read stream above the limit | — | static-1m: 1433.35 (1360.33–1544.84) against 1558.92 (1503.76–1596.59), within the spread; after the move 1346.33 (1319.84–1359.31) against 1485.54 (1429.93–1944.26) | not taken (see "Large files") |

- **The open, stat, read and close driven from JavaScript** (`fs.open`, `fs.fstat`, `fs.read`, `fs.close`,
  each a trip): 149.92 against 173.55 before. The trips are the cost; one native call is 94.01.
- **A validated cache of small files** (the bytes kept per path, a stat per request to check them): 99.85
  (72.26–107.13) on top of one native call against 84.39 without. A stat is still a trip, and the cache adds
  memory, eviction and a window where a file changed within the clock's resolution is sent stale. Dropped.
- **A synchronous read** (the floor's way): 81.80 (80.91–86.34) against 84.39 (83.30–87.04), within the spread,
  and it holds the event loop for the length of each read (see "The event loop"). Not used.
- **Reading the body for conditional requests too**: see 3.
- **A Float64Array for the stat**: see 5.
- **`AsyncResource::MakeCallback` on Node 22 and 24**: see 6.
- **From the other servers.** ultimate-express states files synchronously and reads those under 768 kB whole,
  on worker threads, streaming larger ones; hyper-express keeps files in a cache it watches with `fs.watch`,
  without a bound. Taken: reading a small file whole and answering in one call. Left: the synchronous stat
  (it blocks the loop), worker threads (a trip to the thread pool does the same with less), and a watched cache
  (see above; and a watcher per file is state the layer would keep for the application).

## What is left

- **static** is 88.45 µs against the floor's 58.57 (Node 26). The floor does its stat and read
  synchronously on the event loop. What the layer adds: the trip to the pool (24.71 µs of CPU per request on the
  pool's thread, and about 7 on the main thread, most of it waking that thread), the Express request and router,
  send's checks and its head built with `setHeader`. Several files read in one job, or a pool thread that does not
  sleep between jobs, would take some of the trip's cost; not tried.
- **Files over 64 kB** are streamed as before: a trip per 64 kB, a read stream, `write()` per chunk. The pump
  above, with the descriptor closed when the response closes, is about 10 % at 1 MB; one below the layer's
  `write()`, on uWS's `tryEnd()` and `onWritable()`, may be more. Reading them whole is about half the CPU (see
  the size table) for memory per response. Sending them with `sendfile(2)` keeps both low, and is built since:
  [express-sendfile.md](express-sendfile.md).
- **Bun** has the same steps as before in its fs, a trip each; there only the answer in one piece is new.
  Not measured.

## Reproduce

Build the package (`dist/`), then:

```bash
cd benchmark/express
node run.js --check --scenarios static,static-304,static-64k,static-1m,sendfile --subjects uws,uws-express,express
node run.js --subjects uws,uws-express --scenarios static,static-304,static-64k,static-1m,sendfile,text,json
node run.js --engine /path/to/node22 --subjects uws,uws-express --scenarios static,static-304,static-64k,static-1m,sendfile
node tests/readfile.js; bun tests/readfile.js
node tests/express/lib/send.js; node tests/express/lib/serve-static.js
```

For "before", build the package from the commit before this work elsewhere and run the same with
`--target <that checkout>/dist/index.js` (here both ran in one process, as one more subject).
