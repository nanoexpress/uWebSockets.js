# The fork of uSockets: what it changes, and what that is for

`uWebSockets/uSockets` was upstream's code (`uNetworking/uSockets`), at `86097c4`. It is a fork now, of upstream's
`166a048`, with 58 lines more and 24 fewer in five files. Each change is a defect of uSockets: 1 to 6 are what this
repository worked around or had on a list, 7 was found later. With them 72 lines of workarounds in `uWebSockets/src`
went, and 5 came.

| | where | without it | now | the test that fails without it |
| --- | --- | --- | --- | --- |
| 1. No descriptor left | `loop.c`, `internal/loop_data.h` | `accept` fails, the connection goes on waiting and is reported again at once: 100 % of a core until a descriptor is free | The listen socket is left alone for 1 ms, then tried again | `tests/express/security.js`, `tests/api.js` |
| 2. `close_notify` behind a request, in one read (U2 of [tls.md](tls.md)) | `crypto/openssl.c` | The connection is closed, and what was decrypted in front of it is dropped: no answer | What came is handed over, then the connection is closed | `tests/tls.js`, `tests/express/upgrade-tls.js`, the harness (`patterns/client-half-close`) |
| 3. A write while a full buffer is handed over (U1) | `crypto/openssl.c` | The rest of the read is forgotten, and the connection breaks | The buffer takes all that a read can hold, so there is no rest | `tests/tls.js`, `tests/flow.js` |
| 4. A paused socket (U3) | `loop.c`, `socket.c` | Read on while its reads fill the buffer; polled as readable again after a write that did not go out whole | Not read until it is polled for readable again, which a write leaves as it was | `tests/flow.js` |
| 5. A write in the handler of `missingServerName()` | `crypto/openssl.c` | The rest of the handshake goes to the connection that was written to, and breaks it. The new client waits for ever | The handshake goes on as if nothing was written | `tests/tls.js` |
| 6. A line on stdout | `crypto/openssl.c` | `finding <name>` for each `domain()` and `removeServerName()` | Gone | |
| 7. An app that closes, or a thread that ends | `context.c` | Connections whose TLS handshake waits for its turn stay open: the closed app serves them, and a thread that ends takes the process with it. And where closing one connection closes the next, all behind that stay open | All are closed | `tests/api.js` |

