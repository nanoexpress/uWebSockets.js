# A request body that comes after its head (`express-body-after-head`)

Area: what the Express layer's own body parsers (`express.json()`, `express.urlencoded()`, `express.text()`,
`express.raw()`) cost when the body is not here yet with the head: `src/express/http.js`,
`src/express/lib/body-parser.js`, and under them a new function of the raw API, `req.collectBody()`
(`src/HttpRequestWrapper.h`, `docs/index.d.ts`). Tests: `tests/express/body-after-head.js` (new), a part of
`tests/flow.js`, two kinds of request in `tests/express/tier-up.js`.

Base: `c267d242` with the twenty-three trees that wait on it, `uWebSockets` at `269eb93` with its four. Engines: Node
26.15, 24.23 and 22.23, Bun 1.4.5. Nothing changed in `uWebSockets`.

## In short

A parser gets a body in one of two ways. One that came with the head of its request it gets whole, as one Buffer. For
any other the request became a `Readable` of Node, which copied and emitted every part, ended, was destroyed and
closed, while the parser listened and put the parts together. Over a network the second way is the common one: a body
longer than the first packet, a client that waits for `100 Continue`, a proxy that writes head and body apart.

Now such a request is no stream for as long as nobody but the parser reads it, and uWS puts the body together. JSON
`POST` through `express.json()`, Node 26, 32 connections, µs of CPU per request before → now, medians of 8 rounds
(ranges below):

| body | with the head | after it (`Expect: 100-continue`) | the rest a timer tick later | Express 5.3.0, the same three |
| --- | ---: | ---: | ---: | ---: |
| 219 B | 46.4 → 44.4 | 72.1 → 54.8 | 62.7 → 60.1 | 107.2, 126.4, 109.6 |
| 2 kB | 61.2 → 60.1 | 88.8 → 72.2 | 71.2 → 63.3 | 130.3, 148.3, 130.8 |
| 16 kB | 168.1 → 166.2 | 203.4 → 179.3 | 173.0 → 169.0 | 288.6, 326.8, 292.4 |
| 100 kB | 776.7 → 777.1 | 829.1 → 786.5 | 785.3 → 778.1 | 1,092.4, 1,135.6, 1,089.9 |

- With `100-continue`, 219 B cost 10.4 µs and 5,400 instructions more than with their head, where it was 25.7 µs and
  24,200. A second read costs the raw API as much (10.5 µs, 6,400 instructions), so what is left is not the layer's.
- A server on one core then answers 18,162 requests per second where it answered 13,808 (219 B), and 13,701 where it
  answered 11,075 (2 kB).
- A body in many parts gains most: 16 kB of text in 12 parts cost 226.9 µs where they cost 315.7, 1 MB 600.8 where it
  cost 893.2.
- Behind a middleware that awaits something, where a body that came with its head was a stream as well, such a request
  costs 52.4 µs where it cost 63.1.
- Nobody can tell, but for what is under "Known limits": 530,000 random requests, watched at random moments, gave the same
  events and states as before.

## Where it went

Instructions per request of 219 B of JSON on Node 26, from samples of the instruction counter, by what they ran in:

| | after its head, before | now | with its head |
| --- | ---: | ---: | ---: |
| V8 and Node in C++ | 25,392 | 19,064 | 19,559 |
| builtins of V8 | 17,378 | 11,071 | 9,800 |
| the addon, uWS | 15,698 | 15,886 | 15,126 |
| ticks and async resources of Node | 3,955 | 2,607 | 1,636 |
| streams and events of Node | 2,917 | 0 | 0 |
| `http.js` of the layer | 2,805 | 3,156 | 2,316 |
| `body-parser.js` of the layer | 1,961 | 1,313 | 1,004 |
| the rest of the layer | 3,815 | 3,606 | 3,325 |
| libc | 1,766 | 1,176 | 1,099 |

The stream itself is 2,917 of the 18,000 that went. The rest is what it has V8 do: the objects of a `Readable` and its
state, an ArrayBuffer and a view for each part, the look-ups of listeners, and four ticks with their async resources (five on
Node 22), of which three (four) are left.

