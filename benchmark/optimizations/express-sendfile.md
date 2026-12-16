# Files sent by the kernel (`express-sendfile`)

Area: how a file above 64 kB leaves the server. New: `res.respondWithFile()` of the raw response
(`uWebSockets/src/FileTransfer.h`, `sendFile()` in `HttpResponse.h`, `HttpContext.h`; in the addon `src/FileSender.h`
and `src/HttpResponseWrapper.h`), and its use in the Express layer for `express.static()`, `res.sendFile()` and
`res.download()` (`src/express/lib/send.js`, `_sendFile()` in `src/express/http.js`). Also `src/AsyncCallback.h` (how
`uWS.readFile` calls back, now shared), `docs/index.d.ts`, `tests/sendfile.js`, the `kernel` part of
`tests/express/lib/send.js` and `serve-static.js`, the scenario `patterns/large-files` of `tests/express/compat`, and
two scenarios of `benchmark/express` (static-32m, static-range).

Base: `c1aa8cc5`, with `uWebSockets` at `1ebb4ea`. Engines: Node 26.15, 24.23 and 22.23. Under Bun the layer streams
as before, its adapter has no such method yet. Release builds (`-O3 -flto -march=x86-64-v3`) with gcc 14.2, tested with
clang 18.1 too. Kernel 6.12.

## In short

A file above 64 kB went through a read stream: a trip to the thread pool, a copy and a `write()` for every 64 kB. Now the
kernel sends it, from the page cache to the socket, with `sendfile(2)`: no byte of it passes through the process. It is a
method of the raw response, `res.respondWithFile()`, for every user of uWS, and the Express layer uses it wherever nobody
can tell the difference from the stream. Over TLS the same method reads and encrypts the file natively. On Windows the
layer streams as before. So it did under Bun until the fifth round of `bun-parity.md`, which has it use the method there,
with the differences that `known.js` lists.

The layer's CPU per request, end to end, as `benchmark/express` measures it (see "Method"). The floor is the same answer
written by hand on the uWS API, with `respondWithFile()` after a synchronous stat. "before" is the layer as it was.
Medians, with min–max, of seven rounds, all in one process per scenario and interleaved. Node 26, gcc, µs:

| scenario | floor | before | after | after − before |
| --- | ---: | ---: | ---: | ---: |
| 1 MB, tmpfs | 211.8 (199.0–219.1) | 1,506 (1,370–1,546) | 265.0 (256.1–292.5) | −1,241 (−82 %) |
| 32 MB, tmpfs | 4,412 (4,346–4,503) | 34,205 (34,091–37,375) | 4,630 (4,464–4,823) | −29,575 (−86 %) |
| 1 MB range of the 32 MB, tmpfs | 222.9 (216.7–302.4) | 1,479 (1,377–1,506) | 276.2 (273.3–288.5) | −1,203 (−81 %) |
| 1 MB, ZFS | 515.5 (497.9–523.9) | 1,584 (1,550–1,653) | 595.6 (551.8–631.9) | −988 (−62 %) |
| 32 MB, ZFS | 13,843 (13,348–17,045) | 41,528 (37,625–41,806) | 13,889 (13,843–13,889) | −27,639 (−67 %) |
| 1 MB range of the 32 MB, ZFS | 547.8 (537.4–562.7) | 1,586 (1,514–1,634) | 625.0 (619.8–664.9) | −961 (−61 %) |

The server was busy all the time, so that the responses per second went up by as much. Medians, before → after:

| scenario | responses/s | user CPU, µs | system CPU, µs | instructions |
| --- | ---: | ---: | ---: | ---: |
| 1 MB, tmpfs | 662 → 3,773 | 556 → 68 | 947 → 195 | 918,638 → 105,367 |
| 32 MB, tmpfs | 29.3 → 216 | 10,227 → 308 | 23,977 → 4,359 | 12,020,276 → 275,963 |
| 1 MB range, tmpfs | 672 → 3,600 | 551 → 72 | 929 → 207 | 955,601 → 110,263 |
| 1 MB, ZFS | 633 → 1,679 | 566 → 91 | 1,026 → 503 | 918,302 → 143,769 |
| 32 MB, ZFS | 24.0 → 72.0 | 11,250 → 370 | 30,139 → 13,519 | 13,972,515 → 273,642 |
| 1 MB range, ZFS | 633 → 1,600 | 566 → 102 | 1,026 → 523 | 930,919 → 157,723 |

The other engines, and answers that this does not touch. The same rules, tmpfs, CPU µs per request:

| | before | after |
| --- | ---: | ---: |
| 1 MB, Node 24 | 1,677 (1,661–1,734) | 261.2 (258.2–275.3) |
| 1 MB, Node 22 | 1,551 (1,427–1,607) | 262.5 (260.7–265.7) |
| 13 bytes of text, Node 26 | 26.39 (25.36–27.33) | 25.51 (24.63–26.81) |
| the same, Node 24 | 28.86 (27.97–34.49) | 28.06 (27.62–28.49) |
| the same, Node 22 | 29.22 (28.52–30.29) | 28.79 (28.41–29.77) |
| a static file of 1 kB, Node 26 | 80.48 (79.62–85.70) | 82.42 (78.93–83.99) |
| 13 bytes of text, raw uWS, Node 26 | 9.91 (9.68–10.21) | 9.13 (8.85–9.61) |
| a file of 1 kB, raw uWS, Node 26 | 59.89 (59.16–60.30) | 56.90 (56.41–58.01) |

Only the first two rows are an effect. In the others the instructions per request differ by no more than between two
rounds of one build (up to 5 %), and one build measured twice in the same run differed by up to 6 % in CPU time.

For orientation, CPU µs per request in the same runs: Express on `node:http`, Bun's own `Bun.serve()` with a
`Bun.file()`, and what the floor was before, a synchronous read and `respond()`:

| scenario | Express on `node:http` | `Bun.file()` | a synchronous read |
| --- | ---: | ---: | ---: |
| 1 MB, tmpfs | 2,221 (2,011–2,403) | 212.5 (208.7–221.5) | 452.7 (435.0–541.3) |
| 32 MB, tmpfs | 41,389 (37,375–47,031) | 4,142 (3,939–4,482) | 17,341 (16,129–18,634) |
| 1 MB range, tmpfs | 2,155 (2,048–2,211) | 224.6 (224.1–234.6) | 479.2 (473.7–483.3) |
| 1 MB, ZFS | 2,185 (2,104–2,463) | 528.7 (502.4–538.6) | 475.2 (463.5–862.5) |
| 32 MB, ZFS | 46,563 (46,250–46,875) | 14,683 (14,585–15,025) | 17,442 (16,704–17,811) |
| 1 MB range, ZFS | 2,224 (2,143–2,315) | 562.0 (555.3–581.6) | 584.8 (456.9–754.9) |

The raw method alone, against `uWS.readFile()` and `respond()` from its callback, and against a synchronous read. One
route, one file, a constant head; 100 connections, 8 for 16 MB; CPU µs per request:

| file | `respondWithFile()` | `uWS.readFile()` + `respond()` | synchronous read + `respond()` |
| --- | ---: | ---: | ---: |
| 64 kB, tmpfs | 40.40 (39.87–40.97) | 97.09 (96.09–98.13) | 67.91 (67.02–73.65) |
| 1 MB, tmpfs | 179.1 (174.6–186.2) | 663.1 (647.9–716.5) | 450.1 (416.0–462.4) |
| 16 MB, tmpfs | 2,225 (2,100–2,342) | 9,771 (9,522–10,563) | 8,021 (7,595–8,380) |
| 64 kB, ZFS | 76.56 (75.56–78.95) | 107.6 (105.0–110.4) | 83.99 (83.24–86.55) |
| 1 MB, ZFS | 477.8 (469.9–484.2) | 650.2 (596.5–673.4) | 438.3 (427.0–441.4) |
| 16 MB, ZFS | 6,944 (6,921–7,500) | 9,403 (9,091–10,567) | 7,181 (7,085–7,353) |

On ZFS the kernel copies the file once, out of ZFS's own cache, and `sendfile` costs about what a synchronous read and a
write do. But those hold the event loop for the whole file, and the file in memory until the client has taken it.

## Method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz), a shared machine. Every timing run had two physical cores to itself: the
  server pinned to one, the load generator to the other and its hyperthread sibling.
- End to end: `benchmark/express/run.js`. 100 keep-alive connections (8 for the file of 32 MB), one request in flight on
  each; 3 s of load first, then seven rounds of 1 s warm-up and 3 s measured per subject, the subjects interleaved and
  their order turning every round. CPU time of the server from `/proc/<pid>/stat` (all threads, the thread pool
  included) over the window, divided by the responses. Instructions are user space, from `perf_event_open`.
- "before" ran as one more subject in the same process: the same `app.js` on the package built from `c1aa8cc5`.
- Filesystems: `tmpfs`, whose pages the kernel hands to the socket without a copy, as those of ext4 and xfs, and ZFS
  2.3.9, which copies them inside the kernel. The files were cached, unless a table says otherwise.
- A response counts when its last byte is there. The client runs on the same machine, through the loopback device, and
  takes the bytes as fast as they come: what a network would add is not in these numbers.

## What changed

### 1. `res.respondWithFile()`: the kernel sends the file

