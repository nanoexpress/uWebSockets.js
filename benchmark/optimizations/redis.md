# A Redis client: Bun's `RedisClient` under Node.js

`uWS.redis` and `uWS.RedisClient` are, on Node 22, 24 and 26, what `Bun.redis` and `Bun.RedisClient` of Bun 1.4.5 are:
the same methods, results, errors and messages. On Bun the two exports are Bun's own. What the client needed from the
core is part of the raw API: `uWS.connect()` opens a connection of the application's own. The page for users is
[docs/redis.md](../../docs/redis.md).

The bar was Bun's speed within 10 %, operation by operation. On Node 26 every operation timed over plain TCP is at it,
by the median. On Node 24 and 22 most are: "Speed" has those that are not, and TLS, which is not with
one command at a time, on any version.

| File | What |
| --- | --- |
| `uWebSockets/src/RawSocket.h` | `RawClient`: connections of `RawSocket` opened from this side, to an address or a Unix domain socket |
| `src/RawSocketWrapper.h`, `src/addon.cpp`, `src/Utilities.h` | `uWS.connect(options, behavior)`, and what each thread keeps for it |
| `src/Resp.h` | RESP2 and RESP3: checks a reply, finds its end when it comes in parts, makes its JavaScript values |
| `src/RespConnection.h` | The native half of the client: commands into one buffer, replies out of the socket, one call per reply |
| `src/redis.js` | The other half: promises, the queue, reconnecting, timeouts, host names, TLS, subscriptions, the methods |
| `src/index.js`, `build.c`, `.github/workflows/build.yml` | The exports, loaded when first read, and `redis.js` in the package |
| `src/bun.js` | `uWS.connect()` on Bun, over `Bun.connect()` |
| `docs/index.d.ts`, `tests/types/uws/redis.ts` | The types and their tests |
| `tests/connect.js`, `tests/redis.js` | Tests. Neither needs a Redis. With `TEST_REDIS_URL` the second also runs commands on a real server, whose keys it writes |

## The design, and why

**Replies are read in C++.** A command that is awaited alone costs Bun and Node the same three system calls, so what
differs is what happens around them. Three prototypes were timed against Bun's client, wall time, in turns of a few
milliseconds each on the same server:

| one GET at a time, time relative to Bun (1.00) | Node 26 | Node 22 |
| --- | --- | --- |
| socket of the addon, reply parsed in C++, microtasks run after each reply | 1.10 | 1.08 |
| `node:net` and a parser in JavaScript (the range of its variants) | 1.17–1.24 | – |

With 100 and 1,000 commands per tick the first takes 0.83–0.87 of Bun's time and 0.6–0.75 of its CPU. So only the native
way comes near the 10 % for a single command. These were prototypes, which did nothing but GET. The client's own times
are under "Speed".

**One connection is two objects.** `RespConnection` has the bytes, `Connection` in `redis.js` what they mean. Per reply
there is one call from C++ into JavaScript, with the finished value and its type. All that is decided (is it the answer
to `HELLO`, does it settle a promise, is the client a subscriber) is in JavaScript, where it can be read and changed
without a build.

**Microtasks run after every reply.** Bun runs the continuation of one `await` before it settles the next promise.
With one callback scope per read Node would settle all first. So the addon has a callback scope around a read and
a microtask checkpoint after each reply in it.

**Commands are sent together.** Those of one tick go out in one write, from `process.nextTick`. Those that replies
set off go out at the end of the read.

**What can stay in C++ does.** JavaScript has to tell C++ when a command may go out, and C++ has to tell JavaScript when a
read is going on. Both are numbers in one array the two share, `shared` in `redis.js`. A command that a reply sets off is
approved there, and goes out at the end of the read without a call in either direction.

**A long reply is read into its own size.** At the first part of a reply that did not come whole, `Scanner` knows how long
its string is, and the buffer is reserved once, 64 MB at most on a server's word. Before, it doubled on the way.

**A reply is checked before it is made.** Nothing is created from a reply that is not whole and valid. Bun has two
parsers, for a reply that comes in one read and for one that comes in parts, and they do not accept the same things.
`Reader::check()` and `Scanner` are those two.

**TLS is that of `node:tls`.** Certificate and host name are verified as it does by default, with the options of
`tls.connect()`. The text it decrypts goes through the same C++ (`take()` and `read()` stand in for the socket). It
costs the native socket for `rediss://`, and time, see "Speed". A TLS client in the core would have needed a second
implementation of verification, where a mistake is a vulnerability.

**Names are looked up by `dns.lookup()`,** since `getaddrinfo` in uSockets blocks the thread. `uWS.connect()` takes
addresses only, for that reason. The client tries the addresses of a name one after the other, 250 ms each, as `node:net`.