## What changed

### No stream while nobody looks

The layer knew half of this already. `req._readableState`, which every method of a stream reads first, is an accessor
on the prototype of the requests that makes the stream when somebody first asks for it, and a body that came with its head
is given to the parser before anybody has.

For a body that is still to come, `_awaitBody()` (`src/express/http.js`) now makes the request look like a stream that
the parser reads, without one: it has the parser's real listeners in its table of listeners, and what the parser needs to
get the parts and the end. So there is always one of two:

- **Nobody looks.** The parts go to the parser, and in the tick in which `'end'` would have come it makes `req.body` and
  calls `next()`; a tick later comes `'close'`, for whoever listens by then.
- **Somebody looks**: adds a listener, pipes, iterates, pauses or destroys the request, reads `req.readableFlowing`, gives
  it to a second parser. All of these read `req._readableState`, so the stream is made then, in the state it would
  have by now, with what uWS has collected so far given to the parser first. From there everything goes the old way.

The state it would have by now is one of these, and each was read from the streams of Node 22, 24, 26 and Bun, bit by
bit, before it was written down:

| when somebody looks | they find a stream that |
| --- | --- |
| in the handler, behind the parser | is to flow from the next tick on |
| while the body comes | flows, and has given what came |
| when its last part has come | has its end to give in this tick |
| in the route, called by the parser | has ended |
| after that | is destroyed (on Node 22 a tick before it is closed), then closed |

It is a stream from the start, as before, whenever something is out of the ordinary: a body without a declared length, one
that is compressed or longer than the limit, a listener that was there before the parser, one of the ten methods a stream
calls replaced by a tool (`req.emit`, `req.push`, …). And it becomes one on the way when the body is not what was
declared, when the client leaves, and when the response ends first.

### uWS puts the body together

`req.collectBody(maxSize, handler)` is to `req.onData()` what `res.collectBody()` is to `res.onData()`: the handler is
called once, when all of the body is here. Two things are new, and the layer needs both. `take()` of the object it returns
gives what has come at any time, into a view or as an ArrayBuffer; and `onData(handler)` of that object has the rest come
in parts. So the layer can let uWS collect, and still hand out the parts as soon as somebody wants them.

```js
const body = req.collectBody(1024 * 1024, () => {
  const value = JSON.parse(Buffer.from(body.take()).toString());
  …
});
// longer, or of no declared length
if (!body) res.writeStatus('413 Content Too Large').end();
```

JavaScript then runs once for a body, not once for each part. It holds at most twice the memory of what has come, however
much a client declares, and a large body that came in several parts becomes the Buffer without another copy.
`res.collectBody()` would not do: it gives nothing before the end, and is gone with the response.

What it is worth beside the first half, with the layer as it is and with the same code made to take the parts (Node 26, 8
rounds):

| | parts given to JavaScript | collected by uWS | instructions: parts | collected |
| --- | ---: | ---: | ---: | ---: |
| JSON, 219 B, `100-continue` | 66.7 (62.7–97.4) | 60.8 (54.1–87.7) | 68.3 | 62.2 |
| JSON, 219 B, the rest a tick later | 61.9 (56.5–77.3) | 60.9 (58.2–75.9) | 69.9 | 62.9 |
| text, 16 kB in 4 parts | 127.9 (111.0–138.0) | 100.3 (93.3–112.1) | 108.7 | 77.0 |
| text, 16 kB in 12 parts | 264.3 (243.7–281.5) | 212.3 (199.8–237.2) | 184.8 | 106.1 |

JavaScript gets the parts as before, and only the stream is saved, where a timer watches the connection (`req.setTimeout()`,
`server.timeout`), since each part starts it anew, and where the parser starts once the handler of uWS has returned, as behind
a middleware that awaits something: the body is on its way to the layer by then.

## Numbers