**What.** A method of the raw response, documented in `docs/index.d.ts`:

```ts
respondWithFile(status: RecognizedString | undefined, headerLines: RecognizedString | undefined, path: string,
                offset: number, length: number, closeConnection: boolean | undefined,
                callback: (sent: boolean) => void): boolean;
```

It is `respond()` with a part of a file as the body. It returns false, with nothing written, where the response cannot
be sent so (on Windows, after a body has begun), and true when it has taken it over. `callback` then says once how it
ended: true when the kernel has all of the file, false when the connection closed before.

**How.** The file is opened in the call, on the event loop thread, as `uWS.readFile` opens one on the thread pool: a
`stat`, `open` without blocking, `fstat`, so that a FIFO or a device is never opened for being at the path, nor waited
for when it is put there in between. The core writes the head through the path every response takes, `tryEnd()` with
the length of the file, and hands it to the kernel with `MSG_MORE`: it leaves in one packet with the beginning of the
file. Then `sendfile(2)` is called until the kernel has all of it, at most 256 kB per turn of the event loop. The end is
the end of every response, `internalEnd()` and `markDone()`: the next request of the connection is served, or the
connection closes, as after `end()`.

`FileTransfer` holds the descriptor, how far it is, and the callback. It belongs to the response
(`HttpResponseData::file`) and closes the descriptor when it goes: at the end of the file, when the connection closes
for whatever reason, when the application or the worker ends. While it is there the body is the file: what the
application writes into the response is left out, in the core (`write()`, `end()`, `tryEnd()`, `beginWrite()`,
`writeContinue()`), so that the raw API, the addon and the layer agree.

**Why it is faster.** The stream reads a file in 64 kB pieces: for each one a hand-off to the thread pool and back, a
copy from the page cache into a buffer, the events of a `Readable` and of `pipe()`, a `write()` into the response and a
copy from the buffer into the socket. Now there is one call per 256 kB, and the kernel copies once (ZFS) or not at all
(a filesystem whose page cache `sendfile` can hand to the socket, such as tmpfs, ext4 or xfs).

System calls of the server per request, Node 26, the layer, one connection (counted with `ptrace`):

| per request | 1 MB before | 1 MB after | 32 MB before | 32 MB after |
| --- | ---: | ---: | ---: | ---: |
| `pread64` (pool) | 16 | — | 512 | — |
| `sendfile` | — | 4 | — | 128 |
| `sendto` | 17 | 4 | 513 | 128 |
| `statx`, `openat`, `close` | 3 | 5 | 3 | 5 |
| `epoll_ctl` | — | 4 | — | 4 |
| `futex`, `epoll_pwait`, and `read` and `write` on the wake-up descriptor | 138 | 14 | 3637 | 229 |

Of the `sendto`, one is the head and the others are those of the next section: no byte of the file passes through the
process.

### 2. Going on when the socket is full

uSockets stops polling for "writable" after each `on_writable`, unless a write of `us_socket_write()` failed while it
was handled. It knows nothing of `sendfile`, and it is not ours to change. So after each `sendfile` that did not finish
the file there is one `us_socket_write()` that cannot succeed: one byte from a null pointer. The kernel returns
`EFAULT`, or `EAGAIN` when the socket is full, without sending anything, and uSockets goes on polling.

That is one system call per turn, 1.4 to 2.0 µs of the 38 (tmpfs) to 133 µs (ZFS) that a turn with 256 kB takes. Asking
again with `epoll_ctl` from a post handler took 2.1 to 2.6 µs, as uSockets had just removed the interest. Reading one
byte of the file and writing that was not tried further: it is two calls, and a byte sent by itself.

### 3. The timeout

(This is how it is on an app of uWS. On the Express layer a response has no such timeout since
[timeouts.md](timeouts.md), as with `node:http`, and no sweep looks at a file.)

A response that is sent has an idle timeout of 10 seconds, which uWS counts in sweeps of 4: each write that the
socket takes starts it again, and a client that takes nothing is closed after 8 to 12 seconds. A file is written when
the socket is writable, and Linux says so only when a third of the socket's buffer is free. For that the client may have
to take all of the 256 kB that went at once, and one that reads steadily, but less than some 30 kB a second, needs longer
than the timeout. So while a file is sent each sweep looks at how much the client has not acknowledged (`SIOCOUTQ`): when
it is less than at the sweep before, the client reads. One that takes nothing is closed after 8 to 12 seconds, as with
every other response.

### 4. The Express layer

`send.js` still reads a file of at most 64 kB whole, with its stat. For a larger one it calls `res._sendFile()`, and
streams when that returns false. The kernel sends the file where nobody can see the difference:

- nobody listens to `'stream'` of `send`, to `'pipe'` of the response, or has patched `res.write` or `res.end` (as
  `compression` does): they get the stream, as before;
- no option of `send` is one that a read stream takes (`start`, `end`, `highWaterMark`, …);
- the response is the layer's, and has a body of exactly that length: not to HEAD, not after a middleware set
  `Transfer-Encoding` or changed `Content-Length`.

To the rest of the layer the response is one that waits for its socket, as when a `write()` returned false: a request
body that is still coming in is read on, `res.setTimeout()` runs, `res.end()` waits, and `'finish'`, `'close'` and the
callback of `res.sendFile()` come as after a stream. When the file does not open, nothing has been written, the head is
taken back, and the stream that is tried then says why. For a listener of `on-headers`, which is called once and would
be called with the head that is taken back, the layer asks first whether the file can be read (`access`, 1.7 µs on
tmpfs, 3.0 on ZFS), only when somebody patched `res.writeHead`.

Which responses that leaves, on an application: a video and a page of 1 MB each, asked for whole, as a range, and with
`Accept-Encoding: gzip`. Of these six, with `express.static()` alone, behind `morgan` and `helmet`, from `res.sendFile()`
and from `res.download()`, the kernel sends all. Behind `compression()` it sends none, not even the video, which
`compression` leaves as it is: it patches `write` and `end` of every response before it knows the type, and the layer
cannot tell what a patch does with the bytes. An `express.static()` that is mounted in front of `compression()` has its
files sent by the kernel, uncompressed.

### 5. TLS: read and encrypted natively

uWS's TLS (BoringSSL) encrypts in the process, and has no kernel TLS that could take a file. So over TLS
`sendMoreOfFile()` reads the next 64 kB with `pread(2)` to a buffer on its stack and writes them as any other body. What
the socket does not take of them waits in the response's buffer and goes first the next time; nothing is read before that
is gone, and the callback is told true when the buffer is empty. Everything else is the same code: the head, the end, the
timeout, the descriptor. The layer needs nothing for it.

What that leaves out is the stream: the trips to the thread pool, the events of `Readable` and `pipe()`, the buffers. The
copies and the encryption stay. The layer over `uWS.SSLApp()`, TLS 1.3 with AES-256-GCM, 8 connections that download one
file after the other, and a process of its own that asks for `GET /text` meanwhile, one request at a time. Node 26, seven
rounds, interleaved:

| file | | server CPU, µs per MB | MB/s | `GET /text`: p50, ms | p99, ms | max, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 MB, tmpfs | before | 2,359 (2,226–2,559) | 423 (392–451) | 1.41 (1.23–1.48) | 3.77 (3.00–7.59) | 10.50 (8.00–14.08) |
| | after | 1,562 (1,462–1,695) | 588 (558–602) | 0.31 (0.25–0.71) | 1.95 (1.20–2.86) | 3.93 (2.18–11.17) |
| 32 MB, tmpfs | before | 1,937 (1,887–2,152) | 520 (466–529) | 1.63 (1.48–1.83) | 3.40 (2.61–4.57) | 8.75 (6.06–16.73) |
| | after | 1,275 (1,225–1,424) | 655 (637–674) | 0.41 (0.26–0.91) | 2.38 (1.75–3.01) | 4.94 (3.65–10.32) |
| 1 MB, ZFS | before | 2,459 (2,326–2,592) | 408 (386–421) | 1.30 (1.18–1.50) | 4.11 (3.53–6.77) | 11.11 (8.86–14.48) |
| | after | 1,661 (1,595–1,728) | 561 (544–575) | 0.59 (0.45–0.81) | 2.03 (1.62–2.87) | 4.69 (2.10–9.90) |
| 32 MB, ZFS | before | 2,119 (2,070–2,351) | 478 (430–485) | 1.87 (1.55–1.92) | 3.53 (2.88–5.92) | 11.26 (8.07–13.64) |
| | after | 1,407 (1,358–1,440) | 650 (643–673) | 0.81 (0.68–0.93) | 2.66 (1.84–3.26) | 6.36 (3.84–41.70) |

A third less CPU, outside the spread in each case, and other requests wait less. (The client, in Node, is as busy as the
server; the throughput is of both.)

### 6. macOS, Windows, Bun

macOS has a `sendfile(2)` with other arguments, six guarded lines of `FileTransfer.h`. They are written from its manual,
compile for both macOS targets of CI (clang of zig 0.13, with the macOS headers it brings), and have not been run: CI is
the first to do that. Windows would need `TransmitFile` on an overlapped socket: there `respondWithFile()` returns false
and the layer streams. So it did under Bun, whose adapter (`src/bun.js`) did not have the method yet: it has it since the
fifth round of `bun-parity.md`, as a `Bun.file()` that Bun sends with `sendfile`, and the layer takes it there for the
types Bun sends without a `Content-Disposition` of its own (`text/`, `image/`, `audio/`, `video/`, `font/` and three of
`application/`), without a timeout of the response and once the request's body is whole. Bun tells nothing of the end
of such a file: the response ends when Bun has it.

