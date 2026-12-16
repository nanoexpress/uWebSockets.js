# Flow control: the body of a request can be held back while the response goes out

`app.post('/', (req, res) => req.pipe(res))` on the Express layer, and a client that uploads 64 MB: now and then the
server closed the connection after 19–24 MB. Express on `node:http` echoes any size at any speed. The layer gave up
because the core could not do what it needed. `res.pause()` stopped the response together with the body, a write that
did not go out whole took the pause back, and a client that sends fast enough was read in spite of it. Over TLS such
an echo broke nearly always, for a reason of its own.

Now `pause()` stops the reading and nothing else. It holds until `resume()` or the end of the response, also against a
client that sends as fast as it can, and over TLS. The layer uses it whenever a body is read too slowly, so that at
most one read of the socket (512 KiB) waits in memory.

An upload that is answered before it has come, as in `req.pipe(file); res.status(202).end()`, was lost: the file was
empty. Now it comes whole, and is held back as any other (see "After the response").

The change is in the core (`AsyncSocket.h`, `AsyncSocketData.h`, `HttpContext.h`, `HttpResponse.h` and one line of
`WebSocketContext.h`), in the addon (`HttpRequestWrapper.h`), in `src/express/http.js` and in `docs/index.d.ts`, with a
new `tests/flow.js`. uSockets is not changed. "The base" in this text is the tree before it (`c1aa8cc5`, submodule
`1ebb4ea`). Machine: Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads), Linux 6.12, shared and loaded. gcc 14.2
and clang 18. Node 22.23, 24.23 and 26.15; Bun 1.4.5.

## What was wrong

| | where | on the base | now |
| --- | --- | --- | --- |
| 1. A pause stopped the response | `AsyncSocket.h`, `throttle_helper` | It polled the socket for nothing, so what the response waited to send was not sent. `resume()` took what to poll for from a table that all sockets of the thread shared: what the last one paused had | The socket is polled for writable as long as something waits. The state is the socket's own |
| 2. A write ended the pause | uSockets, `us_socket_write` | After a write that does not go out whole uSockets polls for readable and writable | Readable is taken back after each write while reading is stopped |
| 3. A fast client was read through it | uSockets, `read_more` in `loop.c` | A read that fills the buffer of 512 KiB is followed by the next, whatever is polled for. Up to 120 of 128 MB came after `pause()`, and no timer ran until then | Our handler gives uSockets no socket back, which ends its loop |
| 4. The layer did not pause an echo | `src/express/http.js`, `onBody` | Because of 1, not while the response waited. The body piled up, and at 16 MB the request was destroyed as if the client had gone | Paused like any other |
| 5. TLS forgot input | uSockets, `openssl.c` (U1 of [tls.md](tls.md)) | Any write while a full buffer of text was handed over made it drop the rest of the read, and the connection broke | A long read is given to it in two parts, which never fill the buffer |
| 6. Timeouts | `HttpContext.h`, `HttpResponse.h` | A body held back for 10 s lost its connection. So did a request that was still worked on 10 s after its whole body and a `resume()` | See "Timeouts" |
| 7. What `write()` had left over | `HttpContext.h`, the writable event | It was sent only when there was no handler of `onWritable`, or after one that wrote more: 8 MB in one `write()`, with a handler that has nothing to add, stalled after 2.6 MB | It is sent first, and `onWritable` is called once nothing waits |
| 8. A crash | `AsyncSocket.h` | `pause()` or `resume()` of a connection that is closing, as in a handler of `filter()`, ended the process (`uv_poll_start: Assertion '!uv__is_closing(handle)' failed`) | Does nothing |

How often it showed: an echo of 64 MB through the layer, 200 rounds each on Node 26, 24 and 22.

| the client | on the base, not whole | now |
| --- | --- | --- |
| in the thread of the server, reads from the start | 0, 1, 0 of 200 (3 of 20 in the first report) | 0 |
| in the thread of the server, begins to read after 100 ms | 200, 200, 200 | 0 |
| in a thread of its own | 191, 192, 187 | 0 |
| over TLS, any of them (60 rounds each, Node 26) | 6 of 6 tried | 0 |