CPU per request in µs, medians of 8 rounds with the lowest and highest, and thousands of user-space instructions per
request. JSON, Node 26:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| 219 B | with the head | 46.4 (41.8–48.9) | 44.4 (42.3–46.4) | 56.8 | 56.5 |
| | after it, `100-continue` | 72.1 (66.9–79.0) | 54.8 (49.8–55.8) | 81.0 | 61.9 |
| | the rest a tick later | 62.7 (60.5–67.9) | 60.1 (57.0–69.5) | 84.6 | 63.2 |
| 2 kB | with the head | 61.2 (56.7–64.2) | 60.1 (57.8–61.8) | 150.7 | 150.3 |
| | after it, `100-continue` | 88.8 (82.3–92.9) | 72.2 (68.6–75.9) | 176.3 | 156.4 |
| | the rest a tick later | 71.2 (69.0–78.1) | 63.3 (56.9–87.6) | 178.2 | 157.7 |
| 16 kB | with the head | 168.1 (159.1–178.6) | 166.2 (160.4–174.0) | 906.0 | 905.2 |
| | after it, `100-continue` | 203.4 (198.5–258.5) | 179.3 (172.8–194.9) | 959.9 | 915.2 |
| | the rest a tick later | 173.0 (162.7–205.9) | 169.0 (161.4–176.4) | 912.8 | 906.7 |
| 100 kB | with the head | 776.7 (761.4–863.9) | 777.1 (757.0–822.6) | 5,441.3 | 5,442.9 |
| | after it, `100-continue` | 829.1 (802.5–1,072.5) | 786.5 (773.8–810.3) | 5,468.4 | 5,406.6 |
| | the rest a tick later | 785.3 (762.9–831.2) | 778.1 (758.6–813.2) | 5,450.9 | 5,452.2 |

In the third way the server waits between the two halves, with time to sleep: 70 % of a core. Most of what that costs
is waking up, which the raw API pays as well (53.5 µs where it takes 24.4 with the head), so on Node 26 the 21,400
instructions saved at 219 B do not show in the time beyond its spread. With 2 kB, and on Node 24 and 22, they do.

JSON, Node 24:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| 219 B | with the head | 47.1 (43.4–53.2) | 47.4 (45.8–49.6) | 57.1 | 56.8 |
| | after it, `100-continue` | 76.7 (68.7–79.6) | 58.5 (54.4–61.2) | 81.7 | 62.8 |
| | the rest a tick later | 66.3 (63.4–70.4) | 61.6 (57.6–62.8) | 86.1 | 63.0 |
| 2 kB | with the head | 63.4 (59.0–86.0) | 61.9 (57.7–66.6) | 150.0 | 148.9 |
| | after it, `100-continue` | 91.2 (87.4–99.5) | 72.7 (69.1–77.5) | 173.9 | 155.0 |
| | the rest a tick later | 75.0 (72.0–81.1) | 63.7 (60.1–79.9) | 175.9 | 156.0 |
| 16 kB | with the head | 174.6 (166.1–182.3) | 173.2 (168.0–206.3) | 900.5 | 901.3 |
| | after it, `100-continue` | 205.7 (198.6–212.7) | 183.6 (174.4–191.5) | 928.6 | 906.5 |
| | the rest a tick later | 177.0 (170.2–186.4) | 173.3 (170.4–183.5) | 901.4 | 899.0 |
| 100 kB | with the head | 823.9 (790.4–848.2) | 815.1 (793.9–832.9) | 5,426.9 | 5,428.2 |
| | after it, `100-continue` | 903.8 (854.7–1,067.1) | 838.3 (808.5–1,014.2) | 5,432.0 | 5,392.0 |
| | the rest a tick later | 825.3 (794.1–877.9) | 811.3 (781.1–859.1) | 5,442.3 | 5,441.1 |

