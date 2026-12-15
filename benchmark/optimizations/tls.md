# TLS: the HTTP/1.1 core and WebSockets over `SSLApp`

The ten HTTP/1.1 items of [http-protocol.md](http-protocol.md) were built and tested over plain TCP. This is the
check of the same core over TLS (`uWS.SSLApp`): requests pipelined and held behind a slow answer, bodies and answers
of several MB, clients that go away, TLS records cut anywhere, WebSockets, server names and client certificates.
It found two defects in our code and fixed them:

| fix | where | before | now |
| --- | --- | --- | --- |
| 01: held requests are read again | `HttpContext.h` (submodule) | More than 16 KiB held behind a pending answer, then all of it served from the held bytes: the socket was never read again, and the next request waited forever. TCP and TLS | The socket is read again before the held bytes are served |
| 02: a removed server name under open connections | `App.h`, `HttpContextData.h` (submodule), `src/AppWrapper.h` | `removeServerName()` freed the router that the connections made under that name still route by: use after free on their next request (TLS only) | Such a connection keeps the routes of its name until it closes; new connections get the default |

It also found two defects in uSockets (upstream, not changed here, see "uSockets"): TLS drops input when uWS writes
while uSockets hands over a full read buffer, and a request that comes with the client's `close_notify` in the same
read is not answered. uWS no longer lets a buffer fill, so the first does not show any more (see
[flow-control.md](flow-control.md)).

The cost of the ten items over TLS is inside the spread in requests per second and server CPU, with gcc and with
clang. In instructions it is +0.6 % (clang) to +1.8 % (gcc) for hello world, +0.5 % to +2.0 % pipelined and 0.0 to
+0.1 % for a 100 kB answer (see "Cost"). The two fixes do not touch the path of a request that is not held.

"The base" in this text is the tree before the ten items (`2d64a5a9`, submodule `9518466`). The fixes are on top
of `f762d462`, submodule `c051727`. Machine: Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12,
shared and loaded. gcc 14.2 and clang 18; BoringSSL as the submodule has it. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## The test: `tests/tls.js`

`node tls.js` and `bun tls.js`, one summary line, exit code 1 on a failure. It sends the same bytes over TLS to a
`uWS.SSLApp` and to a `node:https` server that does the same, and compares what comes back after decryption as
`tests/protocol.js` compares: byte for byte with `Date`, `Connection` and `Keep-Alive` taken out, and whether the
connection stays open. The client is Node's TLS over a stream of its own between TLS and the TCP socket, so that it
decides where records and TCP writes end. Each case goes three ways:

- `records`: one record per piece of the request, the pieces as `protocol.js` sends them, 5 ms apart;
- `one`: one record per byte (per 64 bytes for a request above 4 KiB), all records in one TCP write;
- `random`: records of random sizes, and TCP writes cut at random places of their own, 0–2 ms apart.

What it covers:

- All groups of `protocol.js` that do not depend on plain TCP: the end of a request, pipelining (also behind a slow
  answer), a bad request behind a pending one, `Connection: close`, HTTP/1.0, the limits of the head (431), the
  request target and Host, the framing of HEAD, 204 and 304, the framing of requests refused before the handler.
  Two cases are new: 1000 requests behind a 4 MB answer (and behind a slow one in front of it), then one more once
  all are answered. They need more than 16 KiB held, which makes the socket stop being read (fix 01).
- Answers not read: 40 000 requests pipelined, nothing read; fewer than a quarter are served.
- Bodies of 6 MB with Content-Length and chunked, by `onData`, paused with `res.pause()` and resumed after each
  chunk, in records cut at random; `getBody()` with the body in the record of the head, and in many records of one
  read.
- Answers of 7 MB by `tryEnd` with `onWritable`, by `tryEnd` in 64 KiB pieces, and by `write`, to a fast reader and
  to one that takes 16 KiB every 2 ms; three answers of 3 MB pipelined. All of it also with
  `ssl_prefer_low_memory_usage`.
- Clients that go away in the middle of a body, of each kind of answer, and while an answer is pending, with and
  without `close_notify`; then a request on a new connection.
- A request in 300 records of one read; a request, then `close_notify`; a request and a FIN without `close_notify`
  in one read.
- WebSockets: the upgrade alone and behind two pipelined requests, the first one slow; echo of 5 B, 70 kB, 1 MB and
  16 MB; backpressure (64 × 256 KiB sent to a client that does not read, drain counted); `publish` to two
  subscribers; close by the client, `ws.end(code, message)` and `ws.close()`.
- Server names (Node only): `addServerName` with its own certificate and routes by `domain()`, a name not added,
  `missingServerName` adding the name it is called with, `removeServerName` with a connection of that name open
  (fix 02).