**The environment is read late.** `uWS.redis` takes `REDIS_URL`, `VALKEY_URL` and the rest at its first use, so that a
bad URL cannot make `import` of the package throw: `index.mjs` reads every export.

## `uWS.connect()`

`uWS.connect({ address, port } | { path }, behavior)` returns a `RawSocket` and calls the handlers `upgradeRaw()` has.
`open` comes with an empty head. A connection that fails calls `close(socket, true)` without `open`. Before
`open` only `close()` works on the socket, anything else throws. uSockets reports some failed connections as opened, so
the peer is asked for with `getpeername` first. All connections of a thread are closed with it.

It has no TLS. On Bun it is made of `Bun.connect()` in `src/bun.js`, with the same checks and messages.

## Tried and left out

**External strings for long replies.** V8 12.4 and 13.6 (Node 22 and 24) map and clear new pages for every string over
128 kB, and the kernel's page faults are most of the time there. A string over memory of the addon's own halved it. But
V8 has to be told of that memory. Without that the process grew to 7 GB. With it V8 runs full collections: 2.5 to 5 times
slower beside a heap of 200 MB, with pauses of up to 458 ms. Keeping to a bounded pool did not help, since V8 puts such
strings in the old generation. Ordinary strings stayed.

## What was checked

gcc 14.2, release, unless it says otherwise. Bun 1.4.5, Valkey 9.2.2, Node 26.15, 24.23 and 22.23.

| Check | Result |
| --- | --- |
| 1,001 outcomes against Bun: forms of URL and options, and some 115 raw replies, whole and cut | Equal but for the text of one error (a map as the key of a map), see below |
| Faults against Bun, 279 cases: a server that closes, resets, stays silent, sends garbage or part of a reply, refuses `HELLO`, `AUTH` or `SELECT`; `close()` in each state; subscriptions over a reconnect; handlers that throw; each with the options for reconnecting, queueing and pipelining | 27 differ, of three kinds: `proto` 2 (6), `SELECT` refused (20), an error reply to `SUBSCRIBE` (1). See below |
| Delays between attempts to reconnect | 50, 100, 200, 400, 800, 1,600, 2,000 ms, as Bun's |
| Random commands against Bun on a Valkey, from the same seeds: 71,395 outcomes on the three versions, 24,359 under ASan and UBSan | None differs, in value, error or order |
| Random replies, whole, cut and broken, 40,125 outcomes per version | No whole reply differs but for that text. Of the broken ones 0 to 15 per run: the error is that of the reply or of the close after it, by timing |
| When the process ends by itself, 11 cases | As Bun |
| Workers that end with clients open, 60 on each version, 25 under ASan | No crash, no report |
| 20,000 clients opened and closed, 4 million commands | Memory levels off at 64 MB and at 112 MB |
| `tests/redis.js`, also with a real server, and `tests/connect.js` | Pass on the three versions and on Bun |
| ASan and UBSan, Node 26: the comparisons above and ten test files of the tree | No report |
| clang, release, Node 26: `smoke.js`, `raw.js`, `connect.js`, `redis.js` | Pass |
| The suites of the tree on Node 26, 24, 22 and Bun, the C++ suite, the type tests | Pass |
| Express 5.3.0's own tests, `lifecycle.js`, `node-headers.js`, `no-addon.js`, on Node 26 | 1,261 pass, none fails. The others pass |
| A plain HTTP request, CPU, 20 turns each with the tree before | 8.59 µs before and after. Ratio per turn 0.99, of user time 1.01 |

Not tried: Windows, macOS, musl and ARM.

## Speed

Time per operation, as a multiple of Bun's: the median of the ratios of 21 turns (15 for the Unix socket and TLS) of 40 ms,
in which all clients alternate on one server. Under 1 is faster than Bun. ioredis 6.2.0 and redis 6.4.0 ran on Node 26. The
machine was shared: single turns of the same client spread by 20 % and more, so a difference of 0.05 means nothing.

TCP, 127.0.0.1:

| | Bun, µs | Node 26 | Node 24 | Node 22 | ioredis | node-redis |
| --- | --- | --- | --- | --- | --- | --- |
| GET, one at a time | 49.67 | 1.06 | 1.09 | 1.10 | 1.73 | 1.66 |
| SET, one at a time | 47.04 | 1.07 | 1.07 | 1.09 | 1.42 | 1.45 |
| INCR, one at a time | 33.06 | 1.05 | 1.08 | 1.13 | 1.52 | 1.57 |
| HGETALL of 10 fields | 61.47 | 1.04 | 1.07 | 1.08 | 1.52 | 1.57 |
| MGET of 100 keys | 185.22 | 0.93 | 0.98 | 0.92 | 1.25 | 1.24 |
| LRANGE of 100 | 75.89 | 0.97 | 0.99 | 0.99 | 1.44 | 1.45 |
| GET, 10 in a tick | 7.67 | 1.02 | 1.05 | 1.04 | 2.16 | 1.56 |
| GET, 100 in a tick | 3.63 | 0.97 | 1.01 | 1.04 | 3.05 | 1.51 |
| GET, 1,000 in a tick | 2.42 | 0.91 | 0.97 | 0.95 | 4.26 | 1.56 |
| SET, 100 in a tick | 4.84 | 0.93 | 1.00 | 1.02 | 2.41 | 1.33 |
| HGETALL, 100 in a tick | 9.90 | 1.02 | 1.11 | 1.14 | 1.96 | 1.49 |
| PUBLISH, 100 in a tick, and receive | 5.84 | 1.04 | 1.08 | 1.08 | 2.81 | 1.47 |
| GET, 50 clients | 8.60 | 1.10 | 1.14 | 1.21 | 3.05 | 2.10 |
| GET of 10 kB | 70.61 | 0.94 | 0.95 | 0.94 | 1.35 | 1.35 |
| SET of 10 kB | 54.23 | 1.06 | 1.07 | 1.07 | 1.41 | 1.45 |
| GET of 100 kB | 138.56 | 0.96 | 0.97 | 0.96 | 1.21 | 1.87 |
| GET of 200 kB | 189.09 | 1.08 | 1.78 | 1.80 | 1.33 | 1.26 |
| getBuffer of 1 MB | 610.26 | 1.02 | 1.12 | 0.99 | 1.46 | 1.71 |
| GET of 1 MB | 738.77 | 0.94 | 1.64 | 1.63 | 1.77 | 1.95 |
| SET of 1 MB | 592.90 | 0.84 | 0.83 | 0.85 | 1.45 | 1.46 |

A Unix domain socket:

| | Bun, µs | Node 26 | Node 24 | Node 22 | ioredis | node-redis |
| --- | --- | --- | --- | --- | --- | --- |
| GET, one at a time | 35.09 | 1.07 | 1.11 | 1.12 | 1.70 | 1.89 |
| SET, one at a time | 32.45 | 1.06 | 1.11 | 1.09 | 1.48 | 1.50 |
| GET, 100 in a tick | 3.12 | 0.97 | 1.03 | 1.07 | 1.72 | 1.48 |

TLS, through a TLS server of Node in front of Valkey, whose time is in all of them:

| | Bun, µs | Node 26 | Node 24 | Node 22 | ioredis | node-redis |
| --- | --- | --- | --- | --- | --- | --- |
| GET, one at a time | 116.70 | 1.29 | 1.34 | 1.28 | 1.38 | 1.47 |
| GET of 10 kB | 197.59 | 1.17 | 1.16 | 1.17 | 1.34 | 1.41 |
| GET of 1 MB | 2451.77 | 1.03 | 1.23 | 1.27 | 1.17 | 1.35 |
| GET, 100 in a tick | 4.01 | 1.08 | 1.07 | 1.08 | 1.80 | 1.71 |

CPU of the client per operation, µs:

| | Bun | Node 26 | Node 24 | Node 22 | ioredis | node-redis |
| --- | --- | --- | --- | --- | --- | --- |
| GET, one at a time | 19.73 | 22.71 | 24.73 | 25.92 | 55.30 | 51.60 |
| GET, 100 in a tick | 1.34 | 1.33 | 1.68 | 1.73 | 10.97 | 3.25 |
| GET, 50 clients | 8.59 | 9.39 | 9.82 | 10.43 | 26.87 | 17.97 |
| GET over TLS, one at a time | 29.89 | 79.28 | 83.56 | 79.76 | 88.03 | 93.63 |

**What is not within 10 % of Bun**, by these medians:

- Strings over 128 kB on Node 22 and 24, at 1.6 to 1.8. V8 12.4 and 13.6 map new memory for each. ioredis and node-redis are
  faster than this client with 200 kB there, but they ran on Node 26. `getBuffer()` of 1 MB is at 1.12 on Node 24.
- `rediss://`, because of `node:tls`: 1.3 for small commands awaited one by one, 1.17 with 10 kB, on every version, and 1.23
  to 1.27 with 1 MB on Node 24 and 22. With 100 in a tick it is within the 10 %.
- 50 clients at once on Node 24 and 22, at 1.14 and 1.21. Each read has one reply, so the fixed cost of a read counts in full.
- A command at a time on Node 22, and over a Unix socket on 24 and 22, at 1.09 to 1.13; `HGETALL`, 100 in a tick, at 1.11 and 1.14.
  Node's loop makes one `epoll_pwait` more per wait than Bun's, which an addon cannot change.
- `PUBLISH` was timed twice: 1.18 and 1.23 on Node 24 and 22, then 1.08 on both. The table has the second.

## Memory

RSS after collections above what the process has without the library; medians of five processes.