JSON, Node 22:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| 219 B | with the head | 49.8 (47.6–58.7) | 51.2 (46.9–64.6) | 57.4 | 57.0 |
| | after it, `100-continue` | 81.3 (79.8–97.2) | 66.7 (61.8–86.2) | 87.7 | 68.3 |
| | the rest a tick later | 72.5 (68.7–81.9) | 65.4 (61.0–73.8) | 89.3 | 68.0 |
| 2 kB | with the head | 65.4 (61.9–87.0) | 65.8 (63.1–69.8) | 150.1 | 149.5 |
| | after it, `100-continue` | 100.8 (97.6–108.5) | 81.3 (79.5–86.8) | 181.9 | 162.4 |
| | the rest a tick later | 80.3 (74.9–84.0) | 69.6 (66.3–74.9) | 167.1 | 162.4 |
| 16 kB | with the head | 179.7 (173.1–193.8) | 175.5 (173.0–189.7) | 904.7 | 903.8 |
| | after it, `100-continue` | 216.8 (209.7–235.5) | 197.9 (191.2–223.8) | 936.1 | 914.1 |
| | the rest a tick later | 178.5 (174.7–183.1) | 178.0 (172.5–188.1) | 904.7 | 903.7 |
| 100 kB | with the head | 859.1 (831.1–1,000.6) | 845.5 (818.2–1,669.5) | 5,479.8 | 5,465.3 |
| | after it, `100-continue` | 893.5 (876.2–1,029.8) | 858.8 (845.8–912.5) | 5,517.7 | 5,478.2 |
| | the rest a tick later | 854.3 (826.8–973.7) | 842.5 (814.8–909.4) | 5,494.4 | 5,478.3 |

The other parsers, Node 26:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| `urlencoded()`, 219 B | with the head | 50.3 (46.9–59.0) | 50.9 (43.8–63.0) | 72.7 | 72.3 |
| | after it, `100-continue` | 78.0 (71.3–88.4) | 58.4 (54.7–74.5) | 98.4 | 77.3 |
| | the rest a tick later | 67.9 (61.0–75.6) | 61.2 (56.8–68.8) | 98.9 | 80.3 |
| `urlencoded()`, 16 kB | with the head | 108.9 (101.8–151.9) | 111.4 (100.9–117.4) | 360.7 | 360.1 |
| | after it, `100-continue` | 139.4 (128.4–147.2) | 119.9 (109.5–143.3) | 393.3 | 375.7 |
| | the rest a tick later | 112.6 (106.6–118.8) | 118.0 (106.9–125.9) | 362.5 | 360.7 |
| `text()`, 219 B | with the head | 41.2 (39.8–47.4) | 39.9 (37.8–45.1) | 44.5 | 44.0 |
| | after it, `100-continue` | 67.7 (62.6–72.0) | 52.0 (50.0–56.6) | 68.8 | 49.7 |
| | the rest a tick later | 61.0 (59.9–65.3) | 57.0 (54.5–58.4) | 72.7 | 51.1 |
| `text()`, 16 kB | with the head | 53.7 (50.4–58.7) | 51.9 (48.0–57.7) | 51.5 | 51.1 |
| | after it, `100-continue` | 83.8 (72.9–91.7) | 64.0 (60.8–77.0) | 78.9 | 61.7 |
| | the rest a tick later | 73.4 (69.8–82.5) | 61.3 (57.0–66.9) | 81.2 | 65.5 |
| `text()`, 16 kB | in 4 parts | 135.4 (124.0–138.4) | 112.1 (98.4–128.5) | 119.7 | 77.2 |
| | in 12 parts | 315.7 (286.9–342.1) | 226.9 (173.0–245.9) | 219.4 | 104.6 |
| `text()`, 100 kB | in 8 parts | 286.3 (275.1–357.7) | 242.8 (220.9–254.6) | 299.6 | 144.1 |
| `text()`, 1 MB | in one write | 893.2 (754.8–1,242.8) | 600.8 (574.9–1,324.9) | 692.3 | 298.7 |
| | in 4 parts | 883.5 (786.9–1,044.2) | 600.4 (570.3–767.6) | 375.0 | 276.1 |

Behind `app.use(async (req, res, next) => { await null; next(); })`, JSON, Node 26, 9 rounds. There the parser starts when
the handler of uWS has returned, and gets no body whole any more, not even one that came with its head:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| 219 B | with the head | 63.1 (60.8–67.7) | 52.4 (47.6–59.9) | 76.4 | 63.3 |
| | after it, `100-continue` | 77.9 (72.3–134.6) | 65.5 (61.7–87.9) | 82.0 | 69.5 |
| | the rest a tick later | 67.0 (65.8–72.7) | 62.9 (58.7–77.4) | 85.2 | 71.0 |
| 2 kB | after it, `100-continue` | 91.5 (86.5–121.7) | 84.7 (78.9–115.7) | 176.1 | 164.3 |

