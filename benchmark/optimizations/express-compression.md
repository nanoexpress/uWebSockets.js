# Compressed responses without a stream for each (`express-compression`)

Area: `express.compression()`, a middleware in the place of the npm package `compression` 1.8
(`src/express/lib/compression.js`); what a response of the Express layer has for it (`src/express/http.js`: a field,
three methods that look at it, `endTagged()`, `fieldOf()`); and a function of the addon that compresses a body in one
call (`src/Compressor.h`). With them a test, `tests/express/compression.js`.

Base: `c267d242` with the trees that wait on it, `uWebSockets` at `269eb93` with its own. Engines: Node 26.15, 24.23 and
22.23, Bun 1.4.5. Compared with `compression` 1.8.2, in front of the same route, and with Express 5.3.0.

## In short

`compression` makes a stream of node:zlib for every response. For a body of a few kB the stream costs ten times what it
takes to compress it, and most responses need none: `res.json()`, `res.send()` and `res.end(body)` have the whole body
when the decision is taken. `express.compression()` decides as the package does, and compresses such a body in one call.

CPU of the server per request in µs (user and system, all threads), `GET /api/users/:id` answered with `res.json()`, 32
connections with one request behind the other (8 for 1 MB), Node 26, median and range of 7 rounds (5 from 100 kB on):

| `Accept-Encoding: gzip` | not compressed | the package | `express.compression()` | Express with the package |
| --- | ---: | ---: | ---: | ---: |
| 200 B ¹ | 25.36 (22.97–28.04) | 43.39 (40.17–46.45) | **26.05** (24.08–27.68) | 144.82 (141.25–152.17) |
| 1.6 kB | 32.28 (31.16–42.75) | 334.54 (323.97–354.70) | **61.74** (58.19–64.55) | 468.40 (441.79–493.17) |
| 1.5 kB of records ² | 33.36 (30.77–36.56) | 374.38 (358.05–384.02) | **84.41** (78.40–96.59) | 543.22 (499.47–580.33) |
| 16 kB | 88.06 (85.05–94.56) | 737.53 (714.64–1,137.94) | **429.49** (424.19–450.51) | 990.67 (889.37–1,047.23) |
| 100 kB | 365.72 (363.61–390.75) | 3,418 (3,290–3,615) | **2,937** (2,902–2,994) | 3,627 (3,562–3,645) |
| 1 MB | 3,601 (3,570–3,904) | 31,543 (30,822–34,354) | **30,333** (29,906–31,087) | 37,107 (35,800–39,237) |

| `Accept-Encoding: gzip, deflate, br`: answered with `br` | not compressed | the package | `express.compression()` | Express with the package |
| --- | ---: | ---: | ---: | ---: |
| 200 B ¹ | 24.57 (23.66–28.58) | 47.60 (45.35–50.55) | **27.33** (26.45–28.99) | 145.72 (142.98–198.62) |
| 1.6 kB | 34.31 (33.27–35.31) | 435.44 (397.83–464.86) | **83.27** (80.28–85.68) | 581.86 (515.39–621.70) |
| 1.5 kB of records ² | 31.83 (30.48–32.40) | 500.46 (483.31–531.49) | **135.06** (132.70–138.01) | 651.96 (625.76–694.65) |
| 16 kB | 89.98 (86.85–92.84) | 990.18 (978.59–1,008.90) | **559.08** (554.89–578.42) | 1,153.58 (1,096.83–1,205.05) |
| 100 kB | 371.64 (368.94–439.93) | 4,031 (3,936–4,056) | **2,825** (2,747–2,871) | 5,049 (4,898–5,156) |
| 1 MB | 3,572 (3,524–3,677) | 30,402 (28,676–31,896) | **27,684** (26,614–28,080) | 35,074 (34,082–35,339) |

¹ Below the threshold: compressed by nobody. The difference is what the middleware itself costs.

² The 1.6 kB repeat one sentence 50 times, and compress to 175 B. The records, and the bodies of the other sizes,
compress as most JSON does, to a half or a third.

- **1.6 kB of JSON** are answered 16,052 times a second with `gzip` and 11,920 times with `br`, where the package in the
  same place answers 2,989 and 2,248 times, and Express 2,128 and 1,725 times. What is left over the uncompressed
  response, 29 µs with `gzip`, is the compression: a route that calls it once and throws the result away costs 27 µs more.