What upstream fixed between the two commits is [further down](#updates-from-upstream), with the test for it.

Node 22.23, 24.23 and 26.15. "The base" is the tree before this with uSockets at `86097c4`. Machine: Intel Xeon
E5-2696 v3, Linux 6.12, shared and loaded.

## 1. No descriptor left

`accept` fails with `EMFILE` (the process has no descriptor left) or `ENFILE` (the system has none), and the connection
stays in the queue of the listen socket. Every event loop then says again that the socket is readable. uSockets had a
"Todo: start timer here" at that place, and that is the change: on an error other than "nothing to accept" the poll of the
listen socket is set to nothing, and a timer of the loop polls all listen sockets again 1 ms later. The connections wait
in the queue of the kernel meanwhile and are served once there is a descriptor. None is refused.

Under libuv the timer is one that keeps the loop going, as the listen socket would: libuv ends when nothing is polled,
and a server without a connection and without a descriptor would exit (with code 0: the second new case of `security.js`).
Under epoll and kqueue the listen socket counts as long as it exists, and the timer must not.

### What else was tried

The other way is a spare descriptor, as libuv has it for node:http: close it, accept the connection that waits, close
that, open the spare again. A patch with it was at hand. 120 descriptors, the CPU of the process over 4 s (the lowest and
highest half second of three rounds):

| | the base | a spare descriptor | the spare, opened again before each accept | a pause of 1 ms |
| --- | --- | --- | --- | --- |
| connections wait, nothing else happens | 99–101 % | 0–1 % | 0–1 % | 2–5 % |
| the thread pool tries to open 8 files meanwhile, 940 connections/s | 110–126 % | 110–128 % | 32–125 % | 26–50 % |

The thread pool takes the descriptor between the close and the accept. The spare is then gone, and the loop spins as
before. And each connection that waits is accepted to be closed. A server that stays at its limit, 400 clients that come
and go for 4 s:

| | the base | a spare descriptor | pause 1 ms | 3 ms | 10 ms |
| --- | --- | --- | --- | --- | --- |
| requests/s, handler 0 ms | 7 257–10 537 | 1 574–3 137 | 8 359–11 772 | 8 200–11 424 | 6 156–8 509 |
| requests/s, handler 20 ms | 4 956–4 987 | 2 252–2 743 | 4 610–4 620 | 4 311–4 353 | 3 501–3 569 |
| CPU, handler 0 and 20 ms | 100 %, 101 % | | 58–65 %, 34–35 % | | |
| connections refused | 0 | 19 000–41 000 | 0 | 0 | 0 |
| CPU while nothing happens | 99–101 % | 0–1 % | 2–5 % | 1–2 % | 1 % |

1 ms serves as many as the base. Longer ones save 2 to 3 % of a core in a state that should not last, and serve fewer.

### What to know

- node:http answers the same state by closing the connections that wait. Here they wait, up to the backlog (512), and
  the client sees a connection that is open and slow.
- Any error of `accept` but "nothing to accept" counts, so none can make the loop spin. An aborted connection
  (`ECONNABORTED` on macOS, `WSAECONNRESET` on Windows; Linux reports none) costs its listen socket 1 ms as well.
- It costs a timer per loop: a descriptor under epoll, none under libuv, which the addon uses, and kqueue. Under GCD,
  which this package is never built for, a timer of uSockets always repeats: there it goes on every ms after the first
  time.

## 2. `close_notify` behind a request, in one read

`SSL_read` says `SSL_ERROR_ZERO_RETURN` at a `close_notify`, and that was taken as an error. Now it is taken as the end of
what can be read: what was decrypted is handed over, and the check for `SSL_RECEIVED_SHUTDOWN` that was there already
closes. What follows a `close_notify` in the read, as a stray record, is ignored (RFC 8446 6.1). node:https does the same.

That check closed the connection itself. It calls `on_end` of the socket's context now, as a FIN does: uSockets sets it to
a function that closes, so this is the same for HTTP and WebSockets. But the request may have moved the connection into
a context with an `on_end` of its own: that of a raw socket (`RawSocket.h`), where the program decides how to go on.

Over TLS a client that ends behind its request is now served as over TCP: an answer given at once arrives. One that is
given later does not, nor the part of a large one (8 MB: 2.6 arrive) that the connection did not take at once: uWS closes
at the end of the client. node:http(s) does not send a later answer either, but the large one whole.

## 3. A write while a full buffer is handed over

uSockets decrypted a read of up to 512 KiB into a buffer of 512 KiB. One read can hold a little more than that: the last
bytes of a record of 16 KiB that began in the read before bring all of its text. Then the buffer was handed over with
input left, and any TLS write in the handler, on any connection, set the length of that input to 0.

The buffer is 16 KiB longer now, and no read fills it. Measured with a build that counts, over the floods of `tls.js` and
`flow.js`: 535,947 of 540,672 bytes at most, and eight reads longer than the old buffer. The 16 KiB per loop are address
space, and memory only once a read needs them.

The other repair is to keep the state of the read around the hand-over. It is as short, but it hands a read over in two
parts: the second comes after a `pause()` in the first, and after an upgrade in the first it belongs to a raw socket,
which reads its TLS by itself.

The rest of the old way is still there. It would be taken by a read that decrypts to more than it is long, which needs the
compression of TLS 1.2: BoringSSL has none.

## 4. A paused socket

Two conditions. The loop reads again at once after a read that filled its buffer, now only if the socket is still polled
for readable. And a write that does not go out whole adds writable to what is polled for, where it set both.

So `pause()` of uWS, which takes readable away, needs no help any more. After a `pause()` in `onData` no more of the body
comes than was in the read, which is nothing for a body with a Content-Length, over TCP and TLS. Over TLS up to 256 KiB
came before. A pause in `onWritable` can still be followed by one read, when the same event said that the socket is
readable too. The documentation of `pause()` allows for both.

## 5. A write in the handler of `missingServerName()`

All TLS connections of a loop share one BIO, which is told at each step which socket it stands for. The handler is called
in the middle of a handshake. If it sends a WebSocket message to another connection, as one that logs to a dashboard
does, the BIO stands for that one from then on. The state of the handshake is now kept around the call. It is the
same defect as 3: what a handler writes must not touch the read that called it.

## 7. An app that closes, or a thread that ends

`app.close()`, and the addon when a thread ends, close each context with `us_socket_context_close()`. That went through
the list of the context's connections, and left two kinds of them.

**Those whose handshake waits for its turn.** The loop takes five steps of TLS handshakes per turn, and puts the other
connections that have one to take into a queue of its own. They are in no list of their context then. 64 clients connect
at once, and the app is closed, or its thread ends, when the first of them is through (Node 22, 24 and 26, 3 of 3 each):

| | before | now |
| --- | --- | --- |
| `app.close()`: clients that the closed app answers | 54 | 0 |
| the thread ends, by `process.exit()` or `terminate()` | Node ends the process: `uv loop at … has open handles` | the thread ends |

The queue is gone through as well now, for the connections of this context. Those of other apps stay in it.

**Those behind one that was closed meanwhile.** The next connection was noted before each was closed. A close handler that
closes just that one, as with WebSockets in pairs, moved it into the list of the closed ones, and the walk went on there
to its end. Of 20 connections in pairs `app.close()` closed 2. Now the first one left is closed until none is. The queue
is gone through from its beginning after each close, for the same reason.

`getConnections()` and `closeAllConnections()` of the addon (`src/AppWrapper.h`) went through the list of the context by
themselves, and did not see that queue: at the same moment as above the first said 10 of 64. Now it counts the
connections of the queue too, and `closeAllConnections()` closes those of its own app there, from the beginning of the
queue after each close. `closeIdleConnections()` leaves them: a connection whose handshake waits has sent no request yet.

## The workarounds in `uWebSockets/src`

Gone, with what each was for:

- `splitTlsReads()` in `AsyncSocket.h`, with the declaration of `ssl_on_data`, a function that none of uSockets' headers
  has. It handed each long read over in two parts (3).
- `afterRead()` in `AsyncSocket.h`, which gave the loop no socket back to end it (4).
- The poll that was set again after each write: in `AsyncSocket::writeToSocket()`, `HttpResponse::sendMoreOfFile()` and
  `RawSocketContext::writeCiphertext()` (4). The first was a test of `readingStoppedBy` after every write.
- `RawSocketContext::isRaw()`, for the second part of a read.

Without them and with uSockets at `86097c4` 11 checks of `tls.js` and 11 of `flow.js` fail. With 3 alone 0 and 10, with 4
alone 4 and 3.

They stay where they are more than a workaround:

- `readingStoppedBy`, `changePoll()`, `stopReading()` and `startReading()`: two things stop the reading of a connection,
  and each ends on its own. uSockets knows only what is polled for.
- The BIO of `RawSocket.h`: a raw socket ends each direction on its own, which uSockets does not have over TLS.
- The write that always fails, in `sendMoreOfFile()`: after the event uSockets goes on polling for writable only when a
  write failed.

## Updates from upstream

The fork began at `86097c4` and is based on `166a048` now, upstream's newest commit at the time. Four commits are between
the two. None fixes any of the seven.

**`166a048`, "Set last_write_failed when us_socket_write2 writes partially"**, is one line. Without it a WebSocket over
TCP that sends 16 KiB or more from its `drain` handler (not compressed, and subscribed to nothing) stops for good when
that message does not go out whole: nothing polls for writable any more. `tests/flow.js` sends 32 MB that way, in
messages of 4 MB, each once nothing of the one before waits. With 1 to 6 on `86097c4` the first message arrives and then
nothing more. With the same on `166a048` all 8 do, in 0.1 to 0.25 s (Node 22, 24 and 26). Bun's own WebSockets pass the
test too.

The other three change nothing that the addon is built from:

- `2353808` is for Boost.Asio (`src/eventing/asio.cpp`), which is built only with `WITH_ASIO=1`.
- `7a7c820` and `e88d7f0` give `examples/http_load_test.c` a path, in front of the pipeline factor. The benchmark of the
  pull requests builds that file (`.github/workflows/benchmark.yml`), so `benchmark/compare.js` passes the path now.
  **A `http_load_test` that was built before has to be built again**: with the path it only prints its usage.

What an update has to watch:

- In `us_socket_write2()` upstream's `last_write_failed = 1` stands above the fork's `us_poll_events(&s->p) |
  LIBUS_SOCKET_WRITABLE`. Both have to stay.
- A new place that polls for `LIBUS_SOCKET_READABLE | LIBUS_SOCKET_WRITABLE` would end a pause (4).
- A new handler that is called in the middle of a read or a handshake has to keep `struct loop_ssl_data` (3, 5).
- If upstream gets timers or a pause of its own for 1 and 4, theirs is the one to have.
- Each of 1 to 5 and 7 fails a test named in the table above when it is lost, and so does the line of `166a048`
  (`tests/flow.js`).

## Left in uSockets

- Over TLS a write is all or nothing: `SSL_write` reports nothing until all of its buffer is written, so a whole buffered
  chunk stays in memory ([tls.md](tls.md)). It takes `SSL_MODE_ENABLE_PARTIAL_WRITE` and a check of all that counts bytes.
- No `close_notify` is sent when a connection is closed, only when it is shut down. A client that reads an answer without
  a length cannot tell its end from a cut. It takes a record more per connection.
- A failed send counts as a full connection, whatever the error. One that is gone polls as writable for ever.
  `RawSocket.h` asks the system (`isGone()`). It takes another value returned from `us_socket_write()`.
- The callback for the passphrase copies it without looking at the length of the buffer. Only who writes the
  configuration can make it too long.
- An `H3App` prints `Client Engine: <address>` (`quic.c`).
- The loop takes five steps of TLS handshakes per turn and puts the rest into a queue that serves the newest first, on
  purpose: under too much load the oldest clients have left already. A load that never lets up keeps the oldest there,
  and the sweep of the timeouts does not see a socket in that queue. In a fuzz that keeps 40 connections going 9 of
  36 000 took longer than 20 s on the base and 19 of 50 000 here, with four at a time none of 58 000. It takes a place
  for the oldest among the five, and timeouts for the queue.

## Cost

None that shows. Base and this tree in turns, a new server for each measurement, server and client each on a physical
core of its own, 8 rounds (uploads 12, POST over TCP 18), Node 26, release builds. Median (lowest–highest). Instructions
are those of the server in user space per request.

| | CPU µs per request, base | now | | instructions, base | now | |
| --- | --- | --- | --- | --- | --- | --- |
| text, raw API | 9.00 (8.47–9.46) | 8.76 (8.30–11.92) | −2.7 % | 7 015 | 7 003 | −0.2 % |
| text, Express layer | 20.06 (17.97–24.32) | 18.84 (17.30–22.19) | −6.1 % | 21 712 | 21 720 | 0.0 % |
| text over TLS, raw API | 14.51 (12.84–18.01) | 14.19 (13.07–15.84) | −2.2 % | 14 729 | 14 700 | −0.2 % |
| text over TLS, Express layer | 27.54 (25.27–33.47) | 27.66 (24.88–33.81) | +0.5 % | 29 973 | 29 737 | −0.8 % |
| POST of JSON, raw API | 22.20 (19.64–24.06) | 22.19 (20.31–25.52) | 0.0 % | 25 388 | 25 419 | +0.1 % |
| POST of JSON, Express layer | 48.72 (46.32–54.74) | 48.84 (45.78–50.83) | +0.2 % | 57 412 | 57 164 | −0.4 % |
| POST of JSON over TLS, raw API | 28.36 (26.91–29.78) | 28.84 (27.50–32.52) | +1.7 % | 33 690 | 33 726 | +0.1 % |
| POST of JSON over TLS, Express layer | 59.25 (56.49–65.13) | 57.85 (55.54–63.44) | −2.4 % | 72 369 | 71 825 | −0.8 % |
| file of 1 MB, raw API | 214 (206–223) | 212 (205–217) | −1.0 % | 55 844 | 55 495 | −0.6 % |
| file of 1 MB, Express layer | 240 (230–248) | 238 (229–260) | −0.7 % | 136 543 (122 792–139 816) | 124 606 (120 844–139 022) | noise |
| file of 1 MB over TLS, raw API | 1 228 (1 205–1 256) | 1 238 (1 196–1 286) | +0.8 % | 2.596 M | 2.594 M | −0.1 % |
| file of 1 MB over TLS, Express layer | 1 296 (1 277–1 453) | 1 329 (1 283–1 491) | +2.6 % | 2.708 M | 2.704 M | −0.1 % |
| upload of 10 MB, raw API | 1 573 (1 510–1 714) | 1 611 (1 540–1 801) | +2.4 % | 236 443 (205 899–388 450) | 266 851 (160 608–338 917) | noise |
| upload of 10 MB over TLS, raw API | 7 707 (7 289–8 072) | 7 707 (7 576–7 968) | 0.0 % | 25.00 M | 24.94 M | −0.2 % |

| WebSocket echo | messages/s, base | now | | CPU µs per message, base | now | |
| --- | --- | --- | --- | --- | --- | --- |
| 20 bytes | 113 549 (108 722–122 864) | 115 215 (109 162–126 142) | +1.5 % | 8.81 (8.14–9.17) | 8.65 (7.95–9.14) | −1.8 % |
| 20 bytes over TLS | 74 078 (63 519–83 184) | 80 661 (48 653–86 161) | +8.9 % | 13.49 (12.02–15.74) | 12.38 (11.61–20.50) | −8.2 % |
| 16 kB | 61 554 (57 895–64 565) | 62 975 (59 035–66 201) | +2.3 % | 16.21 (15.41–17.14) | 15.84 (15.07–16.90) | −2.3 % |
| 16 kB over TLS | 21 084 (19 742–21 701) | 21 640 (21 207–21 952) | +2.6 % | 47.31 (45.97–50.65) | 46.16 (45.55–47.04) | −2.4 % |
| 1 MB | 1 778 (1 749–1 803) | 1 770 (1 659–1 792) | −0.4 % | 563 (554–572) | 565 (558–601) | +0.3 % |
| 1 MB over TLS | 509 (474–516) | 510 (496–517) | +0.3 % | 1 964 (1 938–2 109) | 1 963 (1 939–2 011) | 0.0 % |

Every range of CPU time overlaps that of the base. POST over TCP took 8.6 % more CPU on the raw API in its first 8 rounds,
at the same number of instructions, and 0.0 % in the 18 of the table. The 29 instructions fewer for a text over TLS are
apart from the noise: the read is not given over in parts, and nothing is tested after a write.

## Checked

Linux x64, Node 22.23, 24.23 and 26.15, unless it says otherwise. The machine was shared, and overloaded most of the time
(a load of 30 to 85 on 36 threads).

- **What was wrong.** On the base 8 checks of `tls.js` fail, none of 449 now. After a pause in `onData` `flow.js` gets
  256 KiB more on the base, and nothing now (379 checks). `security.js` finds the server without a descriptor busy for
  501 of 500 ms on the base. Now it passes 79, with one known that is not uSockets'. The new descriptor cases passed 220
  of 220 times more under load. That of `api.js` fails with a spare descriptor, the second of `security.js` with a timer
  that does not keep the loop going.
- **What was right is as on the base**: the tests of the raw API (and those on Bun, which does not use uSockets here), the
  C++ tests of uWS, Express's suite (1261 of 1261), `lifecycle.js` (5 of its 58 need unix sockets, which were refused
  here), `cluster.js`, `node-server.js`, `tracing.js`, `socket-io.js`, `upgrade-tls.js`, `upgrade-random.js` and
  `connection-random.js`.