- Client certificates (Node only): with `ca_file_name` a certificate of that CA is given by `getX509Certificate()`,
  a request without one has none, and one of another CA is refused in the handshake.

On Node 22, 24 and 26: `tls: 441 checked, 175 byte for byte as node:https, 19 cases different on purpose (×3 ways
to send), known defects of uSockets shown: U2, …, 0 failed`, in about 90 s. The 19 cases are those that
`protocol.js` marks, for the same reasons. U2 is checked to still be there. When uSockets fixes it, the test says so
on stderr and does not fail. What U1 broke has to come whole: 100 000 requests in one write, and 30 000 WebSocket
messages at once. 24 checks are of reads whose first half closes, shuts down or upgrades the connection
([flow-control.md](flow-control.md) hands a read over in two halves). On Bun: 83 checked, 28 cases left out with what
Bun does instead (see "Bun"), in about 15 s. It also passed once with TLS 1.2 only (the rest ran on TLS 1.3), under
ASan and UBSan, and built with clang.

A slow answer (20 ms) waits until no client has written for 20 ms. Without that, under load (12 cases at a time,
under ASan), the server could close behind `Connection: close` while the client still wrote the request behind it.
The client then lost the answer in front (see "Found, not changed"). Each case also waits for the number of answers
it expects before its idle time starts, so that a slow build is not taken for a missing answer.

The certificates under `tests/tls/` are made for the test, valid until 2126; `tests/tls/README.md` says how. The
default certificate is `misc/cert.pem`, which expired in 2020; the clients do not verify it.

## 01: held requests are read again

Item 02 holds the requests that come in behind a pending answer, and above 16 KiB of them it polls the socket for
writable only, so that TCP holds the client back. When that answer ends, the held requests are served from the
writable event (`handleHeld`). uSockets then sets the poll to what it was, minus writable: readable was off, so
nothing. If all held requests were answered in that event, nothing turned reading on again, and what the client
sent next was never read.

It shows when the answer in front is large: it has ended, but goes out over several writable events while the
requests behind it pile up. A client that pipelines 1000 GETs behind a 4 MB answer gets the 1001 answers, then
nothing to its next request, over TCP as over TLS, until the idle timeout closes the connection. On the code
before the fix, `tests/tls.js` fails both new cases in 5 of their 6 runs (two cases, three ways of sending), each
with the last answer missing. A probe over TCP got 1001 answers of 1002. The fuzz below found 110 stalled
connections in 40 000, on the old code alone.

The fix turns reading on before the held requests are served. If what is left is held again, the 16 KiB rule
turns it off again. One line in `handleHeld`.

## 02: a removed server name under open connections

`addServerName` gives the name a router of its own, kept as user data of the name's `SSL_CTX`. A connection made
under the name is routed by that router on every request. `removeServerName` deleted the router. A connection of
that name that was still open used the freed router on its next request: a segfault in the release build, where
`tests/tls.js` dies, and under ASan `heap-use-after-free` in `HttpContext.h` (routing), freed by `App.h`
`removeServerName`, called from `AppWrapper.h` `uWS_App_removeServerName`. The addon also erased the chain of
`use()` handlers of that router, which those connections still call.

Now the router of a removed name moves into a list of the context (`HttpContextData::removedRouters`), freed with
the app, and the addon keeps its `use()` chain. A connection made under the name keeps that name's routes until it
closes. New connections under the name get the default certificate and routes. `domain()` of the removed name
falls back to the default router. The cost: a router stays until the app goes for each name removed, so an app
that swaps a name's certificate every day keeps one router a day.

## Found, not changed

### uSockets

uSockets is upstream's (`uWebSockets/uSockets`, `86097c4`) and was not changed. Lines are of `src/crypto/openssl.c`.

- **U1: TLS drops input on a write during the hand-over of a full buffer.** `ssl_on_data` decrypts all of a read
  into one 512 KiB buffer. When the buffer fills (lines 287–299), it hands it to uWS and decrypts on. Every TLS
  write sets `ssl_read_input_length = 0` (line 772, and line 822 in shutdown), because it shares the loop's BIO
  state with reading. So if uWS answers requests from that buffer (or writes to any TLS socket meanwhile), the
  rest of the read is dropped. The next read starts in the middle of a record, and the connection breaks
  (`WRONG_VERSION_NUMBER`). A build with prints in `ssl_on_data` showed 2580 bytes of input left before the
  hand-over and 0 after. 100 000 pipelined GETs (3.1 MB) in one write: 897 answers, then the connection closed.
  Any write during a large upload (an early answer, an echo of the body) and a WebSocket pong while a large frame
  came in did the same. uSockets still does it, but uWS does not get there any more: it hands a read over in two
  halves, so the buffer never fills (`splitTlsReads()`, [flow-control.md](flow-control.md)). The 100 000 are all
  answered, as 400 000 over TCP are. A fix: in `ssl_on_data`, keep
  `ssl_read_input`, its length and offset, and `ssl_socket` around the call of line 291, and set them back after
  it (or have the write and shutdown functions set them back instead of zeroing them).