With `res.setHeader('content-length', …)` in front of `req.pipe(res)`, 47 of 100 echoes of 20 MB ended in `ECONNRESET`
on the base, none now.

## The core

Two things stop the reading of a socket: `pause()`, and more than 16 KiB of pipelined requests held behind one that is
not done (item 02 of [http-protocol.md](http-protocol.md)). Each is a bit of `AsyncSocketData::readingStoppedBy`, and
the socket is read again when both are gone. So `resume()` does not read a connection whose held requests are too many,
and requests that go on do not end a pause.

- `changePoll()` is the one place that says what to poll for. While reading is stopped it leaves readable out.
- `writeToSocket()` is the one place that writes to the socket. After it, while reading is stopped, readable is taken
  back. (A response sent from a file has a write of its own in `sendMoreOfFile()`, with the same line behind it.)
- `afterRead()` gives uSockets no socket back when a read filled its buffer and reading was stopped meanwhile. Its loop
  goes on only with a socket, and after the loop nothing uses it. Then timers and other connections get their turn.
  Held requests gain by it too. A client that wrote 400 000 GETs at once and read nothing for 2 s was read until 8 MiB
  were held, and lost its connection after about 1500 answers (3 of 3). Now it gets all 400 000 (3 of 3).
- The end of the response ends the pause (`markDone()`). Nobody can call `resume()` then: the response is gone for the
  program. What is left of the body is read and dropped, or goes to `onData` (which can have it held back again, see
  "After the response"), and then the next request is served. On the base such a connection stayed unread until its
  timeout closed it. An upgrade to a WebSocket is such an end too.
- The writable event sends what the core holds before it calls `onWritable`, and does not look at what that returns:
  after a write that failed it comes again anyway. The documentation asked for `true` or `false`, and a handler that
  returned nothing, after ending the response, kept the next pipelined request waiting for ever.

### Over TLS

There the TLS layer of uSockets (`ssl_on_data` in `openssl.c`) is between the loop and our handler. It decrypts a read
into a buffer as long as the longest read, hands the text over when that is full or the read is used up, and always
returns the socket. Two things follow: our handler cannot end the loop, and defect 5. A full buffer is handed over with
the rest of the read not decrypted yet, and every TLS write, to any socket, sets the length of that rest to 0.

So `splitTlsReads()` puts a function of ours in front of `ssl_on_data`. It passes a read on in two parts, up to 256 KiB
and the rest, and then returns no socket if reading was stopped. The text of half a read, with what was left of a record
before it, is about 272 KiB at most: the buffer never fills, so nothing is ever left when our handlers write. Contexts of
WebSockets get the same function, since `ws.send()` in a handler of messages broke the connection in the same way.

Between the two parts anything can have happened to the socket:

- It was closed: the second part is dropped.
- It was shut down: `ssl_on_data` itself drops what comes after that.
- It was upgraded to a WebSocket: `ssl_on_data` looks up the context of the socket at each call, so the second part goes
  to the handler of WebSockets.
- It was paused: the second part is handed over all the same. Kept back, it would need a copy for each such socket and a
  way to go on with it after `resume()`, the end of the response, held requests and an upgrade. All of that would save
  256 KiB that are in memory already, and over TCP a program has to expect the rest of a read after `pause()` as well.

What it stands on is not promised by uSockets: that `ssl_on_data`, which is in none of its headers, is all that it calls
with a read; that all text is handled when it returns; and that the loop stops when it gets no socket back. The source
of uSockets is the submodule's, unchanged (`86097c4`). If an update renames the function, a C++ program does not link,
and the addon ends the process at the first read over TLS with `symbol lookup error: … undefined symbol: ssl_on_data`.
If one of the other two changes, `tests/tls.js` (a flood of requests, a burst of messages, reads whose first half closes,
shuts down or upgrades) and `tests/flow.js` (what comes after `pause()`) fail. The C++ of a program with TLS is now
compiled with `LIBUS_USE_OPENSSL`, as the C of uSockets always was; the addon was already, and `build.c` of the
submodule now does it.

## The layer

`onBody()` pauses uWS when the readable side of the request is full, and `_read()` resumes it, as on the base, but now
also while the response waits to be sent. `resumeUws()`, which called `pause()` and `resume()` to get the shared table
right, is gone. `req.socket.pause()` and the reader of the body pause independently of each other, as before.

