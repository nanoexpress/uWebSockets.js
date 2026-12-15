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
read is not answered.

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

On Node 22, 24 and 26: `tls: 415 checked, 175 byte for byte as node:https, 19 cases different on purpose (×3 ways
to send), known defects of uSockets shown: U2 U1, …, 0 failed`, in about 75 s. The 19 cases are those that
`protocol.js` marks, for the same reasons. U1 and U2 are checked to still be there. When uSockets fixes one, the
test says so on stderr and does not fail. On Bun: 79 checked, 31 cases left out with what Bun does instead (see
"Bun"), in about 15 s. It also passed once with TLS 1.2 only (the rest ran on TLS 1.3), under ASan and UBSan, and
built with clang.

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
  Over TCP, 200 000 are all answered (and 400 000 hit the 8 MiB bound of item 02, as designed). The same path is
  taken by any write during a large upload (an early answer, an echo of the body) and by a WebSocket pong while a
  large frame comes in. A fix: in `ssl_on_data`, keep
  `ssl_read_input`, its length and offset, and `ssl_socket` around the call of line 291, and set them back after
  it (or have the write and shutdown functions set them back instead of zeroing them).
- **U2: a request and the client's `close_notify` in one read is not answered.** `SSL_read` returns
  `SSL_ERROR_ZERO_RETURN`, which lines 245–253 take as an error: the socket is closed without handing over the
  bytes read before it. Node answers such a request. A fix: take `SSL_ERROR_ZERO_RETURN` as `SSL_ERROR_WANT_READ`
  (hand over what was read), and let the `SSL_RECEIVED_SHUTDOWN` check of line 317 close.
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
- HTTP/1.0 without Host, an empty Host, a Host with spaces: 404 when the app has routes besides `any('/*')`. The
  adapter makes a URL from Host and finds no route without one. A gap of the adapter.
- A client that goes away during an answer by `tryEnd`: the adapter gives `Bun.serve` the whole answer at once,
  so it is done before the client goes away.
- What needs the client's own records: Bun's TLS client works on the socket itself, so on Bun every case goes one
  way (as Bun's client makes the records), and one record per byte, and a request with `close_notify` or a FIN in
  one read, are left out.
- `getBody()`: on the adapter it gives no body (a body is read by `onData`). `res.pause()` and `res.resume()` do
  nothing there, so the count of paused bodies is not checked.
- The comparison with `node:https`: on Bun what uWS answers is checked against what it should answer.

Gaps of the adapter over TLS, not covered by the test on Bun:

- No `addServerName`, `removeServerName`, `missingServerName`. `domain()` returns the app itself, so its routes
  apply to all names.
- No `getX509Certificate()`. `ca_file_name` is given to `Bun.serve` as `ca`, but without `requestCert`, so no
  client certificate is asked for.
- `ssl_ciphers` and `ssl_prefer_low_memory_usage` are ignored.

## Not verified

- The Express layer over TLS (another task).
- macOS, Windows and arm64; uSockets built with OpenSSL in place of BoringSSL.
- Session resumption, ALPN, a client certificate that is required (not only asked for), TLS 1.2 beyond the one run
  of the test.
- The cost over TCP and the profile with clang (the profile is of a gcc build).

## In CI

`.github/workflows/build.yml` runs `node tls.js` behind the other tests. On Linux it takes about 75 s, mostly the
6 MB and 7 MB transfers under three ways of sending. It has not run on macOS or Windows yet.