- **U2: a request and the client's `close_notify` in one read is not answered.** `SSL_read` returns
  `SSL_ERROR_ZERO_RETURN`, which lines 245–253 take as an error: the socket is closed without handing over the
  bytes read before it. Node answers such a request. A fix: take `SSL_ERROR_ZERO_RETURN` as `SSL_ERROR_WANT_READ`
  (hand over what was read), and let the `SSL_RECEIVED_SHUTDOWN` check of line 317 close.
- **U3: a paused socket is read on** (`src/loop.c`, lines 355–365). When a read fills the 512 KiB buffer, the loop
  reads the socket again at once, without looking whether the read callback paused it (uWS's `pause()` takes
  readable out of its poll). A client that sends faster than that was read to the end of what it sends: on loopback
  the rest of a 10 MB body, 19 pieces, came into `onData` within 4 ms of `res.pause()` (14 ms over TLS). uWS now ends
  that loop itself, by giving it no socket back ([flow-control.md](flow-control.md)): what still comes is the rest of
  the read. A fix: read again only while the poll still asks for readable. Found with the Express layer (see the last
  section).
- `us_internal_ssl_socket_context_find_server_name_userdata` prints `finding <name>` to stdout (line 539). It runs
  on every `domain()` and `removeServerName`.
- `ssl_on_end` (lines 187–194) closes at once, as `on_end` does over TCP: a client that sends its last request and
  then shuts down its side gets no answer (as noted in http-protocol.md for TCP).

### uWS and the addon

- uWS closes the connection at once after the answer behind which it reads nothing more (`Connection: close`, a
  bad request). If the client's next bytes are already on their way, the kernel answers them with a reset. A client
  that writes once more before it reads then gets `EPIPE` and loses the answer it was sent (RFC 9112 9.6, the TCP
  reset problem). Seen in `tests/tls.js` under load; nothing in it is TLS's own. A fix would close in stages: shut
  down the sending side, read and drop until the client's FIN or a short timeout, then close.
- `domain()` in `App.h` prints `Browsed to SNI: <name>` or `Cannot browse to SNI: <name>` to stdout.
- `addServerName` of a name that is already there, or with a certificate that does not load, makes a router that
  is never freed: uSockets keeps the old `SSL_CTX` and frees the new one (`App.h`, `addServerName`; uSockets
  `openssl.c` lines 558–576). The routers of names never removed are not freed with the app either.
- Over TLS a write is all or nothing: `SSL_write` reports 0 bytes until all of its buffer is written. So
  `getBufferedAmount()` and the offset of `getWriteOffset()` move a whole buffered chunk at a time, and memory
  holds the whole answer being written (see below).

## Memory and endurance

### Pipelining fuzz over TLS

As the TCP fuzz of http-protocol.md, now over TLS: random pipelines on the raw API (`SSLApp`), uWS and uSockets
built with ASan and UBSan (BoringSSL as built). 1–10 requests per connection, mixing answers in the handler,
answers after 0–3 ms, answers in three writes, bodies of 0–3000 random bytes with Content-Length or in random
chunks with extensions and trailers, 200 kB answers, `res.close()`, `end(…, true)`, `Connection: close`, and a
WebSocket upgrade with an echo. One connection in 40 sends 400–1000 GETs behind a 4 MB answer instead. Each
connection's bytes go in up to six pieces with pauses between them. Each piece is cut into TLS records of random
sizes, and the TCP stream is cut again at random places of its own (1 byte to 4 KB, with pauses). About one client
in 16 goes away at a random moment, half of them with `close_notify`. The server checks that a connection's
handlers run in order, each only after the response in front of it has ended. The client checks that every answer
comes, complete and in order, and fails a connection that gets nothing for 4 s.

100 000 connections (5 seeds × 20 000, 40 at a time per seed): 2 520 013 requests sent, 2 382 521 handled,
2 364 253 answers that came complete and in order, 12 303 upgrades (12 275 echoes), 3 067 connections with
400–1000 requests behind a 4 MB answer, 6 363 clients that went away early, 11 256 responses aborted. 0 failures,
no ASan or UBSan report, no leak at exit. The release build: 20 000 connections, 0 failures. On the code before
fix 01, the same fuzz finds 110 stalled connections in 40 000, all with requests behind the 4 MB answer.