The bound of 16 MB, at which the request is destroyed, stays in one place: under Bun, once the response is out, where
nothing holds a body back (see "After the response").

A request whose whole body is in is read again although nobody took the body yet: else nobody would see the client leave.

## After the response

A program may answer an upload before it has come: `req.pipe(file); res.status(202).end()` accepts it early. Node
drops the rest of a body at the `'finish'` of the response, a tick after the handler, and only when nobody reads it
(`resOnFinish` in `_http_server.js`). The layer looked at it when the handler returned. A response that had ended by
then ended the stream of the request with what had come of the body, which was nothing, and said that this was all: 0
bytes and `'end'`, at any size, on the addon and on Bun. A response that ended later left the body to its reader, but
nothing could hold it back: once 16 MB waited for a reader slower than the client, the request was destroyed as if the
client had gone.

Now the core can hold a body back after the response as well, until its last part has come, and the layer takes the
body whenever the handler has touched the stream of the request: a listener, `pipe()`, `for await`, a body parser, also
when it was attached after `res.end()` in the same tick. A handler that did not touch it costs nothing: the core reads
the rest and drops it, as before.

- **`req.onData(handler)`** is new in the addon. `res` is of no use once the response has ended, but `req` is until the
  handler returns. So the body can be asked for there, and what the call returns, an object with `pause()` and
  `resume()`, stays valid until the last part has come or the connection is gone. `res.onData()` is as it was, and the
  last of the two calls counts.
- **60 seconds.** A body that is paused after the response would keep its connection for ever when the reader stops for
  good, because a connection that is not read does not tell that the client has left. Before the response that is the
  program's business; after it nobody else would close it. 60 s are enough to work through one read (512 KiB) at 10 kB
  a second, and each `resume()` starts anew. Express closes such a connection 5 to 6 s after the response, when nothing
  moves on it.
- **The next request** on the connection waits for the end of the body, which ends the pause if the reader did not.

Compared with Express 5.3.0 on `node:http`: four ways to answer early with 100 bytes, 100 kB and 8 MB, with a
Content-Length and chunked, and 27 handlers with three sizes. Every body that Express delivers comes here, too. A
reader that is attached once the handler has returned, after the response, is too late: it finds the stream ended and
empty. So it is with Express, but for one in `process.nextTick()`, which gets what has come by then (1000 bytes whole,
65 kB of 8 MB). What else differs is older than this: `req.destroy()` and a failed `pipeline()` after the response do
not close the connection, and `'end'` may come a tick earlier or later. 64 MB into a sink that is slower than the
client, all after the answer, arrive whole with one read waiting at most.

Under Bun, `Bun.serve` gives nothing more of a body once its response is complete, at any size. So the layer holds the
end of the response back until the body is there, where the adapter reads the whole body anyway: up to 1 MB with a
Content-Length, when the handler touched the stream. The client then gets its answer after its upload, not before it.
A longer or a chunked body is lost there after an early answer: its stream stays open, without an `'end'` that would
say that it was all (marked in `known.js`).

| instructions per request, Node 26 | before | now | |
| --- | --- | --- | --- |
| GET of a text, the layer | 21 323 (21 293–21 357) | 21 331 (21 292–21 344) | 0.0 % |
| POST of JSON, the layer | 52 508 (52 316–53 379) | 52 513 (52 249–53 488) | 0.0 % |
| POST of JSON that is answered and not read | 19 849 (19 731–20 186) | 19 787 (19 767–19 854) | −0.3 % |
| the same, read as a stream, then answered | 38 698 (38 480–39 894) | 39 346 (39 221–39 422) | +1.7 % |
| the same, answered, then read | 29 424 (no body came) | 37 608 (37 484–38 113) | |
| raw API, `res.onData()` | 12 167 (12 150–12 178) | 12 191 (12 166–12 209) | +0.2 % |
| raw API, `req.onData()` against `res.onData()` | 12 167 (12 159–12 174) | 12 692 (12 683–12 704) | +4.3 % |