## The event loop

The stream reads on the thread pool. `sendfile` runs on the event loop thread, and where the file is not in the page
cache that thread waits for the disk. So: how long does an unrelated request (`GET /text`, one at a time on its own
connection) take while others download files of 16 MB, each connection asking for the next file as soon as it has one?
Node 26, seven rounds, each subject a server of its own, interleaved; medians (min–max) over the rounds. "1 MB at once"
is the same code with another `MAX_AT_ONCE`, `Bun.file()` a `Bun.serve()` that answers with one:

| files | | MB/s | server CPU, µs per MB | p50, ms | p99, ms | max, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| ZFS, cached, 4 connections | before | 668 (609–698) | 1490 (1422–1639) | 0.47 (0.44–0.48) | 2.01 (1.13–3.55) | 11.46 (9.08–13.41) |
| | after | 1702 (1646–1773) | 582 (555–610) | 0.34 (0.30–0.59) | 1.34 (0.76–2.82) | 6.42 (2.65–11.23) |
| | 1 MB at once | 2011 (1931–2017) | 501 (488–515) | 1.72 (1.66–1.79) | 3.47 (2.43–5.55) | 5.56 (2.63–5.82) |
| | `Bun.file()` | 2124 (1765–2197) | 474 (461–569) | 29.48 (19.12–30.82) | 61.92 (42.04–66.49) | 69.06 (64.59–87.48) |
| ZFS, cached, 32 connections | before | 738 (639–794) | 1349 (1255–1569) | 2.63 (2.13–3.33) | 7.37 (6.60–9.85) | 13.55 (8.80–27.09) |
| | after | 1881 (1790–1972) | 533 (502–565) | 3.80 (3.74–4.00) | 9.10 (5.29–10.08) | 11.00 (7.16–12.59) |
| | 1 MB at once | 2032 (1696–2099) | 494 (471–588) | 14.93 (14.35–15.33) | 20.45 (16.87–25.98) | 20.96 (16.91–29.79) |
| tmpfs, 4 connections | before | 839 (767–851) | 1192 (1174–1304) | 0.49 (0.43–0.50) | 1.76 (1.62–3.27) | 11.97 (8.02–16.57) |
| | after | 4713 (4405–4988) | 214 (205–224) | 0.33 (0.32–0.34) | 0.71 (0.60–2.61) | 5.54 (0.91–16.04) |
| | 1 MB at once | 5333 (4958–5566) | 186 (177–205) | 0.43 (0.41–0.44) | 1.26 (0.63–1.81) | 5.10 (1.16–10.74) |
| | `Bun.file()` | 6435 (6107–6579) | 158 (149–158) | 9.92 (9.58–19.80) | 10.94 (10.44–22.22) | 11.56 (10.95–24.83) |
| ZFS, **not cached**, 4 connections | before | 540 (453–575) | 1788 (1724–2192) | 0.38 (0.37–0.48) | 2.09 (1.51–5.15) | 11.37 (6.69–14.34) |
| | after | 486 (431–520) | 788 (724–830) | 2.71 (2.56–2.80) | 6.43 (3.74–10.51) | 8.31 (5.21–68.10) |
| | 1 MB at once | 521 (498–619) | 681 (639–766) | 8.51 (3.70–11.38) | 15.61 (13.84–23.99) | 21.75 (16.43–33.89) |
| | `Bun.file()` | 565 (524–653) | 617 (575–681) | 218.60 (0.22–231.13) | 219.91 (209.27–231.34) | 237.33 (220.07–464.26) |
| ZFS, not cached, 4 connections of 25 MB/s | before | 100 | 3597 (3448–3810) | 0.08 (0.08–0.09) | 0.85 (0.52–1.05) | 8.03 (4.19–63.96) |
| | after | 99 | 2767 (2490–3129) | 0.09 (0.08–0.10) | 2.61 (1.42–2.85) | 12.86 (9.65–86.41) |
| | `Bun.file()` | 98 | 2107 (1809–2256) | 0.06 (0.05–0.07) | 1.38 (1.23–1.81) | 48.73 (40.34–83.97) |
| ZFS, not cached, 16 connections of 12 MB/s | before | 167 | 2490 (2299–2703) | 0.08 (0.07–0.09) | 1.50 (1.28–1.96) | 9.07 (6.83–19.35) |
| | after | 167 | 1809 (1618–1980) | 0.09 (0.09–0.09) | 1.19 (0.85–1.62) | 19.74 (16.18–37.06) |
| | `Bun.file()` | 162 | 1384 (1320–1533) | 0.06 (0.05–0.06) | 1.30 (1.06–1.45) | 182.56 (165.79–217.18) |