The raw API, for the same request answered by hand, with `res.onData()`, Node 26: 24.4 µs (23.2–26.9) with the head, 34.9
(32.3–37.4) after it with `100-continue`, 53.5 (47.6–57.4) with the rest a tick later; 36,200, 42,600 and 42,700
instructions.

## What it costs elsewhere

Node 26, 8 rounds:

| | before | now | instructions before | now |
| --- | ---: | ---: | ---: | ---: |
| JSON, 219 B in one chunk (`Transfer-Encoding: chunked`), with the head | 61.4 (57.0–68.0) | 59.8 (56.3–70.6) | 78.1 | 78.5 |
| the same after the head | 62.7 (59.4–87.3) | 66.8 (59.6–88.9) | 78.7 | 79.2 |
| 2 kB in one chunk, after the head | 77.7 (70.7–83.1) | 77.9 (72.7–86.3) | 171.6 | 172.7 |
| 219 B, `100-continue`, and a listener for `'end'` added behind the parser | 76.4 (72.8–84.9) | 75.9 (73.3–95.7) | 82.4 | 82.2 |
| 2 kB, the same | 93.4 (84.5–97.0) | 88.9 (85.9–97.2) | 178.8 | 176.4 |

A body without a declared length is read as a stream, as before, and pays about half a percent more instructions for the
checks in front of it. A request that somebody looks at while the parser waits costs what it did: its stream is made later,
and once.

The 21 scenarios of `benchmark/express`, 100 connections, Node 26, with the base as its own subject. Each ran in both orders,
seven windows of 3 s each time, CPU per request in µs and instructions per request over all of them:

| scenario | before | now | instructions before | now |
| --- | ---: | ---: | ---: | ---: |
| `text` | 20.70 (18.93–33.42) | 21.62 (18.56–33.95) | 21,891 | 21,914 |
| `json` | 23.17 (22.15–29.92) | 23.82 (22.97–32.61) | 25,387 | 25,481 |
| `params` | 24.76 (21.82–33.14) | 25.08 (22.79–27.80) | 25,450 | 25,411 |
| `query` | 27.95 (25.00–34.65) | 27.31 (25.18–37.57) | 39,094 | 39,028 |
| `headers` | 29.01 (24.92–36.64) | 30.09 (26.68–32.75) | 36,702 | 36,639 |
| `middleware` | 23.77 (22.73–45.96) | 23.78 (21.11–26.69) | 23,335 | 23,349 |
| `router` | 25.60 (22.76–38.41) | 26.99 (24.03–33.36) | 27,823 | 28,634 |
| `cookies` | 31.72 (28.77–36.93) | 31.15 (27.71–37.02) | 38,417 | 38,330 |
| `post-json` | 45.89 (42.06–51.72) | 45.80 (44.18–51.30) | 49,635 | 49,100 |
| `static` | 70.93 (68.48–76.60) | 73.07 (69.04–85.15) | 70,710 | 70,726 |
| `static-304` | 38.27 (33.48–54.27) | 38.24 (35.11–40.39) | 59,447 | 67,723 |
| `static-64k` | 128.9 (103.2–199.8) | 141.1 (101.7–196.8) | 73,267 | 73,127 |
| `static-1m` | 242.6 (222.8–370.4) | 237.8 (222.8–393.8) | 78,631 | 80,099 |
| `static-32m` | 4,815 (4,417–5,616) | 4,754 (4,464–4,983) | 237,423 | 239,900 |
| `static-range` | 287.5 (235.7–406.1) | 251.3 (230.8–412.2) | 93,907 | 101,758 |
| `sendfile` | 82.75 (76.69–105.2) | 80.62 (75.65–90.12) | 80,130 | 79,925 |
| `buffer` | 36.92 (34.38–40.21) | 38.80 (36.38–48.86) | 121,956 | 121,955 |
| `conditional` | 34.39 (32.04–41.60) | 34.07 (32.69–40.03) | 42,989 | 42,908 |
| `not-found` | 23.23 (22.11–28.07) | 22.64 (20.97–27.24) | 29,144 | 28,859 |
| `write` | 18.39 (17.79–20.32) | 19.28 (17.55–24.01) | 19,673 | 19,663 |
| `json-100k` | 370.3 (358.8–492.9) | 387.7 (356.7–527.1) | 2,344,140 | 2,344,467 |