The object that holds a body back costs 500 to 650 instructions, for a request whose body is read as a stream. It is
made whenever the stream is read, since nobody knows in the handler when the response will end. The cycles per request
are the same on the layer: 24.4 and 24.5 thousand for a text, 81.9 and 80.8 thousand for a POST of JSON (median of 16
and 24 processes each). The raw POST took 6 % more cycles in this build, at the same number of instructions, and none
more with the functions of both builds aligned to 64 bytes: that is where the linker put the code, and is dealt anew
with every build.

## What `pause()` and `resume()` do, against the base

| | on the base | now |
| --- | --- | --- |
| The response while paused | not sent | sent, with `tryEnd()`, `write()` and `onWritable` |
| A write that fails, `cork()` | ends the pause | changes nothing |
| More data on its way | all of it, from a fast client | the rest of one read: up to 512 KiB over TCP (one read more when paused in `onWritable`), up to 256 KiB over TLS |
| `resume()` without `pause()` | could take the events of another socket, started 10 s | does nothing |
| `resume()` with held requests | read them | reads once they have gone on |
| The end of the response | connection unread, closed after 10 s | ends the pause |
| A body after the response | cannot be held back | `req.onData()` returns what holds it back, for 60 s at a time |
| A closing connection | could end the process | does nothing |

A program that never pauses gets the same bytes. Three things differ for it: what defect 7 and the return value of
`onWritable` describe; the last part of a body no longer stops the timeout of a response that the client has to take; and
over TLS a body, or a WebSocket's frames, reach the core in pieces of up to 272 KiB, not 512 KiB (128 MB to a busy
handler: 259 pieces of 512 KiB before, 515 of 256 KiB now). Over TCP the pieces are as before.

### Timeouts

A connection has 10 s (8 to 12 in fact, as the timer has ticks of 4 s) to send more of a body or to take more of a
response. Since [timeouts.md](timeouts.md) that is the default of `app.setTimeouts()`, and on the Express layer the limits
are those of `node:http`: there neither of the two has one of its own.

- While paused there is none for the body: it is the program that makes the client wait. On the base a body that was held
  back for 13.5 s lost its connection after 10.8 s.
- A response that waits for the client keeps its 10 s through a pause. So an upload whose client stops taking the echo
  does not stay for ever: it is closed as any client that does not read.
- `resume()` starts the 10 s again when more of the body has to come or the response is done. Not when the whole body is
  there and the program still works on its answer: that has no limit, as without a pause.

What stays for ever is a request that the program pauses and then never resumes, answers or closes, also when its client
leaves: that is noticed at the next write, or after `resume()`. It was so on the base, and uWS has no timeout for a
program that does not answer.

## What waits in memory

Uploads of 100 MB, read by the application at 1 MB/s (`for await` with a pause after each chunk), for 8 s. The growth of
the server's resident memory, and what waited in the requests:

| clients | Express on `node:http`, `node:https` | the base | now |
| --- | --- | --- | --- |
| 1 | 3–5 MB | 102–103 MB (99.7 waiting) | 8 MB (0.5 waiting) |
| 20 | 38–40 MB | 1737–1883 MB, no timer ran for 1.8 s | 86–88 MB (10 waiting) |
| 100 | 84–85 MB | not run (over 5 GB, and no timer for 4.3 s, in the first report) | 197–201 MB (50 waiting) |
| 1 over TLS | 8 MB | not run (102 MB in the first report) | 10 MB (0.5 waiting) |
| 20 over TLS | 41 MB | not run | 76 MB (10 waiting) |
| 100 over TLS | 99–101 MB | not run (over 5 GB in the first report) | 150–151 MB (50 waiting) |

The bound is one read of 512 KiB for each request, where Node reads 64 KiB at a time.

Eleven ways to move a body of 64 MB through the layer (echo, slow writable, `pipeline()`, slow `for await`, a proxy to
another server and back, `req.socket.pause()`, `req.pause()` for each chunk, `readable`, to a file, an answer before the
body, reading after the answer), for a client that reads from the start, after 100 ms, and in a thread of its own:

| | whole | most that waited | peak resident memory |
| --- | --- | --- | --- |
| TCP, now | 132 of 132 | 0.50 MB | 226 MB |
| TCP, Express on `node:http` | all | 0.12 MB | 201 MB |
| TLS, base | 78 of 132 | 63.9 MB | 259 MB |
| TLS, now | 132 of 132 | 0.50 MB | 194 MB |
| TLS, Express on `node:https` | 132 of 132 | 0.13 MB | 220 MB |

What came to `onData` after a `pause()`, 8 uploads of 128 MB from another thread each: 5 to 120 MB over TCP and 1.5 to
120 MB over TLS on the base; now nothing over TCP, and nothing or 0.25 MB over TLS.

A known cost that is not this change's: an answer given whole (`res.end(buffer)`) is copied into uWS's buffer for each
client that does not take it. 100 such clients of a 100 MB answer cost over 6 GB in the first report, where `node:http`
keeps a reference to the one buffer of the program.

## Speed

Old against new core, interleaved, server and client each on a physical core of its own, at least 9 rounds. Median
(lowest–highest). Instructions are those of the server in user space per request.

| | instructions, base | now | | requests/s, base | now |
| --- | --- | --- | --- | --- | --- |
| hello world, raw API | 5617 (5616–5643) | 5637 (5636–5658) | +0.3 % | 108 987 (93 684–114 581) | 105 358 (98 626–115 942) |
| the same, 16 pipelined | 4574 (4573–4574) | 4581 (4580–4581) | +0.2 % | 748 828 | 734 164 (both 601 000–775 000) |
| POST of 100 bytes, raw API | 10 954 (10 903–11 041) | 10 982 (10 952–11 529) | +0.3 % | 78 801 (68 807–84 515) | 78 913 (73 699–84 290) |
| POST of JSON, the layer | 56 799 (56 455–57 200) | 56 963 (56 354–57 141) | +0.3 % | 20 426 (18 736–21 103) | 20 721 (19 056–22 072) |
| hello world over TLS | 13 563 (13 447–13 589) | 13 590 (13 524–13 625) | +0.2 % | 39 723 (34 701–42 097) | 38 172 (36 465–44 217) |
| upload of 10 MB over TCP | 633 k (451–800 k) | 627 k (507–810 k) | noise | 420 (396–485) | 423 (377–464) |
| upload of 10 MB over TLS | 29.14 M (29.13–29.15) | 29.28 M (29.24–29.32) | +0.5 % | 95.9 (93.2–97.7) | 96.2 (94.9–98.3) |
| WebSocket echo of 100 bytes over TLS | 13 601 (13 564–13 640) | 13 645 (13 534–13 667) | +0.3 % | 37 489 (35 308–40 966) | 37 400 (34 586–41 433) |
| WebSocket echo of 1 MB over TLS | 5.94 M (5.89–5.95) | 5.70 M (5.62–5.71) | −4.1 % | 483 (404–491) | 481 (478–498) |

A request that never pauses pays for a few bits that are tested: after a read, after a write and where the poll changes.
That is 7 instructions for a pipelined request, 20 to 30 for one that is not, and about 160 for a POST of JSON on the
layer. In requests per second and in CPU time it is inside the spread everywhere, also for the 10 MB over TLS (6.79
against 6.92 ms of user time, ranges overlap).

| 64 MB through the layer, 54 rounds (Express 30) | whole | MB/s | peak memory above idle |
| --- | --- | --- | --- |
| echo, base | 33 | 782 (654–1243) | 105 (67–152) MB |
| echo, now | 54 | 825 (658–1546) | 120 (66–132) MB |
| echo, Express on `node:http` | 30 of 30 | 540 (318–736) | 77 (74–79) MB |
| to a consumer that takes a second, base | all | as the consumer | 130 (130–131) MB |
| now | all | as the consumer | 68 (68–69) MB |
| Express on `node:http` | all | as the consumer | 70 (69–73) MB |

These were measured on this change alone, before the sending of files came under it.

## Checked