- **The harness**: as on the base over TCP (302 scenarios the same on Node 26, 303 on 24, 300 on 22). Over TLS 297, 298
  and 298 are the same, one more each: `patterns/client-half-close`.
- **Under overload** some tests run into their own limits of time, on the base as here: `tls.js` in 3 of 6 runs on the
  base and 1 of 6 here, side by side, and never on free cores (5 of 5 pass). In the harness up to three scenarios a run.
  Each was repeated until it passed.
- **ASan and UBSan**, Node 26: no report in all of the above but the C++ tests and Bun. Nor in an epoll server (below)
  and in 10 000 of the random connections.
- **Random connections over TLS**: 58 000, at most four at a time per process. Pipelines of requests with bodies, uploads
  of 0.3 to 3 MB, WebSockets; records and TCP writes cut anywhere; a `close_notify` (19 157) or a FIN (9 444) right
  behind the last request, or a client that leaves in the middle (9 583). 295 698 requests and 19.5 GB of uploads, and
  each answer that was due came whole. On the base 218 of the first 1 000 fail.
- **uSockets' own epoll loop**, with a server in C++ built without libuv: the descriptors, the half-close and the pause.
  The base fails 4 of the 8 checks, this passes all.
- **Compilers**: gcc for all of this. With clang (Node 26) the tests of the raw API over TCP and TLS, Express's suite, the
  harness over TLS, `security.js` and the tests of `'upgrade'`.