### Answers that are not read

A raw API server, release build. 50 connections, each writing its pipelined GETs in one write and reading nothing.
The server's resident memory once it has stopped serving, minus what it had with the 50 connections open and idle:

| requests per connection | answer | TCP: served per connection | TCP: KiB per connection | TLS: served per connection | TLS: KiB per connection |
| --- | --- | --- | --- | --- | --- |
| 1 MB (29 411) | 10 kB | 445 | 223 | 462 | 213 |
| 4 MB (117 647) | 10 kB | 437 | 175 | 427 | 178 |
| 1 MB (28 571) | 300 kB | 9 | 162 | 9 | 371 |
| 4 MB (114 285) | 300 kB | 9 | 143 | 9 | 397 |

Bounded over TLS as over TCP, and not by how much is sent. What was served (2.7–4.6 MB per connection) sits in
the kernel's buffers. With 300 kB answers TLS keeps about 230 KiB more per connection: the whole answer that waits
to be written stays in uWS's buffer, because `SSL_write` takes it all or nothing. Over TCP only the part that the
kernel did not take stays. An idle TLS connection costs about 10 KiB more than a TCP one.

## Cost

The Node 26 addon, release builds (`-O3 -flto`), base against this tree. Server: `SSLApp`,
`res.end('Hello World!')` and `res.end()` of a 100 kB buffer. The load generator of http-protocol.md, over TLS:
16 connections, each sending its batch (1 or 16 pipelined requests) again once all of it is answered. Server and
client each on a reserved physical core. 9 rounds, base and this tree alternating with the order flipped every
round, a fresh server each time, 0.5 s warm-up and 2 s measured. Median [min–max]. Server CPU is the CPU time of
the server process divided by the requests. Instructions are the server's user-space instructions per request.

gcc, TLS:

| scenario | req/s base | req/s now | Δ | server CPU ns/req base | now | Δ | instructions/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 80 258 [70 709–85 436] | 76 266 [74 659–82 172] | −5.0 % | 12 426 [11 586–14 140] | 12 979 [12 168–13 326] | +4.4 % | 12 191 | 12 415 | +1.8 % |
| hello, 16 conns × 16 pipelined | 614 079 [600 100–647 741] | 601 214 [572 473–615 748] | −2.1 % | 1 628 [1 544–1 658] | 1 663 [1 624–1 747] | +2.1 % | 4 969 | 5 069 | +2.0 % |
| 100 kB, 16 conns | 9 649 [9 102–9 815] | 9 553 [9 069–9 797] | −1.0 % | 103 586 [101 370–110 409] | 104 145 [101 546–110 248] | +0.5 % | 260 572 | 260 754 | +0.1 % |

The same runs over plain TCP, for comparison:

| scenario | req/s base | req/s now | Δ | server CPU ns/req base | now | Δ | instructions/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 123 385 [118 039–127 795] | 118 448 [109 867–126 825] | −4.0 % | 8 063 [7 784–8 428] | 8 399 [7 844–9 055] | +4.2 % | 5 068 | 5 225 | +3.1 % |
| hello, 16 conns × 16 pipelined | 831 315 [813 818–858 773] | 804 927 [741 993–820 542] | −3.2 % | 1 195 [1 164–1 222] | 1 242 [1 221–1 341] | +3.9 % | 4 166 | 4 244 | +1.9 % |
| 100 kB, 16 conns | 35 055 [34 227–35 553] | 34 684 [31 493–35 749] | −1.1 % | 28 305 [27 986–29 068] | 28 636 [28 108–31 908] | +1.2 % | 5 377 | 5 547 | +3.2 % |

clang, TLS:

| scenario | req/s base | req/s now | Δ | server CPU ns/req base | now | Δ | instructions/req base | now | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hello, 16 conns | 89 015 [83 819–94 429] | 88 145 [77 830–92 661] | −1.0 % | 11 233 [10 588–11 869] | 11 343 [10 790–12 911] | +1.0 % | 11 388 | 11 458 | +0.6 % |
| hello, 16 conns × 16 pipelined | 726 452 [704 919–760 211] | 697 708 [645 790–728 871] | −4.0 % | 1 376 [1 322–1 418] | 1 433 [1 379–1 548] | +4.1 % | 4 539 | 4 562 | +0.5 % |
| 100 kB, 16 conns | 9 902 [9 654–10 189] | 9 788 [9 553–10 212] | −1.2 % | 100 719 [97 645–103 573] | 102 475 [97 905–104 145] | +1.7 % | 259 229 | 259 266 | 0.0 % |