- `tests/flow.js`, new: 314 checks in 20 s, over TCP and TLS, with the clients in a thread of their own. A body held
  back once and after every part; `tryEnd()` with `onWritable`, an echo, a file and one large `write()`, paused before
  the response, while it waits and in `onWritable`, to clients that read at once and late; `pause()` and `resume()` in
  every order and state; `req.onData()` before and after the end of the response, with its pause at any time and the
  next request behind it; five requests and 16 MB of requests behind a paused one; connections that open, close and
  upgrade; a client that leaves; the timeouts above. On the base 29 to 36 of the first 187 checks fail, by how fast the
  client is, and the part about closing connections ends the process.
- `tests/tls.js`: the flood of 100 000 requests of defect U1 is now expected to be answered whole, as is a new burst of
  30 000 WebSocket messages; 24 checks of reads whose first half closes, shuts down or upgrades the connection.
- `tests/express/security.js`: the case of a fast client and a slow handler is no longer marked as known on Node, and
  the bound for a client that never reads is 4 MB (24 before). Eight new ones: a 64 MB echo to a client that reads
  late, a body read slowly once the response is out, a body that is paused while a file is sent, a client that leaves
  while its whole body waits, three of uploads that are answered at once (small ones, long ones, and one that is read
  slowly afterwards), and a request that its reader destroys. `tests/express/compat` has two new scenarios:
  `patterns/body-echo-read-late`, an echo of 48 MB with a Content-Length, which the base cuts every time, and
  `patterns/early-answer`.
- `uWebSockets/tests/HttpResponse.cpp`: a 64 MB echo, a file that is sent while the upload is paused, and an upload that
  is answered first and then paused over and over, also in its last part, with a request pipelined behind each, to a
  client that reads nothing at first.
- Old against new: random connections of 1 to 12 requests (GET, HEAD, POST, PUT; bodies by length and chunked, in random
  pieces; seven ways to answer, at once and later; clients that read fast, slowly and late), none of them pausing. The
  status, the headers and the bodies of every answer and how the connection ended were compared. 13 500 connections,
  30 968 requests, over TCP and TLS, also against the new core with ASan and UBSan: one difference, an echo over TLS that
  the base breaks (defect 5).

## uSockets

It is upstream's and was not changed. What a change there would buy:

- `read_more` in `loop.c` goes on only while the socket is polled for readable. Then a pause ends the loop by itself,
  over TLS too, and `afterRead()` can go.
- `us_socket_write()` leaves readable as it is when it asks for writable. Then nothing has to be taken back after a write.
- `ssl_on_data` keeps the input it has left around the call that hands a full buffer over (`ssl_read_input`, its length
  and offset, and `ssl_socket`). That is the repair of U1. With it `splitTlsReads()`, and with that the use of a function
  no header names, can go.

A handful of lines. Nothing works better for a program with them; our code gets shorter, and stands only on what uSockets
says it does.

## Bun

`src/bun.js` takes the body from `request.body` part by part, and between `pause()` and `resume()` it takes none, not
even a part that was on its way: `Bun.serve` then holds the client back. The response goes on meanwhile. The end of the
response ends the pause as Bun ends it: what is left of the body is dropped and the next request is read, as `Bun.serve`
gives no more of a body once its response is complete. Reading on before that would let Bun read a request pipelined
behind the body while the response is still sent, and Bun closes such a connection: a 32 MB answer arrived as 2.6 MB
(`bun-parity.md`, fifth round). So the three cases of `security.js` and `patterns/body-echo-read-late` pass under Bun
(3 of 3 runs; plain and TLS), `held()` of `flow.js` runs there with a bound of 4 MB, as Bun hands over what it has read
in larger parts, and the layer pauses an echo whose client does not read on both engines. The rest of `flow.js` is
skipped under Bun: `tryEnd()` of `src/bun.js` takes all of its chunk at once, so the response ends there, and
`Bun.serve` answers no request behind one that is pending. What the adapter lacks for an upload that is answered early
is in "After the response".

## Not changed

- A response that streams without `onWritable` has 10 s from the last time all of it went out, and a writable event stops
  the timeout of an upload that is not paused. Both as on the base.
- A request and the client's `close_notify` in one TLS read is not answered (U2 of [tls.md](tls.md)).
- Windows and macOS were not run. Nothing in the change depends on the system, but libuv's poll does.

## In CI

`.github/workflows/build.yml` runs `node flow.js` behind the other tests. It takes about 20 s, 17 of them for the
timeouts.