While cached files go out at full speed another request waits about as long as with the stream, less with 4 clients and
a millisecond more with 32, and more than twice the bytes go out meanwhile. Files that come from the disk as fast as it
gives them make it wait longer: for the disk reads that are in front of it, here 2.7 ms in the median in place of 0.4.
With clients of an ordinary speed, 25 or 12 MB/s each, the median is that of the stream, most likely because the
filesystem reads ahead of them; one request in a hundred waits 1 to 3 ms, and the longest wait is 13 to 20 ms in place of
8 to 9.

(Not cached: written anew past the cache, with `O_DIRECT`, before each round, so that the first read of each goes to the
disk, which gives about 0.5 GB/s here. The last two use files of 8 MB. There is no ext4 or xfs on this machine.)

**What to make of it.** nginx and Bun accept the same. A disk slower than this one holds the loop for longer, 256 kB in
2.5 ms at 100 MB/s, and a network filesystem that does not answer holds it until it does. An application whose files are
rarely cached and whose disk is slow can keep the stream: an option that only a read stream takes is enough, as in
`express.static(root, { highWaterMark: 65536 })`, or in the options of `res.sendFile()`.

### How much at once: 256 kB

More at once is cheaper, and everybody else waits for it. CPU µs per request, the layer, Node 26, 100 connections for the
1 MB file and 8 for the 32 MB file, seven rounds:

| at once | 1 MB, tmpfs | 1 MB, ZFS | 32 MB, tmpfs | 32 MB, ZFS |
| --- | ---: | ---: | ---: | ---: |
| 128 kB | 305.0 (283.6–316.2) | 660.8 (634.8–695.8) | 5,859 (5,525–9,615) | 17,045 (16,250–19,797) |
| **256 kB** | 269.5 (263.1–294.2) | 629.8 (592.1–640.0) | 4,908 (4,586–5,282) | 17,045 (15,625–17,798) |
| 512 kB | 256.9 (248.8–269.8) | 621.4 (579.5–817.4) | 4,622 (4,310–4,918) | 15,625 (14,900–20,833) |
| 1 MB | 235.7 (231.5–296.9) | 585.2 (572.0–610.3) | 4,820 (4,357–6,515) | 16,043 (14,896–20,833) |
| 2 MB | 238.4 (228.6–276.5) | 589.9 (576.8–624.0) | 4,767 (4,443–6,438) | 15,625 (15,000–17,045) |

1 MB at once would save 7 % (ZFS) to 13 % (tmpfs) of the CPU of a 1 MB file, and nothing that shows at 32 MB, for waits
that are three to five times as long on ZFS. It matters for clients as fast as the server's memory, such as a proxy on
the same machine. From others the socket takes less than that at a time anyway.

## The size limit stays at 64 kB

Up to `WHOLE_MAX` the file is read with its stat in one trip to the thread pool (see [express-files.md](express-files.md)),
above it the kernel sends it. Every size both ways, CPU µs per request, Node 26, 100 connections, seven rounds ("before"
reads whole up to 64 kB and streams above):

| file | tmpfs: before | read whole | by the kernel | ZFS: before | read whole | by the kernel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 kB | 84.19 (81.61–87.88) | 80.13 (78.59–82.47) | 102.3 (98.11–108.3) | 99.38 (95.88–110.2) | 101.9 (98.86–104.5) | 135.8 (132.0–144.4) |
| 16 kB | 99.16 (91.28–112.4) | 105.1 (101.8–114.4) | 105.6 (99.44–112.6) | 111.9 (107.3–130.6) | 121.3 (109.4–141.9) | 143.2 (137.9–145.0) |
| 32 kB | 122.9 (110.5–132.4) | 127.2 (124.5–134.8) | 115.4 (113.1–120.6) | 142.6 (139.8–147.0) | 143.1 (135.7–145.6) | 146.9 (143.6–161.4) |
| 64 kB | 147.0 (145.2–166.2) | 152.3 (147.5–166.6) | 123.2 (119.4–140.4) | 162.1 (152.1–188.1) | 161.0 (148.7–169.8) | 162.8 (158.9–179.4) |
| 128 kB | 348.3 (335.6–428.8) | 198.2 (164.3–215.0) | 125.7 (120.9–130.3) | 405.6 (386.1–480.7) | 225.6 (216.2–236.3) | 197.3 (196.1–209.1) |
| 256 kB | 539.4 (506.2–596.9) | 282.3 (256.3–315.3) | 138.7 (136.7–162.2) | 640.3 (627.1–680.0) | 317.6 (293.4–366.2) | 260.4 (247.1–302.5) |