Over TLS, with both compilers, every req/s and server CPU range of the base overlaps that of this tree: inside the
spread. Instructions vary little between rounds (hello world with gcc: 12 131–12 269 on the base, 12 360–12 449
now), so their differences are real: with gcc +224 per request for hello world, +100 pipelined, +182 for 100 kB;
with clang +70, +23 and +37. Over TCP with gcc it is +157, +78 and +170. That is the cost of the ten items
(http-protocol.md measured +118 and +65 for the two hello rows with gcc on its own runs). Where the 67 more per
request over TLS than over TCP for hello world with gcc go was not found: of our code only the router lookup by
server name is TLS-specific, and it did not change.

Where the time goes over TLS: user-space samples (cpu-clock, 10 kHz) of a raw API server with the same three
routes, release build with symbols, by the library the code was linked from:

| scenario | uWS | uSockets (of which TLS glue) | BoringSSL | libc |
| --- | --- | --- | --- | --- |
| hello, 16 conns | 13.5 % | 11.9 % (4.1 %) | 39.9 % | 33.8 % |
| hello, 16 conns × 16 pipelined | 44.1 % | 12.4 % (3.3 %) | 26.9 % | 15.8 % |
| 100 kB, 16 conns | 3.3 % | 2.5 % (0.7 %) | 85.7 % | 8.5 % |

The uWS share is the parser, the router and the response writer, the same code as over TCP. Nothing of ours on the
TLS path was cheap to remove. Most of the libc share is in code without exported symbols (where `memcpy` and
`memset` are); `malloc` and `free` are 11 % of it: BoringSSL allocates its record buffer for each record and frees
it once empty. The 100 kB answer is AES-GCM (70 % in one function).

## Bun

`bun tls.js` runs what holds on the adapter (`src/bun.js` on `Bun.serve`). Left out, with what Bun does instead:

- Pipelining behind a pending answer: `Bun.serve` closes the connection without an answer when a request comes in
  behind one that is not answered yet (all the cases with a slow answer in front, 1000 behind a large answer, three
  answers of 3 MB pipelined). The WebSocket upgrade behind two pipelined requests is sent alone there.
- A chunked body with a trailer: the trailer is read as the next request, answered 400.
- HTTP/1.2, HTTP/2.0, bare LF, a bad request behind a quick one: 505. HTTP/1.0 keep-alive: closed after any answer.
  A chunked HTTP/1.0 body: 400. `Expect: 100-continue` on HTTP/1.0: a 100 Continue is sent.
- 1000 headers: 431. `OPTIONS *`: 400. `Transfer-Encoding: gzip, CHUNKED`: 400. A host with `<` in an absolute
  URL: taken. Two Host: the first is taken. A folded trailer: the request is answered before the trailers are read.
- A client that goes away during an answer by `tryEnd`: the adapter gives `Bun.serve` the whole answer at once,
  so it is done before the client goes away.