| | Bun | Node 26 | Node 24 | Node 22 | ioredis | node-redis |
| --- | --- | --- | --- | --- | --- | --- |
| The library and one client, MB | 0.9 | 5.3 | 5.9 | 6.5 | 23.9 | 46.6 |
| An idle client, of 2,000, kB | 4.2 | 5.6 | 5.8 | 7.5 | 60.2 | 39.1 |
| After a million GETs, MB more | 7.7 | 30.5 | 29.8 | 30.5 | 54.6 | 35.8 |
| 200,000 GETs at once, peak, MB | 52.2 | 143.6 | 145.4 | 116.8 | 246.2 | 428.8 |
| 20 strings of 50 MB one after the other, peak, MB | 429.6 | 477.5 | 433.9 | 478.6 | 290.0 | 335.5 |

Bun has its client built in, so its first row is not a library. Commands in flight cost more than Bun's, up to
0.7 kB each against 0.3. With strings of 50 MB this client and Bun's hold more than ioredis and node-redis do. Part of it is
the buffer such a reply is read into, which exists until the string is made of it. The rest was not looked into.

## Differences from Bun

- A `Blob` or `Bun.file()` as an argument is a `TypeError`. Bun takes both.
- A map as the key of a map: `TypeError` in both, "Cannot convert object to primitive value" for "No default value".
  Likewise for a symbol, "Cannot convert a Symbol value to a string" for "Cannot convert a symbol to a string".
- `RedisClient.prototype.connected` read from the prototype: `ERR_INVALID_THIS`, where Bun has another message and no code.
- What `console.log(client)` prints, and the stacks of errors.
- A bad `REDIS_URL` throws when `uWS.redis` is first used, not when it is read.
- `tls` takes all the options of `node:tls`.
- A string longer than V8 allows (some 512 MB) rejects with a `RangeError`. By the source, not tried.
- A `HELLO` reply whose key `proto` is a simple string and whose value is an integer other than 3 is taken. Bun closes
  the connection then, though it takes the same key as a bulk string, which is what real servers send. Measured on a
  mock server, Bun 1.4.5 against Node.js 26: of 13 forms of the reply both take 8 and refuse 2, and this client takes
  the 3 others too.
- Commands wait until the server has confirmed `SELECT`, so a refused `SELECT` cannot leave them run in database 0. Bun
  sends them behind it. Kept so by the owner.
- An error reply to a subscriber rejects its own command. In Bun that promise never settles. Kept so by the owner.

A reply that arrives in the same instant as a reset of the connection is read, as in Bun: libuv reports only the error
of the reset, and uSockets now reads what the kernel has before it closes (`us_internal_dispatch_ready_poll`, for every
socket). It lost all 200 replies before, and none now.

On Bun `uWS.redis` is `Bun.redis`. `Bun.redis` throws as soon as it is read with a bad `REDIS_URL`, and `index.mjs` reads
every export, so the package could not be imported at all. `index.js` gives a stand-in then, which throws Bun's error
when it is used.

## Not done

- `Blob` arguments.
- TLS of the core's own, which the speed of `rediss://` would need.
- Leaks were looked for by memory over many clients and commands, not with a leak checker.

## To measure it again

The tools were scratch and are gone. To have them again:

- **The server**: Valkey 9.2.2 (the latest stable one, BSD licence) from its tag on GitHub, commit
  `c949477343c6fcdd984530d905f8b73f35951da8`, SHA-256 of the archive
  `3f9c5968701a17f16497f77396e2d1ea658c65533a455a0584d7d93fb6c072c8`, `make -j4 BUILD_TLS=no MALLOC=libc`. Run with
  `--save '' --appendonly no --enable-debug-command yes`. For TLS it needs `BUILD_TLS=yes`,
  or a TLS server of Node in front that passes the bytes on.
- **The specification**: the source of Bun at `bun-v1.4.5` (`a7733435c`), `src/runtime/valkey_jsc/`.
- **The comparison of replies**: a `node:net` server that answers `HELLO` and then one raw reply per connection, whole or cut
  in two with a pause between. One script for both engines prints a line per case (name, code and message of an error, or the
  value), and the two outputs are diffed.
- **The comparison of commands**: one script for both engines, which makes calls from a seed (all methods, with right and
  wrong arguments, one at a time and many in a tick), on a fresh Valkey each, and prints what each returned, threw, resolved
  or rejected with, in the order they settled.
- **The comparison of faults**: a `node:net` server with a script per connection (answer, stay silent, close, reset, cut a
  reply), and a client per scenario and set of options that prints its events and outcomes with the time rounded.
- **Timing**: engines take turns of a few milliseconds on one server, each in a process of its own that waits while the other
  runs, 21–25 rounds, medians of the ratio per round. On a shared machine runs one after the other differed by more
  than the 10 % in question.
- The other clients to compare with: ioredis 6.2.0, redis 6.4.0.