Above 64 kB the kernel wins on both, against the stream and against reading whole. Below, reading whole is cheaper up to
16 kB, and between 16 and 64 kB the kernel saves 9 to 19 % where it can hand out the pages, and nothing on ZFS. A lower
limit would open and read those files on the event loop thread, where now the pool does both. It stays.

## Memory with clients that do not read

1,000 clients ask for a file of 8 MB and read nothing for 6 seconds, then all of it. The resident memory of the server
(`VmRSS`) after 20 downloads to warm up and a collection, and again while the 1,000 wait. Node 26, tmpfs, one run:

| | before, MB | while they wait, MB | for each client | all of it read in |
| --- | ---: | ---: | ---: | ---: |
| the kernel sends the file | 54 | 68 | 10 kB | 3.5 s |
| the layer's stream (`highWaterMark: 65536`) | 98 | 339 | 244 kB | 6.6 s |
| Express on `node:http` | 89 | 342 | 259 kB | 8.0 s |

Every client had the whole file in the end, in all three. A response that the kernel sends holds a descriptor and a few
hundred bytes of state; a stream has its buffers in the process besides, and what it read ahead. The socket buffers of
the kernel are not in these numbers.

## Behaviour

Where the kernel sends the file, this differs from a stream:

- **A `write()` or an `end()` by the application while the file is sent** is left out, and `end()` takes effect after
  the file. A stream is garbled or cut short by them, in Express as well.
- **`'end'` of `send`, the callback of `res.sendFile()` and `'finish'`** come when the kernel has all of the file. With
  the stream they come when the last piece has been given to the socket or is waiting in the process for it.
- **A file that gets shorter while it is sent** closes the connection at once. A stream ends short of the length that
  was announced, and the connection stays open until the timeout.
- **What is not in the page cache** is read on the event loop thread, 256 kB at most per response and turn, 64 kB over
  TLS. See "The event loop".
- **A slow client** is kept as long as the server's kernel hears within about 8 seconds that it took something. With
  the stream it has to take enough for the socket to be writable again. (A client's kernel does not tell of each read:
  with a receive buffer of 6 MB, of some 400 kB at once. One that reads less than that in 8 seconds is closed by both.)
- **`res.setTimeout(ms)`** looks at how far the file is when its timer runs out, and so fires between `ms` and twice
  that after the last bytes left.
- **A file that can be read when its path is looked at and not when it is opened**, an instant later (deleted in
  between, or no descriptor left), gives the same error as before, but listeners of `on-headers` have run once already.

### How it was checked

- **The raw method**: `tests/sendfile.js`, 863 checks in some 45 seconds, nearly all of them over TCP and again over TLS.
  The bytes on the wire for 14 sizes and 7 ranges, and past 2 and 4 GB; clients that read in steps, slowly, not at all,
  once more after a while, or leave (1,000 of them, after which no descriptor is open); what comes before and behind the
  file on its connection; HEAD, 204, 304, HTTP/1.0 and `Connection: close`; files cut short, deleted or replaced while
  they are sent, and a FIFO that takes turns with the file at the path; every method of `res` meanwhile; every wrong
  argument; workers and a process that end meanwhile. And random requests, pipelined, each answered by
  `respondWithFile()` on one connection and by `respond()` with the same bytes on another: the same but for the date.
  It passes on Node 22, 24 and 26, built with gcc and with clang, and on Node 26 under ASan and UBSan with four seeds,
  12,000 random requests in all, with no report.
- **That the tests see something**: of 48 mutations, each a line of the native code (29) or of the layer (19) taken out
  or turned, 46 make a test fail. The other two change nothing that shows: one has the socket under TLS asked for its
  progress in a way that fails, which counts only for clients that take less than 64 kB in 8 seconds and does not come up
  between two sockets of one machine; the other does not look at the type of a file above 64 kB, where only regular
  files come.