- **macOS, Windows and arm64 were not run.** The changed files and `src/addon.cpp` compile for them without an error or a
  new warning (`zig cc`): libuv everywhere, and kqueue, with and without TLS.

That was with 1 to 6 on `86097c4`. On `166a048` and with 7 these ran again:

- Node 22, 24 and 26: the tests of the raw API (`tls.js` with 449 checks, `flow.js` with 380, `api.js` with 252),
  `security.js`, `upgrade-tls.js`, `upgrade-random.js`, `connection-random.js`, `lifecycle.js`, `cluster.js`,
  `node-server.js` and Express's suite. The raw API on Bun, the C++ tests, and the harness on Node 26.
- With 1 to 6 on `86097c4` the new checks fail, one of `flow.js` and three of `api.js`, on each Node.
- A thread that is ended 0 to 12 ms after 64 clients began to connect over TLS, 60 times a run. On Node 22 2 of 2 runs
  ended the process without 7, after 22 and 26 times. With it none of 5 did, on each Node.
- 18 000 more of the random connections over TLS, none failed.
- ASan and UBSan, Node 26: no report in the raw API, the cases of 7 (also closed from a request handler and from the
  close handler of another connection) and 4 000 random connections.
- With clang, on Node 26: `api.js`, `flow.js`, `tls.js`, `raw.js` and `connection.js`.
- The changed files compile for macOS, Windows and arm64 as before, with the warnings of upstream's own.