The mean of the 21 ratios of CPU time is 1.00, and the instructions are the same within 1 % wherever they hold still. They
do not for files of 1 MB and more, where they depend on how much the kernel takes at once, nor for two scenarios in which a
process settles at one of two levels, before as now: `router` at 27,900 or 28,700, and `static-304` at 60,000 or 67,000 (4
of 16 starts before, 6 of 16 now; it takes as long at either, 35.9 µs before and 36.5 now). The harness starts one server
for a scenario and measures it seven times, so its time columns also show what two processes of the same code differ by:
over ten starts each `router` took 25.0 µs (22.9–28.0) before and 25.4 (22.8–28.0) now, over eight `conditional` 33.8
(32.1–38.9) and 32.3 (30.9–37.0).

## Bun

There the first half applies and the second does not: the body of a request is a stream of Bun's own, and `src/bun.js` has
neither `req.onData()` nor what it returns. Bun 1.4.5, JSON, 9 rounds behind 20 s of warm-up (after 5 s two starts of one
server differ by more than what is compared here); each size ran on its own, so compare along the rows:

| body | comes | before | now | instructions before | now |
| --- | --- | ---: | ---: | ---: | ---: |
| 219 B | with the head | 86.7 (77.2–91.7) | 85.5 (74.2–101.4) | 80.7 | 76.9 |
| | after it | 89.2 (83.1–100.0) | 83.9 (74.0–95.7) | 92.8 | 84.7 |
| | the rest a tick later | 88.3 (85.0–98.0) | 81.6 (74.6–90.1) | 92.0 | 84.9 |
| 2 kB | with the head | 71.4 (68.2–117.9) | 70.2 (64.7–84.2) | 167.4 | 163.7 |
| | after it | 123.5 (118.4–130.0) | 118.1 (113.4–125.0) | 226.4 | 223.8 |
| | the rest a tick later | 125.6 (121.8–138.7) | 120.7 (115.7–159.6) | 229.3 | 232.4 |
| 16 kB | with the head | 224.0 (169.1–239.5) | 219.6 (161.6–301.0) | 836.3 | 825.3 |
| | after it | 268.5 (169.9–320.3) | 252.2 (167.4–281.6) | 875.7 | 868.6 |
| | the rest a tick later | 274.0 (173.4–319.4) | 252.3 (166.6–265.9) | 896.2 | 874.9 |

A small body takes 8 to 9 % fewer instructions when it comes after its head; in time every row is inside its spread, the medians
all on the same side. What a body longer than a packet costs more there, 50 µs, is Bun's stream: the adapter alone, with
`res.onData()`, takes 43.3 µs (42.3–71.3) for 2 kB with the head and 96.2 (92.4–121.1) after it. `request.arrayBuffer()`
would have Bun put the body together, but gives nothing before the end, so somebody who looks on the way could not get the
parts. So it was left at that.

## Known limits

Between the parts that uWS collects no JavaScript runs, so two things are noticed only when the body is here. Both then get
all of it as one part, where they got the parts from that moment on:

- one of the ten methods replaced by assignment **while the body comes** (`req.emit = …` in a timer; before the parser, or
  in the same tick, it is noticed at once);
- a listener put on past the methods of the request (`EventEmitter.prototype.on.call(req, 'data', …)`).

While there is no stream, `console.log(req)` shows other private fields, and a hook of `async_hooks` sees fewer ticks and
resources.

Found on the way, and left as it is, since it is so without this change:

- a listener added in the handler right behind the parser gets `'data'`, `'end'` and `'close'` on Express, and here when the
  body comes after its head; of a body that came whole with its head it gets `'close'` alone;
- `req.eventNames()` of a request that nobody listens to threw (`Reflect.ownKeys called on non-object`); on Express it is
  `[]`. That one is fixed since: it is `[]` here too, and of a response as well.

## Checked

- `tests/express/body-after-head.js` (new) draws requests from a seed and serves each twice, by this code and by a
  reference: the body in up to 24 random pieces, with the head or after it, longer or shorter than declared, chunked, with
  trailers, cut off by a reset or an end at any piece, behind `100-continue`, with the next request in the same packet; the
  parser started in the handler, or up to two turns of the event loop later. Up to five things out of 25 are done to each, at
  random moments before, between and after the pieces, in the handler, in ticks, microtasks and immediates: listeners put on
  in five ways and taken off, the parser's own taken off, `pipe()`, `pipeline()`, `finished()`, `for await`, `pause()`,
  `resume()`, `read()`, `setEncoding()`, `destroy()` of the request and the socket, events emitted by hand, methods replaced,
  a second parser, an early answer, timeouts. What every listener and callback got, in which order and AsyncLocalStorage, what
  the request and the bits of its stream's state looked like, and the bytes the client got must be the same. Requests that
  nobody looks at must have had no stream.

  Against the code before this change: **530,000 requests, 5.35 million entries, no difference**. Over TCP 150,000 on Node 26,
  100,000 each on Node 24 and 22, 50,000 on Bun; over TLS 50,000, 30,000, 30,000 and 20,000. By itself, as in the repository,
  the test takes for reference the same build with the stream made at once.
- The new raw functions: 104 checks in `tests/flow.js` over TCP and TLS (0 bytes to 8 MB, held back, taken as it comes, given
  over to `onData()`, left by the client, closed in the handler, called wrongly). Under the address and the undefined-behaviour
  sanitizer on Node 26: those, 24,000 requests of the random test, 6,000 requests with random sequences of these functions and
  garbage collections between them, and `tests/api.js`, `raw.js`, `request.js`, `respond.js`, `connection.js` and
  `protocol.js`; no report.
- Built with gcc and clang for Node 22, 24 and 26. With clang on each: 13,000 requests of the random test, `tests/flow.js`,
  `tests/request.js`.
- Express's own suite: 1261 of 1261 on Node 22, 24 and 26, 1251 on Bun. The harness: 318 of 321 scenarios the same and 3 as
  `known.js` says on Node 22, 24 and 26, 310 and 11 over TLS; on Bun the scenarios that differ are those that differed. The
  suites of the raw API pass on Node 22, 24 and 26 and on Bun.
- 18 scenarios of time and end — `requestTimeout`, `req.setTimeout()`, `server.close()`, `closeAllConnections()`, an upgrade,
  `'checkContinue'`, clients that leave — give the same transcript as before on Node 22, 24 and 26 and on Bun (but for one
  line on Node 24, about bytes right behind an upgrade, that comes out either way from one run to the next, before as now).
- `tests/express/tier-up.js` and `tests/express/garbage.js`, with two kinds of request more (a body behind `100-continue`, and
  one that somebody listens to), pass on Node 22, 24 and 26.

## Method

The application is a parser and a route that answers one number of `req.body`; the client keeps one request in flight on each
of 32 connections and compares every answer. "After it" sends the head with `Expect: 100-continue`, and the body when the 100
is here. "The rest a tick later" sends the head with the first 1,000 bytes, or half of the body if that is less, and the rest
by a timer of 1 ms. In parts, each part comes by the same timer. Before and now are two copies of `dist/`, both release
builds of gcc, that take turns on the same two reserved cores, with a new server each time: 5 s of warm-up, 2.5 s measured.
CPU is what the server process used, user and system, by its answers; instructions are those in user space
(`perf_event_open`). Express ran by itself, 4 rounds. The functions were sampled with the same counter every 50,021
instructions and named from `--perf-basic-prof`.