- What needs the client's own records: Bun's TLS client works on the socket itself, so on Bun every case goes one
  way (as Bun's client makes the records), and one record per byte, and a request with `close_notify` or a FIN in
  one read, are left out.
- `getBody()`: on the adapter it gives no body (a body is read by `onData`). The 6 MB bodies are paused there too,
  but that they were is checked on Node only.
- The comparison with `node:https`: on Bun what uWS answers is checked against what it should answer.

Gaps of the adapter over TLS, not covered by the test on Bun:

- No `addServerName`, `removeServerName`, `missingServerName`. `domain()` returns the app itself, so its routes
  apply to all names.
- No `getX509Certificate()`. `ca_file_name` is given to `Bun.serve` as `ca`, but without `requestCert`, so no
  client certificate is asked for.
- `ssl_prefer_low_memory_usage` is ignored.

## Not verified

- macOS, Windows and arm64; uSockets built with OpenSSL in place of BoringSSL.
- Session resumption, ALPN, a client certificate that is required (not only asked for), TLS 1.2 beyond the one run
  of the test.
- The cost over TCP and the profile with clang (the profile is of a gcc build).

## In CI

`.github/workflows/build.yml` runs `node tls.js` behind the other tests. On Linux it takes about 90 s, mostly the
6 MB and 7 MB transfers under three ways of sending. It has not run on macOS or Windows yet.

## The Express layer over TLS

The Express layer serves an application from a uWS app that the caller made, so
`app.listen(express.SSLApp({ key_file_name, cert_file_name }), port)` is the layer over TLS. It was checked with the
205 programs of the differential harness, with large transfers and clients that misbehave, and for its cost. Two gaps
of the layer were filled: `req.socket` over TLS has `getPeerCertificate()` and `authorized`, and its `timeout` is 0 as
on a TLS socket of Node. What else differs is uSockets', Node's, or the design of `app.listen(uwsApp)`.

### The 205 programs over TLS

`node tests/express/compat/run.js --tls` runs each program over TLS without changing it. `t.listen()` serves the
reference (Express 5 on Node) on `https.createServer({ key, cert }, app)` and the target on
`app.listen(express.SSLApp({ key_file_name, cert_file_name }), ...)`, both with the certificate of `a.test` from
`tests/tls/`. The harness's client speaks TLS to such a server (node:tls, without checking the certificate) and
half-closes with `close_notify`. An entry of `known.js` with `tls: true` holds only over TLS, one with `tls: false`
only without.

The reference against itself (`--target express --tls`) gives 205 of 205 on Node 22, 24 and 26. The package, as the
programs that behave the same plus those that behave the same only as `known.js` says:

| engine | plain HTTP | over TLS |
| --- | --- | --- |
| Node 26 | 194 + 11 | 189 + 16 |
| Node 24 | 194 + 11 | 189 + 16 |
| Node 22 | 191 + 14 | 189 + 16 |
| Bun 1.4.5 | 155 + 50 | 154 + 51 |

Plain HTTP is as before. Three entries now say `tls: false`: the one on `close()` of the layer's own app (over TLS
the app is the caller's, item 1 below), and two of Node 22, whose node:https finishes a response as the later
versions do (item 3).

Over TLS six entries show (`tls: true`), in four items:

1. `close()` closes no connection, and `closeIdleConnections()` and `closeAllConnections()` close none either
   (api/shutdown-keepalive, api/close-all-connections). The application is served from the `SSLApp` given to
   `app.listen()`, which stays the caller's: `close()` closes the listen socket of `listen()` and nothing else. The
   reference closes the idle connections at `close()`, and all of them at `closeAllConnections()`. To close the
   connections, the caller closes its app (`uws.close()`). Under Bun `close()` does close the idle connections (the
   adapter stops its `Bun.serve`); `closeAllConnections()` does not.
2. A request that comes in the same read as the client's `close_notify` is not answered
   (patterns/client-half-close): U2. Bun answers it.
3. node:https finishes a response (`'finish'`, the callback of `end()`) once its TLS socket has written it out, a
   turn of the loop later than node:http over TCP. The layer finishes it as over TCP. So the `'error'` of a second
   `end()` comes before the callback of the first on the reference and after it on the target (patterns/end-twice),
   and the request's `'close'` comes before the response's `'finish'` on the reference and after it on the target
   (patterns/events-order).
4. `server.maxRequestsPerSocket` is 0, as on `http.Server`; `https.Server` leaves it undefined, which means no limit
   too (api/server-properties).

None of them is a defect of the layer: the first is the design of `app.listen(uwsApp)`, the second is uSockets', and
the others are where Node's TLS server differs from its TCP one, where the layer keeps to node:http. A fifth,
`req.socket.timeout`, was the layer's: undefined until `setTimeout()`, as on node:http's socket, where a TLS socket of
Node has 0 after its handshake (patterns/socket-properties). It is 0 now (see "`req.socket` over TLS").

Two programs differed at first only in when bytes came: a body written in two writes came to the target in one
`'data'` and to the reference in two (patterns/events-order, and `req.complete` in patterns/req-readable-flags). Raw
uWS does the same. node:https sends its two TLS 1.3 session tickets right after the handshake, uWS sends them with
its first answer. With Nagle's algorithm a client's second write waits until the first is acknowledged: by
node:https at once (the ACK comes with the tickets), by uWS with the delayed ACK, up to 40 ms later. Over TLS the
harness's client writes without Nagle's algorithm (`setNoDelay`), as HTTP clients do (Node's client and curl set
`TCP_NODELAY`), and the difference is gone. A client that keeps Nagle's algorithm and writes a request in two pieces
waits up to 40 ms longer for its answer from uWS than from node:https.

### Large transfers and clients that misbehave

The release build on Node 26, the server in a process of its own, the clients in another, on loopback. The growth of
the server's resident memory 3 s after the clients started. Downloads: the client reads the first bytes and then
nothing. Uploads of 100 MB: the client sends as fast as TCP lets it, and the application reads 1 MB a second of each
(`req.pause()` after each piece, `req.resume()` when its time has come). "Stopped": the server was killed at that
size.

| case | layer, TCP | layer, TLS | Express, node:http | Express, node:https |
| --- | --- | --- | --- | --- |
| `res.sendFile()` of 100 MB, 1 client | 6.9 MB | 4.3 MB | 6.9 MB | 3.7 MB |
| the same, 100 clients, per client | 912 KB | 794 KB | 841 KB | 545 KB |
| a stream written in 64 KiB pieces, 1 client | 176 KB | 348 KB | 284 KB | 376 KB |
| the same, 100 clients, per client | 52 KB | 122 KB | 82 KB | 240 KB |
| `res.end()` of a `Buffer` of 100 MB, 1 client | 99 MB | 102 MB | 0 | 102 MB |
| the same, 100 clients | over 6 GB, stopped | over 6 GB, stopped | 9 KB per client | over 6 GB, stopped |
| an upload of 100 MB read at 1 MB/s, 1 client | 4 MB | 4 MB | 3 MB | 2 MB |
| the same, 100 clients | 123 MB | 126 MB | 77 MB | 56 MB |

- An answer written in pieces is bounded over TLS as over TCP, and not by its size: the layer writes a piece once uWS
  has taken the one before. With the stream, a client that does not read costs about 70 KB more over TLS than over
  TCP: the piece that waits stays whole in uWS's buffer (a TLS write is all or nothing, see "uWS and the addon").
- An answer given whole (`res.end(buffer)`, `res.send(buffer)`) is copied: what the kernel does not take stays in
  uWS's buffer, over TCP as over TLS, so a client that does not read keeps a copy of the answer. node:https does the
  same (it encrypts all of it at once), node:http keeps a reference to the application's buffer. Over TLS the layer
  is as node:https.
- An upload comes in as fast as the application reads it, over TCP as over TLS. The layer pauses uWS when the request
  holds more than its high-water mark, and one read of 512 KiB waits at most: 132 MB for 100 clients at any time in
  8 s, with no timer more than 35 ms late. Before [flow-control.md](flow-control.md) uSockets read on (U3) and the
  upload was taken whole: 103 MB for one client and over 5 GB for 100, and a timer ran 4 to 6 s late.
- An upload that the application answers while it comes in arrives whole: `req.pipe(res)` of 64 MB, 1800 of 1800 over
  TCP and 180 of 180 over TLS ([flow-control.md](flow-control.md)), as with Express on node:http and node:https. Before,
  every connection over TLS closed after 200–800 KB of the echo of 1 MB to 20 MB (U1), and over TCP it failed now and
  then (2 of 5 at 20 MB).

Clients that go away: 500 clients, 100 at a time, that leave a `res.sendFile()` of 100 MB or a stream after 256 KiB,
or an upload after 1 MB. No file stays open (20 descriptors before and after), and the server answers after it.
Its memory grew by 5–74 MB after the downloads (Express: 16–62 MB) and by 80–200 MB after the uploads (Express:
60–80 MB), over TCP as over TLS. Of that, the layer's copies of the bodies (55 MB of external memory) went at the
next collection (2 MB after it). The programs on clients that go away (patterns/abort-download, abort-upload,
abort-upload-json, abort-before-response, abort-during-pipeline) and on timeouts (patterns/timeouts,
api/server-close) are the same over TLS as over TCP.

`server.maxConnections`: as node:https. A connection over the limit is closed when it opens, before its handshake
(the client gets `ECONNRESET`); one that comes after a connection closed is served. Under Bun `maxConnections` does
nothing (the adapter has no `filter()`), over TCP as over TLS.

### `req.socket` over TLS

`req.socket.encrypted` is `true`, so `req.protocol` is `'https'` and `req.secure` is `true`. New: the `req.socket` of
a request over TLS is a `TLSSocket` of the layer (`src/express/http.js`): its `timeout` is 0 until `setTimeout()`, as
on a TLS socket of Node, and it has `authorized` and `getPeerCertificate()`, from `res.getX509Certificate()` of the
addon. uWS asks for a client certificate when the `SSLApp` has a `ca_file_name`,
fails the handshake when one comes that the CA did not sign, and lets a client without one in:

| the client | node:https (`requestCert`, `rejectUnauthorized: false`) | the layer |
| --- | --- | --- |
| a certificate of the CA | `authorized` true, the certificate | the same; the same fields (`toLegacyObject()`) |
| none | `authorized` false, `authorizationError` `UNABLE_TO_GET_ISSUER_CERT`, `{}` | `authorized` false, `{}` |
| one the CA did not sign | `authorized` false, `authorizationError` `DEPTH_ZERO_SELF_SIGNED_CERT`, the certificate | no connection |

The certificate is read while uWS has the response, as the remote address is: asked for the first time after the
response ended, it is `{}`. Not given: the chain (`getPeerCertificate(true)` has no `issuerCertificate`),
`authorizationError`, `getProtocol()`, `getCipher()`, `alpnProtocol`, `servername`, sessions and tickets. An
application finds them undefined, and calling one of the methods throws a `TypeError`. On a plain `App`, `req.socket`
has neither, as in Node. Under Bun `authorized` is false and `getPeerCertificate()` is `{}`: the adapter asks for no
client certificate. `tests/express/uws-app.js` tests it, with and without a client certificate and on an `App`.
`docs/index.d.ts` types `encrypted`, `authorized` and `getPeerCertificate()` on `express.Socket`, as optional members
(undefined over TCP), the certificate as `tls.PeerCertificate` (`tests/types/extensions/tls-socket.ts`).

### Cost

The harness of `benchmark/express` with its method (100 keep-alive connections, 7 rounds of 1 s warm-up and 3 s
measured, the arms interleaved, server and generator on reserved cores; median and min–max), run with a copy that
serves each subject over TLS as well, in the same piece as over TCP: `uws` on `SSLApp`, `uws-express` on
`app.listen(SSLApp)`, Express on `https.createServer`, and the generator built with uSockets' TLS. Node 26, release
build. CPU is the server's user and system time per request, instructions its user-space instructions per request.

| scenario | subject | CPU µs/req, TCP | CPU µs/req, TLS | Δ | instructions/req, TCP | TLS | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| text | uws | 9.75 (9.50–9.98) | 12.97 (12.87–13.58) | +3.22 | 6 948 | 14 613 | +7 665 |
| text | uws-express | 26.49 (24.44–27.13) | 35.61 (35.00–36.33) | +9.12 | 35 613 | 42 376 | +6 763 |
| text | Express, node:http(s) | 77.87 (76.60–80.91) | 109.35 (105.72–111.27) | +31.48 | 119 515 | 173 690 | +54 175 |
| json | uws | 9.63 (9.56–9.79) | 15.50 (15.12–16.54) | +5.87 | 8 835 | 16 802 | +7 967 |
| json | uws-express | 28.04 (27.05–28.66) | 35.74 (34.78–37.16) | +7.70 | 39 072 | 47 193 | +8 121 |
| json | Express, node:http(s) | 82.02 (80.96–89.49) | 111.21 (108.37–116.37) | +29.19 | 126 136 | 181 786 | +55 650 |

Every TLS range is apart from the TCP one. Requests per second, the server on one core: the layer 37 247 → 27 916
(text, −25 %) and 35 657 → 27 978 (json, −22 %), raw uWS −25 % and −38 %, Express −29 % and −26 %.

- In instructions TLS costs the layer what it costs raw uWS: +6 763 and +8 121 per request against +7 665 and
  +7 967 (the layer's own count varies by about 2 000 between rounds). The TLS work is uSockets' and BoringSSL's;
  the layer does nothing of its own over TLS. node:https adds about 55 000.
- In CPU time TLS adds more to the layer (+9.1 and +7.7 µs) than to raw uWS (+3.2 and +5.9 µs), in user time (+7.2
  and +6.4 µs against +2.9 and +4.3 µs) for about as many instructions: the same TLS code runs slower beside the
  layer's JavaScript. Caches are the likely reason; it was not measured.
- Over TLS the layer takes a third of the CPU per request of Express on node:https (35.6 against 109.4 µs for text,
  35.7 against 111.2 µs for json), as over TCP (26.5 against 77.9, 28.0 against 82.0).

### Bun

What the adapter does differently over TLS, besides what "Bun" above lists:

- The 205 programs: 154 + 51 over TLS against 155 + 50 over TCP, with the adapter of the fourth round of `bun-parity.md`
  (135 + 70 against 136 + 69 with the adapter before it). The one is api/close-all-connections (item 1).
  patterns/client-half-close is answered: Bun has no U2.
- `close()` of a server on a given `SSLApp` closes the idle connections; `closeAllConnections()` closes none.
- `maxConnections` does nothing, over TCP as over TLS.
- No client certificate: `req.socket.authorized` is false and `getPeerCertificate()` is `{}`.
- `Bun.serve` reads further ahead of a paused body, over TLS the most. Of 100 MB read at 1 MB/s the server held 8 to
  9 MB at most over TCP and 10 to 18 MB over TLS; of 100 such uploads 314 to 353 MB and 487 to 644 MB (8 s, three
  runs).

### Left

- U1 and U3 are uSockets' and were not changed. uWS does not run into them any more
  ([flow-control.md](flow-control.md)).
- An answer given whole keeps a copy per client that does not read, over TCP too (node:http keeps none). A piece
  at a time (a stream, `res.sendFile()`) keeps it bounded.
- Not run: macOS, Windows and arm64; client certificates under a server name with a `ca_file_name` of its own;
  `getPeerCertificate()` asked for after the response ended.
- Why the TLS code runs slower beside the layer was not measured.