- **From 100 kB on** the compression is nearly all of it. With `gzip` at 1 MB the difference is inside the spread: no
  win.
- **The loop stays free.** Beside one connection that asks for bodies of 16 kB, a small request waits 0.34 ms at the
  99th percentile, where it waits 5.5 ms with the package ([below](#a-large-body-beside-small-requests)).
- **On Bun** 1.6 kB take 115 µs with `gzip` and 132 with `br` (the package 267 and 252). From 100 kB on nothing is won
  there: the medians are 2 to 4 % above the package's, nearly all inside the spread.
- **`zstd`**, behind an option: 16 kB take 240 µs, and are as small as with `gzip`.

## Where the package's time goes

One body, in a process that does nothing else: CPU of all threads, and of it the loop's, in µs (Node 26, medians of 5
rounds). In the stream is what `compression` does: `createGzip()`, `end(body)`, listen to `'data'` and `'end'`.

| | a stream | `zlib.gzip(body, callback)` | one job on libuv's pool | one call on the loop |
| --- | ---: | ---: | ---: | ---: |
| 1.6 kB, `gzip` | 177, loop 88 | 116, loop 47 | 66, loop 15 | 42, loop 41 |
| 1.6 kB, `br` | 282, loop 107 | 197, loop 76 | 123, loop 27 | 122, loop 115 |
| 16 kB, `gzip` | 582, loop 113 | 458, loop 66 | 366, loop 29 | 403, loop 397 |
| 16 kB, `br` | 633, loop 107 | 613, loop 83 | 488, loop 32 | 569, loop 561 |
| 100 kB, `gzip` | 3,008, loop 200 | 2,824, loop 141 | 2,563, loop 47 | 2,554, loop 2,540 |
| 100 kB, `br` | 2,585, loop 200 | 2,483, loop 171 | 2,343, loop 41 | 2,370, loop 2,337 |
| 1 MB, `gzip` | 28,276, loop 991 | 27,038, loop 479 | 26,706, loop 73 | 29,052, loop 28,935 |
| 1 MB, `br` | 24,955, loop 870 | 21,679, loop 410 | 21,194, loop 73 | 24,987, loop 24,438 |

The stream is two objects with their listeners, a native handle, a state of 268 kB (`gzip`) that is allocated and set
up, and at least two trips to the thread pool: one for `end(body)`, one for what is behind it. In a server comes on top
that its output goes to the response in parts, each written to the socket by itself, and that the handle is freed only
by a collection: the server with the package stands at 143 MB for 1.6 kB, where it needs 63 MB.

node:zlib's own one-shot functions save little of this: they make the same stream object and the same state.

## What was changed

### One call that compresses

`compress(body, callback, codec, ...parameters)` of `src/Compressor.h` takes the string or the Buffer that `end()` got.
Without a callback it returns the bytes. With one it is one job on libuv's pool.

- **DEFLATE** is the zlib that is linked already. The state is kept for the calls on the loop, and set back with
  `deflateReset()`. `zlib.gzipSync()` takes 27 µs for 170 B, more than half of them to make the state and the stream
  object around it.
- **Brotli and zstd** are those of the Node.js that runs: its binary exports them, as it exports zlib, and the addon
  finds them with `dlsym()`. Nothing new is linked. Where they are not exported, as on Windows, node:zlib's one-shot
  functions do the same for a little more, as they do on Bun and where the addon does not load. Before 22.15 Node.js has
  no zstd at all, and the option for it does nothing.
- What the function does not know, such as a `dictionary`, `flush`, a Brotli size hint or a level of 12, goes to a
  stream of node:zlib, which knows it, or refuses it with the error that the package gives.

The bytes that come out are those of the package's stream, for `gzip`, `deflate` and `br`, from 170 B to 1 MB.

µs per call for a string of JSON, medians (ranges) of 7 rounds, and the size that comes out:

| Node 26 | `gzipSync()` | `compress()` | `brotliCompressSync()`, quality 4 | `compress()` | `zstdCompressSync()` | `compress()` | bytes: `gzip`, `br`, `zstd` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 170 B | 26.9 (18.8–32.1) | 11.1 (10.2–14.5) | 41.4 (36.2–54.7) | 19.1 (17.9–20.8) | 10.1 (9.7–11.4) | 6.8 (6.6–7.0) | 159, 139, 151 |
| 1,624 B | 23.9 (22.8–29.3) | 18.6 (18.1–19.4) | 50.3 (41.8–57.9) | 24.8 (23.0–27.7) | 11.0 (10.8–14.2) | 8.3 (8.1–9.1) | 175, 144, 157 |
| 1,459 B of records | 33.8 (32.8–55.0) | 24.2 (23.9–33.8) | 82.6 (77.3–99.0) | 66.7 (63.9–81.9) | 21.2 (18.9–33.1) | 16.1 (15.9–27.2) | 752, 745, 774 |
| 3.7 kB | 62.4 (61.3–82.4) | 51.6 (50.3–59.0) | 170.2 (167.6–192.3) | 151.6 (147.1–159.7) | 33.4 (32.3–35.7) | 28.4 (28.2–29.9) | 1,585, 1,577, 1,599 |
| 16 kB | 317.7 (314.4–351.0) | 302.0 (298.2–336.5) | 460.5 (453.6–507.3) | 434.3 (430.0–460.8) | 124.5 (123.3–170.9) | 113.4 (111.2–128.6) | 5,454, 5,483, 5,506 |
| 100 kB | 2,404 (2,370–3,869) | 2,340 (2,312–3,658) | 2,231 (2,208–4,095) | 2,135 (2,120–3,815) | 737.3 (732.9–753.8) | 702.3 (694.6–705.6) | 29,563, 29,647, 30,038 |

| medians | `gzipSync()` | `compress()` | `brotliCompressSync()`, quality 4 | `compress()` | `zstdCompressSync()` | `compress()` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node 24, 170 B | 24.5 | 10.4 | 34.2 | 18.8 | 22.1 | 6.8 |
| Node 24, 1,624 B | 28.2 | 15.3 | 37.8 | 23.9 | 16.7 | 8.6 |
| Node 24, 1,459 B of records | 43.7 | 24.2 | 88.6 | 72.6 | 24.0 | 16.3 |
| Node 24, 16 kB | 318.1 | 290.3 | 489.3 | 465.3 | 134.2 | 115.9 |
| Node 22, 170 B | 23.0 | 11.0 | 28.9 | 19.3 | 15.4 | 6.8 |
| Node 22, 1,624 B | 31.9 | 15.4 | 33.3 | 24.4 | 19.2 | 8.3 |
| Node 22, 1,459 B of records | 40.4 | 25.3 | 83.9 | 70.3 | 26.8 | 16.4 |
| Node 22, 16 kB | 325.8 | 309.9 | 496.9 | 474.8 | 207.8 | 126.4 |

### On the loop or on a thread

A thread frees the loop and costs a switch there and back. Where that pays was measured with the server **and its pool
on one CPU**, where a thread has nothing to offer but its cost. CPU per request in µs, Node 26, 7 rounds:

| | `gzip`, on the loop | on a thread | `br`, on the loop | on a thread |
| --- | ---: | ---: | ---: | ---: |
| 1.5 kB | 74.6 (72.3–78.6) | 92.6 (91.5–94.6) | 134.6 (126.8–160.0) | 144.7 (137.7–149.3) |
| 3.8 kB | 122.1 (119.5–123.7) | 142.2 (139.4–144.5) | 234.1 | 234.5 |
| 7.7 kB | 213.5 (213.0–217.2) | 221.8 (219.3–224.0) | 337.7 (333.2–352.2) | 326.6 (314.5–340.6) |
| 16 kB | 416 | 419 | 556 | 540 |

So a body **below 4 kB is compressed on the loop with `gzip`, `deflate` and `zstd`, and below 2 kB with `br`**. From
there on a thread takes 16 % more CPU at first and soon nothing more, and the loop does not wait. Below, the loop is
held for up to 60 µs (`gzip`) and 90 µs (`br`), about as long as the package's stream holds it for its own part of the
work (88 and 107 µs above). Brotli from quality 8 on takes milliseconds for any body (2.9 ms for 740 B at quality 9),
and zstd is slow for its size from level 7 on: these go to a thread however short the body is.

A body **from 1 MiB on goes through a stream**, as with the package: in one call it would keep one of the four threads
of the pool for more than 20 ms, with everything else that waits for one, and nothing is left to win.

### The response stays the layer's

A response that a middleware has wrapped loses what makes the layer quick: `res.send()` leaves the ETag and the length
to one native call, gives the string as it is, and sends all of it at once, where nobody can see it go. So the
middleware does not set `res.write`, `res.end` and `res.writeHead`, and listens to nothing: it leaves an `Encoder` in a
field of the response, and the methods of `ServerResponse.prototype` ask that field first. `res.send()` still knows its
response, and asks the encoder whether it will compress.

Where middleware in front has wrapped one of the methods, for a second compression, and on a response of node:http or
node:http2, the three methods are set on the response as the package sets them.

| CPU per request in µs, 1.6 kB, Node 26 | `gzip` | `br` |
| --- | ---: | ---: |
| methods set on every response | 80.04 | 94.65 |
| the field | 66.05 | 83.84 |
| and `res.send()` asking it, as it is now | 61.74 | 83.27 |

### The decision

The questions are the package's, in its order: the filter, `no-transform`, `Vary`, the length, `Content-Encoding`,
`HEAD`, `Accept-Encoding`. The package parses the header again for every response, looks the type up in mime-db and
loads `bytes`, `vary`, `on-headers` and `negotiator`. Here the answers are remembered for the last 32 texts of each
kind, in an array: to find a string of the request in a `Map` takes 0.5 µs, as it is hashed first, and to compare it
with the few that there are takes less.

### A body in parts

It goes through a stream of node:zlib with the package's wiring: `write()` returns what the stream returns, the
listeners for `'drain'` wait for the stream, the stream for the response. One case is spared the stream:
`express-session` holds the last byte of a body back until the session is saved, so a body with a `Content-Length` comes
as `write(all but one)` and `end(one)`. The first part of a body below 64 kB that has declared its length waits for the
next call, and where that is `end()`, all of it is compressed in one.

## Every engine

As the first two tables; median and range of 5 rounds, Express of 3, in a run of its own. Express on Node 22 takes long
for every request, also without compression: 333 µs for the 1.6 kB, where it takes 124 on Node 24 and 116 on Node 26.

| `gzip` | not compressed | the package | `express.compression()` | Express with the package |
| --- | ---: | ---: | ---: | ---: |
| Node 24, 200 B | 25.38 (24.07–26.57) | 41.93 (40.23–43.34) | **28.57** (25.07–28.88) | 138.54 (136.59–142.44) |
| Node 24, 1.6 kB | 32.03 (30.82–44.72) | 335.88 (322.12–339.39) | **60.65** (59.32–64.26) | 500.07 (490.20–503.55) |
| Node 24, 16 kB | 125.28 (123.02–133.29) | 762.45 (754.30–774.65) | **474.95** (456.83–484.97) | 969.27 (946.59–1,001) |
| Node 24, 100 kB | 564.99 (552.23–644.54) | 3,583 (3,500–3,710) | **2,996** (2,923–3,150) | 3,846 (3,782–3,950) |
| Node 24, 1 MB | 6,500 (6,010–6,726) | 34,534 (33,998–34,931) | **32,116** (31,667–40,796) | 34,887 (33,838–37,088) |
| Node 22, 200 B | 27.23 (25.93–33.18) | 46.57 (45.07–52.24) | **28.77** (27.19–30.92) | 446.84 (429.48–450.45) |
| Node 22, 1.6 kB | 35.16 (34.33–36.48) | 440.58 (408.14–455.84) | **67.31** (66.51–68.09) | 804.66 (780.55–821.95) |
| Node 22, 16 kB | 128.94 (125.26–131.65) | 913.35 (903.26–953.19) | **557.02** (548.04–565.74) | 1,349 (1,345–1,362) |
| Node 22, 100 kB | 712.41 (685.84–746.89) | 3,835 (3,805–4,011) | **3,279** (3,158–3,352) | 4,475 (4,454–4,612) |
| Node 22, 1 MB | 8,065 (7,820–8,734) | 36,328 (35,268–36,976) | **33,793** (33,045–34,596) | 36,231 (35,514–37,120) |
| Bun, 200 B | 44.47 (40.55–45.58) | 67.82 (67.23–70.82) | **47.58** (45.40–51.33) | 98.76 (96.13–155.50) |
| Bun, 1.6 kB | 49.16 (47.84–49.70) | 266.95 (259.64–276.97) | **114.80** (107.47–115.09) | 270.86 (267.59–273.61) |
| Bun, 16 kB | 146.26 (144.85–148.00) | 562.73 (543.55–579.11) | **504.61** (498.20–518.77) | 663.97 (625.50–671.48) |
| Bun, 100 kB | 419.26 (412.45–421.07) | 2,848 (2,810–2,925) | **2,950** (2,846–3,102) | 2,964 (2,963–3,528) |
| Bun, 1 MB | 3,821 (3,620–3,887) | 25,231 (24,563–26,229) | **26,224** (25,058–27,058) | 25,734 (25,194–26,384) |

| `br` | not compressed | the package | `express.compression()` | Express with the package |
| --- | ---: | ---: | ---: | ---: |
| Node 24, 200 B | 24.96 (23.48–25.60) | 40.74 (40.67–46.42) | **27.40** (26.29–30.42) | 139.37 (138.68–139.98) |
| Node 24, 1.6 kB | 32.13 (30.32–32.67) | 438.02 (401.21–457.45) | **83.25** (79.12–85.33) | 545.00 (520.92–557.14) |
| Node 24, 16 kB | 123.62 (120.82–129.49) | 1,027 (1,010–1,085) | **639.52** (612.91–656.22) | 1,215 (1,206–1,216) |
| Node 24, 100 kB | 562.95 (559.11–742.50) | 4,745 (4,573–4,805) | **3,209** (3,140–3,273) | 5,306 (5,303–5,333) |
| Node 24, 1 MB | 6,239 (6,085–7,184) | 32,409 (31,313–33,957) | **31,272** (30,813–31,823) | 36,534 (34,455–37,455) |
| Node 22, 200 B | 27.07 (25.04–28.81) | 45.94 (45.65–48.60) | **29.08** (28.12–30.58) | 444.44 (444.42–468.91) |
| Node 22, 1.6 kB | 35.30 (34.48–36.26) | 504.91 (497.17–553.77) | **81.14** (80.11–87.24) | 862.78 (854.95–910.99) |
| Node 22, 16 kB | 126.44 (123.20–126.93) | 1,206 (1,180–1,234) | **709.97** (697.12–719.23) | 1,642 (1,634–1,684) |
| Node 22, 100 kB | 706.25 (661.16–759.32) | 4,606 (4,407–4,876) | **3,170** (3,101–3,259) | 5,540 (5,463–5,769) |
| Node 22, 1 MB | 8,134 (7,525–8,690) | 32,629 (31,668–33,892) | **30,408** (30,009–30,613) | 36,620 (36,429–37,427) |
| Bun, 200 B | 40.92 (40.03–46.91) | 63.42 (61.92–64.49) | **45.59** (44.07–47.92) | 103.09 (100.02–103.93) |
| Bun, 1.6 kB | 50.84 (48.21–55.16) | 252.09 (242.87–254.83) | **132.40** (131.17–142.50) | 268.07 (267.87–279.95) |
| Bun, 16 kB | 148.48 (137.27–155.93) | 743.76 (695.38–794.89) | **690.72** (651.59–721.42) | 827.70 (819.87–833.01) |
| Bun, 100 kB | 432.65 (420.76–488.84) | 3,456 (3,347–3,493) | **3,554** (3,513–3,628) | 3,510 (3,501–3,627) |
| Bun, 1 MB | 3,837 (3,673–4,250) | 28,570 (27,417–29,861) | **29,020** (27,782–30,570) | 29,852 (29,025–32,365) |

## Beside other middleware

1.6 kB, `gzip`, Node 26, CPU per request in µs, 7 rounds. "Alone" has the other middleware and no compression.

| | alone | with the package | with `express.compression()` |
| --- | ---: | ---: | ---: |
| nothing else | 32.28 (31.16–42.75) | 334.54 (323.97–354.70) | 61.74 (58.19–64.55) |
| the client accepts nothing | 31.93 (31.28–33.07) | 62.49 (58.09–63.96) | 35.30 (33.72–39.00) |
| `express-session` behind it | 161.02 (156.36–177.63) | 440.87 (434.65–518.56) | 164.75 (159.52–186.17) |
| `morgan('tiny')` in front of it | 56.14 (52.51–58.83) | 360.22 (347.19–364.37) | 101.38 (97.42–104.97) |

(With the session the smaller response saves in the kernel what the compression costs.)

## A large body beside small requests

`GET /small` (`{"ok":true}`), one due every millisecond for 4 s, beside one connection that asks for the large body
again as soon as it has it. The server has both threads of one core, so that its pool has somewhere to run. Milliseconds
from when the request was due; median of 3 runs. "All on the loop" is `express.compression()` without a thread for any
body.

| `gzip`: large body, and how | 50 % | 90 % | 99 % | longest | large bodies per second |
| --- | ---: | ---: | ---: | ---: | ---: |
| 16 kB, not compressed | 0.10 | 0.14 | 0.34 (0.32–0.35) | 5.7 (5.4–8.8) | 8,877 |
| 16 kB, the package | 0.17 | 0.33 | 5.49 (4.03–6.07) | 12.2 (11.7–20.5) | 936 |
| 16 kB, `express.compression()` | 0.10 | 0.19 | 0.34 (0.29–0.36) | 1.6 (1.2–2.7) | 1,488 |
| 16 kB, all on the loop | 0.27 | 0.45 | 0.60 (0.60–0.63) | 1.9 (1.0–2.2) | 2,222 |
| 100 kB, not compressed | 0.27 | 0.43 | 0.66 (0.64–0.71) | 6.7 (6.0–7.9) | 2,408 |
| 100 kB, the package | 0.12 | 0.39 | 3.50 (3.08–3.95) | 11.5 (8.4–11.8) | 301 |
| 100 kB, `express.compression()` | 0.08 | 0.24 | 0.48 (0.47–0.82) | 3.5 (2.9–5.3) | 341 |
| 100 kB, all on the loop | 3.73 | 5.23 | 5.66 (5.47–6.04) | 6.6 (6.1–7.2) | 354 |
| 1 MB, not compressed | 2.25 | 3.69 | 4.26 (4.24–7.16) | 6.4 (5.8–10.8) | 271 |
| 1 MB, the package | 0.12 | 1.65 | 4.70 (4.49–5.46) | 11.0 (9.0–13.5) | 30 |
| 1 MB, `express.compression()` | 0.09 | 1.15 | 3.66 (3.63–3.73) | 10.8 (4.5–11.1) | 33 |
| 1 MB, all on the loop | 44.23 | 56.20 | 60.65 (56.65–66.42) | 66.4 (61.1–80.7) | 33 |

| `br`: large body, and how | 50 % | 90 % | 99 % | longest | large bodies per second |
| --- | ---: | ---: | ---: | ---: | ---: |
| 16 kB, not compressed | 0.10 | 0.16 | 0.40 (0.33–1.28) | 8.6 (7.9–8.9) | 8,448 |
| 16 kB, the package | 0.16 | 0.29 | 3.67 (3.41–3.99) | 13.2 (10.9–18.2) | 864 |
| 16 kB, `express.compression()` | 0.09 | 0.16 | 0.30 (0.28–0.45) | 2.0 (0.8–2.8) | 1,480 |
| 16 kB, all on the loop | 0.35 | 0.57 | 0.74 (0.69–0.80) | 2.2 (1.2–3.6) | 1,717 |
| 100 kB, not compressed | 0.28 | 0.45 | 0.74 (0.68–1.06) | 6.3 (4.5–7.6) | 2,321 |
| 100 kB, the package | 0.13 | 0.46 | 3.72 (3.00–4.23) | 9.8 (9.5–14.5) | 307 |
| 100 kB, `express.compression()` | 0.09 | 0.28 | 0.54 (0.53–1.75) | 4.7 (3.2–6.5) | 352 |
| 100 kB, all on the loop | 3.74 | 5.09 | 5.72 (5.37–8.58) | 6.5 (6.4–10.2) | 364 |
| 1 MB, not compressed | 2.65 | 4.86 | 11.93 (4.10–12.41) | 13.6 (6.8–17.5) | 239 |
| 1 MB, the package | 0.13 | 2.23 | 9.53 (6.66–9.86) | 16.6 (15.4–20.9) | 34 |
| 1 MB, `express.compression()` | 0.09 | 1.63 | 3.82 (3.78–8.77) | 10.6 (4.4–13.5) | 38 |
| 1 MB, all on the loop | 38.30 | 49.28 | 63.23 (55.13–70.51) | 69.0 (62.6–78.2) | 38 |

With the package a request waits for milliseconds at the 99th percentile also where the compression is on another
thread, from 16 kB on. That is the time of V8's collections, of which its streams make longer ones: at 16 kB a minor one
takes 9 to 11 ms and here 1.3, and every one or two seconds comes a full one, here none (a run of its own, on CPUs that
others used too). A synchronous call for every body would serve the most of the large ones, and stop everybody else for
it: 4 ms at 100 kB, 44 ms at 1 MB.

## `zstd`

The package does not know it, so by default nobody gets it. `express.compression({ zstd: true })`, or the options for it
in the place of `true`, sends it to who accepts it as much as anything else, ahead of `br` and `gzip`. Browsers do ask
for it: Chrome and Firefox send `gzip, deflate, br, zstd`.

| CPU per request in µs, Node 26, medians | `gzip` | `br` | `zstd`, level 3 |
| --- | ---: | ---: | ---: |
| 1.6 kB | 61.74, 175 B | 83.27, 144 B | 56.99 (52.39–64.35), 157 B |
| 16 kB | 429.49, 5,454 B | 559.08, 5,483 B | 239.74 (239.18–243.17), 5,506 B |
| 100 kB | 2,937, 29.6 kB | 2,825, 29.6 kB | 1,139 (1,132–1,225), 30.0 kB |

Whether it should be on by default is for the owner to say. For it speaks the table. Against it that a drop-in would
answer browsers with another encoding than before, which a cache or a proxy in front of the server may not know.

## Garbage

`tests/express/garbage.js` asks whether the request and the response can be collected with the young generation. With
`express.compression()` they can, for a body in one piece, one compressed on a thread, one in parts and one that is not
compressed. With the package on Express none of the four can: the handle of the stream keeps it, and its listeners the
request, until a full collection. So the stream that is left here, for a body in parts, loses its listeners when the
response closes.

## Tried and dropped

- **Methods set on every response**, as the package does: see the table above.
- **node:zlib's one-shot functions with a kept handle** (`handle.reset()`, `handle.writeSync()`, as minizlib does): as
  quick as the addon's kept state for `gzip`, but with the private fields of a stream, and nothing for Brotli.
- **libdeflate** for `gzip`: 25 % less time for the same size (229 µs against 298 for 16 kB, 1.7 ms against 2.3 for 100
  kB). It would be a new input of the build and cannot stream. Reported, not done.
- **A smaller window or smaller tables** for short bodies (`windowBits` 9 to 13, `memLevel` 2 to 7): a state that is
  kept has nothing to gain from them, and the output grows.
- **A size hint for Brotli**: no difference that was measured for 170 B to 16 kB.
- **Brotli at quality 3** takes a third to a half less time than at 4, for 0.5 to 5 % more bytes. The package's default
  is 4, so it is 4 here. `{ brotli: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 3 } } }` sets it.
- **A `Map`** for what is remembered: 0.5 µs a request more.
- **To hold the first part of every body back**, not only where the length is declared: a route that writes and then
  waits, as server-sent events do, would have its first event sent late.

## What differs from the package

- **`Content-Length`** where the package sends chunks: the body was compressed in one piece, over uWS, and no middleware
  in front has wrapped `res.end()`. Only the client sees it: `res.getHeaders()` does not have it, so `morgan` writes `-`
  for it, as with the package.
- **`res.end()` returns the response** for a body in one piece, as Node.js documents it, where the package returns its
  stream.
- **A body below 4 kB (`br` 2 kB) has gone out when `end()` returns**: `res.writableEnded` is true then, and a response
  that is destroyed right after its `end()` arrives whole. With the package it is cut.
- **The first part of a body with a `Content-Length` below 64 kB** goes out with the next `write()`, `flush()` or
  `end()`, see above.
- **The callback** of `write()` and `end()` is called for a response that is not compressed. The package drops it
  always; for a compressed one it is dropped here too.
- **`writeHead(200, undefined, headers)`** sets the headers, as Node.js does. The package's `on-headers` loses them.
- **The order of two fields**: where a body of `res.send()` is not compressed, `Vary` comes before `ETag`, which the
  addon writes with the body.
- **No stream is made for a response that is closed already**, and the listeners for `'drain'` move to the stream when
  it is made, at the first part, not with the head.
- **A file above 64 kB that is not compressed**, by its type or for this client, is sent by the kernel as without the
  middleware. With the package it goes through `res.write()`.

## How behaviour was checked

- **Against the package**: `tests/express/compression.js`. Express 5.3.0 with `compression` 1.8.2 and this package with
  `express.compression()` get the same application and the same requests, and what everybody sees is compared. The
  client: the status, the headers, the decoded body, the trailers. The route: what `write()` and `end()` return, the
  events of the response in their order, and whether they come in the AsyncLocalStorage of the request. The filter and
  other middleware: the status and the headers when the head is written and at the end, the line of `morgan`, and the
  body that one in front gets from `write()` and `end()`.
  - The filter, for the 2,522 types of mime-db, with parameters and in capitals, and for what is no type.
  - Decisions at random: an `Accept-Encoding` of up to five encodings with right and wrong weights, 15 sets of options,
    `Vary`, `Cache-Control`, `Content-Length`, `Content-Encoding`, `HEAD`.
  - 84 responses that are written down: every way to answer, every condition above, options of zlib and of Brotli, also
    wrong ones, 204 and 304, ranges and files, a route that fails, that destroys the response, or that goes on when the
    client is gone, and `express-session`, `morgan`, `response-time`, `on-headers` and a second compression in front and
    behind.
  - Responses at random, of the same parts: up to 250 kB, in up to five pieces, with flushes and pauses.
  - What the comparison cannot show: that no stream is made for a body in one piece; that an event which is flushed
    arrives before the next is written; a client that does not read, and one that leaves while its body is compressed;
    `zstd`; node:http2; the addon's function with wrong arguments, and in a thread that ends while its jobs run.

  The responses go over uWS (on Bun its server) and over node:http, and on Node once more without the addon. By default
  these are 4,000 random ones over uWS, 1,000 over node:http and 20,000 decisions, and a quarter of it without the
  addon. Run on the code as it is: 12,000, 3,000 and 60,000, with each of Node 26, 24, 22 and Bun, and no difference.
  While it was written, 36,000 others over uWS on each of Node 22, 24 and Bun and 44,000 on Node 26: what they found is
  fixed, and is among the responses that are written down.
- **The package's own tests**, version 1.8.2, fetched and not changed, with `express.compression()` in the place of the
  package. 64 tests: the package itself passes 63, and has one pending. Over node:http 62 pass. "should destroy a
  compression stream created after the response closed" fails, as no such stream is made. Over uWS two more: "should
  transfer chunked" and "should remove Content-Length for chunked", as a body in one piece has its length.
- **The scenarios of `tests/express/compat` that use the package** (8, among them one with `helmet`, `cors` and
  `morgan`, `serverless-http`, and the streams of React), with `express.compression()` in its place: over node:http and
  without the addon all are as Express with the package. Over uWS six are, and two differ by the place of `Vary` before
  `ETag` alone.
- **Suites**, the counts of the untouched tree: Express's own, 1,261 tests on Node 26, 24 and 22 and the same 10
  failures on Bun; the scenarios against Express, 318 of 321 on Node 26, 24 and 22 and 200 on Bun, the rest only as
  `known.js` says; the repository's tests on Node 26, 24 and 22, Bun and C++; the other tests of `tests/express` on Node
  26; the type tests with one of its own. `tier-up.js` and `garbage.js` have four more kinds of request, and pass.
- **Memory**: the differential test on a build with AddressSanitizer and UndefinedBehaviorSanitizer, 11,000 random
  responses: no report. It passes on builds with gcc and with clang, for Node 22, 24 and 26. 50,000 jobs and 100,000
  calls in one process leave the resident memory where it was after the first 10,000 (61 MB).
- **Not run**: Windows, macOS, musl. Where Node.js does not export Brotli and zstd, node:zlib's one-shot functions take
  their place, which the runs without the addon and those on Bun go through.

## How it was measured

- **The server**: `benchslot`, the server on one CPU with its thread pool, the client on another; the subjects take
  turns within a round, each with a new server; 1.2 s to warm up and 1.5 s measured (2.5 and 4 s for 1 MB). The CPU is
  `process.cpuUsage()`, and the client checks the length of every response. The body of 1.6 kB is a user with a
  biography (1,624 B), those of the other sizes are lists of records with names, addresses, dates and sentences.
- **Functions**: 7 rounds in turn, each of some hundred calls, after warming up.
- **One body alone**: `process.cpuUsage()` and `process.threadCpuUsage()` around some hundred of them, one after the
  other.
- The machine is a Xeon E5-2696 v3 that others use at the same time.
- After the tables the code was changed in small things (a `Content-Length` of the application before `res.send()`, a
  response that is destroyed, callbacks, the order of the headers). That cannot be told from noise. The code of the
  tables and that of the tree in turn, 9 rounds, µs: 1.6 kB with `gzip` 69.4 (67.5–76.8) and 69.2 (65.3–104.2), with
  `br` 86.4 (82.8–94.6) and 90.1 (84.0–121.9); 16 kB 442 and 436, with `br` 579 and 579; 200 B 28.1 and 28.6.