- **The layer**: Express 5.3.0's own suite as before (1261 of 1261 on Node 22, 24 and 26, 1247 on Bun). The compatibility
  scenarios: 195 of 206 behave on Node 26 and 24 as Express on `node:http` does, 192 on Node 22, 136 on Bun, the others
  only as `known.js` says. Before it was 194 of 205 on Node 26 and 136 on Bun; `patterns/large-files` is new. The suites
  of `send` (139 and Express's 80) and `serve-static` (92 and 90) pass, and of 4,000 random requests to each, beside the
  reference, none differs. 37 new checks in `tests/express/lib` say which way a response takes, and that the application
  sees the same.
- **Again with every file sent by uWS** (`WHOLE_MAX = 0`), so that the small files of all those suites go this way, 1,171
  of them: the same results on Node 24 and 26, but for the check that says which files are read whole.
- The other suites of the package on Node 22, 24 and 26, Bun and in C++: as before. The native code compiles for every
  target of CI.
- 300,000 responses with a file on one connection, over TCP and over TLS: the same number of descriptors and the same
  memory, within 1 MB, after the first 50,000 and after the last.
- **On the tree it was merged into**, which has the commits up to the third pass over the layer's cost and 207
  scenarios: Express's suite 1261 of 1261 on Node 22, 24 and 26 and 1251 on Bun; of the scenarios 196 behave as Express
  on Node 26 and 156 on Bun, over TLS 191 on Node 22, 24 and 26 and 155 on Bun, the others as `known.js` says, and all
  207 where `node:http` serves the application, over TLS too. `tests/sendfile.js`, the checks of `tests/express/lib` on
  Node and on Bun, and the C++ tests pass.

## Tried and dropped

- **More or less than 256 kB at once, and another size limit**: see the two sections above.
- **Reading ahead for files that are not cached**, `posix_fadvise(WILLNEED)` for the next megabyte after each
  `sendfile`: p50 9.32 ms (3.35–12.32) and p99 19.45 (10.94–26.35) against 8.51 (3.70–11.38) and 15.61 (13.84–23.99)
  without, 4 connections on ZFS, 1 MB at once. A file read from front to back is read ahead by the filesystem already.
- **Asking the kernel whether the file is cached** (`cachestat(2)`, Linux 6.5), to stream it when it is not: it knows the
  page cache, and ZFS has one of its own, for which it always says no. Not measurable here, so not built; see below.
- **Asking again for "writable" with `epoll_ctl`**, from a handler that runs after uSockets has removed it: 2.1 to 2.6 µs
  per turn against 1.4 to 2.0 for the write that fails.
- **The plain idle timeout**, started again only by a socket that is writable: it closed connections of clients that
  were reading steadily, but less than what went at once in 8 to 12 seconds.

## What is left

- **A hook in uSockets.** If it could be told that a socket waits for "writable", the write that fails would go: one
  system call per turn, 1.4 to 2.0 µs of 38 to 133, so at most about 5 % of the CPU of a large file. uSockets was
  upstream's then. Its fork of now ([usockets-fork.md](usockets-fork.md)) would be the place for it.
- **Files that are not cached** are read on the event loop thread (see "The event loop"). On ext4 and xfs `cachestat(2)`
  could tell, for a system call per turn, and the pool could read such a piece first, or the file be streamed. It needs a
  machine with such a filesystem and a slow disk to measure.
- **Bun.** `src/bun.js` has `respondWithFile()` since the fifth round of `bun-parity.md` (a `Bun.file()`): 307 instead
  of 1,866 CPU µs per request for 1 MB, 4,107 instead of 26,937 for 32 MB, beside 184 and 3,715 of `Bun.file()` in
  `Bun.serve()` alone. The other types, a Range on a whole file, a response with a timeout and one to a request whose
  body is still coming stream there. A file that Bun sends has ended once Bun has it: a client that leaves it is not
  told, and `destroy()` does not cut it (`known.js`).
- **macOS** has been compiled, not run.
- **A filesystem that refuses `sendfile`** (`EINVAL`: on Linux 5.10 to 6.4 one without `splice_read`, which the common
  ones have) has the connection closed behind the head. The read of section 5 could take over there. Not built, as there
  was none to try it on.
- **Behind `compression()`** files are streamed as before (see "The Express layer"), and that is where most
  applications mount their static files. To leave them to the kernel there, the layer would have to know that a patch
  passes the bytes on untouched, which cannot be seen from outside.

## Reproduce

Build the package (`dist/`), then:

```bash
node tests/sendfile.js        # SENDFILE_SEED and SENDFILE_REQUESTS: which and how many random requests
node tests/express/lib/send.js; node tests/express/lib/serve-static.js
cd benchmark/express
node run.js --check --scenarios static-64k,static-1m,static-32m,static-range
node run.js --subjects uws,uws-express,express --scenarios static-1m,static-32m,static-range
```

The files are written to the temporary directory: `TMPDIR` on another filesystem measures that one. For "before", build
the package from `c1aa8cc5` elsewhere and run the same with `--target <that checkout>/dist/index.js` (here both ran in
one process, as one more subject). How much goes at once is `MAX_AT_ONCE` in `uWebSockets/src/FileTransfer.h`, the size
limit `WHOLE_MAX` in `src/express/lib/send.js`; with 0 there every file of the suites is sent by the kernel.
