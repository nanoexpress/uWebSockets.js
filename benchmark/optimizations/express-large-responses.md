# Express layer: large responses (`express-large-responses`)

Area: what a large body costs the Express layer (`src/express/`) beyond the same answer by hand on uWS: the hash of its
`ETag`, the memory of V8 it stays in, and a client that reads it slowly.
Changed: `src/express/response.js`, `http.js`, `router.js`; `src/addon.cpp`, `src/HttpResponseWrapper.h`,
`src/Utilities.h`, `src/bun.js`, `src/index.js`; `uWebSockets/src/AsyncSocketData.h`; `docs/index.d.ts`,
`docs/express.md`; `benchmark/express/app.js` (`BENCH_FAST_ETAG`). Tests: `tests/express/fast-etag.js`,
`tests/express/large-bodies.js` and `tests/types/extensions/fast-etag.ts` (new), cases in `tests/respond.js`,
`tests/strings.js`, `tests/express/no-addon.js`, `tests/types/uws/respond-with-etag.ts` and
`uWebSockets/tests/HttpResponse.cpp`. "Before" is the tree `3a296914` untouched, that of the commit
"tests/express/lifecycle.js: a client of a probe ends by itself". Node 26.15, 24.23 and 22.23, Bun 1.4.5, gcc 14.2; for
the checks also clang 18 and the sanitizers.

## In short

| | before | now |
| --- | --- | --- |
| the tag of `res.send()` and `res.json()` | the SHA-1 of the body: a third of a response of 100 kB | the same by default; `app.set('etag', express.fastETag)` gives one with XXH64, at a fourteenth of the cost |
| 100 kB of JSON, CPU per response, raw uWS 216 µs | 391 µs with the default tag, 251 µs with none | 361 µs; 240 µs with the fast tag; 236 µs with none |
| the gap to raw uWS that had no name | every request put one closure into V8's old generation, which kept the request, the response and its body until the next full collection | none does; the server takes 66 MB instead of 120 to 200 MB |
| a `Buffer` of 1 MB to 200 clients that read 1 MB/s | a copy of it waits in uWS for each client: 241 MB at the peak | it is sent from where it is: 70 MB (Express 81 MB) |
| `'finish'` of such a response | at once, sent or not | when the last of it has gone to the kernel, as on node:http |

## 1. A tag that costs little

Express takes a function for its setting `etag`, called as `fn(body, encoding)`. The package exports one:

```js
app.set('etag', express.fastETag);
```

The layer knows that function. It does not call it for each response but hands the body to uWS with the same call as
for the default tag, `res.respondWithETag()` with a new last argument `fast`: the body is encoded once, hashed and
sent. Where that call cannot be used (a conditional GET, a HEAD, a wrapped `res.end()`), it calls the function, which
makes the same tag with `uWS.etag(body, true, true)`. Anybody else can call it too, Express 5 itself with this package
installed: an application that goes back to Express keeps the line or drops it.

The tag is `W/"<length in hex>-<16 hex digits>"`: weak, in the form of Express's, with the 64 bits of XXH64 and no seed,
so that every worker and every restart has the same tag for the same body. Everything else is as with the default:
`req.fresh` and the 304, an `ETag` that the application sets, the tags of files. The default is what it was, byte for
byte.

**The hash is not cryptographic.** Whoever chooses what a body consists of can make two bodies with the same tag. That
is no matter where a tag tells whether the server's own content has changed, and the documentation says so; for anything
else there is the default.

**On Bun** the same tag comes from `Bun.hash.xxHash64`. **Where the addon does not load** (`UWS_NO_ADDON`), the
function returns the default tag: Node has no such hash, and XXH64 in JavaScript needs BigInt, which hashed 35 to
42 MB/s here, a twentieth of the SHA-1 of `node:crypto`.

### Which hash

Candidates had to be at least 64 bits, the same on every processor, in Bun, and short enough to write here from a public
specification, as no dependency and no copied code was to come in. Each compiled with gcc `-O3`; ns per body, medians:

| bytes | SHA-1 (BoringSSL) | **XXH64** | XXH3, AVX2 / SSE2 / scalar | wyhash | rapidhash |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 13 | 126 | **11** | 4 / 4 / 4 | 5 | 5 |
| 1,024 | 1,443 | **101** | 45 / 74 / 129 | 58 | 60 |
| 8,192 | 10,500 | **745** | 340 / 505 / 998 | 445 | 427 |
| 100,000 | 126,605 | **8,955** | 4,043 / 6,015 / 11,950 | 5,412 | 5,416 |
| 1,048,576 | 1,329,875 | **93,956** | 45,385 / 63,122 / 125,081 | 59,307 | 59,021 |

- **XXH64** won. The code here is 44 lines, and as fast as the reference implementation (8,955 ns for the 100 kB).
  It has one path, of plain 64-bit arithmetic: the same speed with and without AVX2, and nothing to choose on arm64.
  Its 9 µs are 4 % of a response of 100 kB.
- **XXH3** is twice as fast, but only with AVX2. To be as fast everywhere it needs a path for each instruction set, and
  its specification is several times as long. It would save another 5 µs of 240.
- **wyhash** and **rapidhash**: what `Bun.hash` computes under these names is not what their present sources do, so the
  tag would not be the same on both engines.

### What it gives

Node 26, 100 connections, 8 starts of each server in turn, each measured for 2 s after 3.7 s of load; the median
(min–max). "None" is `app.disable('etag')`.

| CPU µs per response | raw uWS | default tag, before | now | fast tag | none, before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 13 bytes of text | 8.7 (8.3–9.5) | 17.3 (16.6–19.4) | 18.8 (18.1–23.2) | 17.9 (17.1–19.8) | 19.7 (18.1–24.8) | 18.8 (17.2–23.8) |
| 98 bytes of JSON | 10.5 (10.3–12.6) | 22.2 (21.2–25.3) | 22.3 (20.9–26.7) | 21.5 (19.5–23.5) | 23.0 (21.0–24.5) | 23.0 (21.1–24.8) |
| 8 kB `Buffer` | 11.7 (11.5–12.4) | 33.1 (31.4–34.8) | 33.6 (32.5–36.2) | 22.1 (20.8–23.2) | 22.4 (19.9–22.7) | 21.5 (20.2–22.4) |
| 100 kB of JSON | 216 (211–223) | 391 (385–404) | 361 (354–374) | 240 (237–313) | 251 (247–259) | 236 (231–240) |

| instructions per response | raw uWS | default tag, before | now | fast tag | none, before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 13 bytes of text | 7,014 | 21,672 | 21,720 | 19,228 | 23,130 | 23,848 |
| 98 bytes of JSON | 8,859 | 25,188 | 25,235 | 21,825 | 25,719 | 26,530 |
| 8 kB `Buffer` | 7,687 | 121,281 | 121,799 | 28,401 | 23,809 | 24,800 |
| 100 kB of JSON | 1,161,949 | 2,432,970 | 2,327,468 | 1,235,023 | 1,223,765 | 1,173,480 |

| responses per second | raw uWS | default tag, before | now | fast tag | none, before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 13 bytes of text | 115,205 | 57,918 | 52,994 | 56,032 | 50,784 | 53,514 |
| 98 bytes of JSON | 95,034 | 44,947 | 44,641 | 46,312 | 43,284 | 43,310 |
| 8 kB `Buffer` | 85,165 | 30,085 | 29,631 | 45,183 | 44,646 | 46,575 |
| 100 kB of JSON | 4,658 | 2,560 | 2,775 | 4,157 | 3,986 | 4,242 |

For 8 kB and for 100 kB the fast tag takes a third off the CPU of a response, which then costs what one without a tag
does. For 13 bytes it saves 2,500 instructions of 21,700, and no time that can be measured: the starts of one and the
same server differ by 15 % and more (section 2 has more on that).

Bun 1.4.5, 100 kB of JSON: 417 µs with the default tag, 278 with the fast one, 260 with none.

## 2. Where the 19 µs went

With the tag off, 100 kB of JSON took the layer the instructions of the answer by hand and 19 µs more. The calls into
the kernel are the same on both sides: one `recv` per request, and two `send`s, the head alone and then the body (one
for a response of up to 16 kB), none of which had to be repeated. Two things were different.

### A closure that V8 keeps in its old generation

`router.handle()` makes one `next()` for each request:

```js
this.next = (err) => advance(this, err);
```

V8's parser takes a function that is written directly on the right of an assignment to a property for a method
that will stay, as in `Foo.prototype.bar = function () {}`, and has every closure made there allocated in the old
generation. A young collection does not look whether an object of the old generation is still in use: it takes what
such an object refers to as alive. So each closure, long dead, kept its request, its response and the body it sent;
they were copied twice and moved to the old generation themselves, until a full collection. Bytes per object that end
up there, with and without a variable in between:

| | Node 26 | Node 24 | Node 22 |
| --- | ---: | ---: | ---: |
| `this.next = (err) => …` | 211 | 210 | 215 |
| `const next = (err) => …; this.next = next` | 0 | 1 | 0 |

(A method, `bind()` and a function inside an object literal do not have it either.) It is the one such place of the
layer that runs for each request. With the variable, 21 kinds of requests, from a text to a render, leave 2 to 3 bytes
each in the old generation, where they left 1,100 to 2,600, and the server of the benchmark makes no full collection
under load. It takes 66 MB where it took 121 MB, or 198 with bodies of 100 kB, and asks the kernel for fresh memory less
often: page faults per response of 100 kB go from 0.9 to 0.1.

The same change was found from the side of request bodies, and
[express-young-generation.md](express-young-generation.md) has what it gives there, a second cause of the same kind (the
table of listeners a socket had) and `tests/express/garbage.js`, which fails when a request outlives a young collection.

### The body as a string

A string above 16,384 characters was made a `Buffer` by `res.send()`, as writing it twice in the addon cost more. The
addon measured such a string first, with V8, and then had V8 write it. It writes strings itself since its own encoder
came (x64, Node 24 and later), and does that now for every length, in one pass into room for the longest result, of
which the rest is given back. For 100 kB, µs:

| | V8 in the addon, before | now | `Buffer.from()` | `Buffer.byteLength()` |
| --- | ---: | ---: | ---: | ---: |
| Node 26, ASCII | 7.1 | 5.3–6.6 | 16.5 | 2.2 |
| Node 26, Latin-1 | 132 | 27.5 | 30.6 | 2.4 |
| Node 26, two-byte | 267 | 46 | 62 | 12 |
| Node 24, ASCII | 20.9 | 5.5 | 45.4 | 31.5 |
| Node 24, Latin-1 | 91.8 | 28.1 | 61.9 | 31.5 |
| Node 24, two-byte | 209 | 46.6 | 353 | 110 |

So `res.send()` leaves strings of any length to the addon there, and to Bun. On Node 22 and on arm64, where V8 writes,
the limit stays. Node 24 counts the bytes of a string slowly (31 µs for 100 kB), so the layer no longer asks where uWS
makes the tag: uWS knows the length, and the `Content-Length` that `res.get()` gives afterwards is read from the tag.

### Before and after

No tag, Node 26, 4 starts of 2 windows each: µs of CPU per response (min–max), in user space + in the kernel; memory.

| | raw uWS | layer, before | layer, now |
| --- | ---: | ---: | ---: |
| 8 kB `Buffer` | 12.8 | 22.3 (21.7–23.1), 11.6 + 10.4, 125 MB | 22.7 (21.8–24.3), 12.0 + 10.7, 65 MB |
| 100 kB of JSON | 215.1 (211.6–230.1), 185.4 + 32.1 | 247.6 (229.1–278.5), 211.2 + 35.5, 207 MB | 232.2 (227.1–238.8), 197.3 + 34.6, 70 MB |
| 1 MB of JSON | 2,094 (2,077–2,146) | 2,335 (2,290–2,365), 2,099 + 239, 167 MB | 2,104 (2,086–2,203), 1,846 + 267, 67 MB |

100 kB of JSON with each tag, CPU µs per response:

| | raw uWS | default tag, before | now | fast tag | no tag, before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node 26 | 216 | 391 (385–404) | 361 (354–374) | 240 (237–313) | 251 (247–259) | 236 (231–240) |
| Node 24 | 463 | 660 (649–684) | 601 (594–610) | 473 (459–479) | 517 (495–533) | 496 (487–548) |

What is left, 10 to 20 µs, does not grow with the body: the gap is the one of a response of 13 bytes, plus reading the
layer's code and data into the cache again, which a large body has pushed out (3,000 more misses of the second-level
cache per response). For the 8 kB buffer there is nothing else: its gap of 10 µs is that of the 13 bytes.

**Small responses** gain the memory and pay for it. A young generation that nothing survives stays at its smallest,
2 MB here, where the closures had made it grow to more than ten times that. So V8 collects it once per 1,000 responses
of 13 bytes and not once per 13,500: 0.2 ms each time, 0.2 µs per response. With six functions of middleware there are
also 100 more misses of the instruction cache per response, of 1,200; what causes them was not found. Over 60 starts of
each server the 13 bytes took 19.7 µs (17.5–25.6) before and 20.3 (18.2–33.8) now, the mean of the 60 differences
0.9 ± 0.7 µs (95 %). The other scenarios of the benchmark, default tag, 6 starts, CPU µs per response:

| | before | now | | before | now |
| --- | ---: | ---: | --- | ---: | ---: |
| parameters | 20.2 | 21.6 | static, 1 kB | 67.7 | 68.3 |
| query | 23.4 | 24.6 | static, 304 | 31.5 | 32.1 |
| headers | 25.2 | 25.1 | static, 64 kB | 129.1 | 122.2 |
| middleware | 19.3 | 20.5 | static, 1 MB | 230.0 | 218.6 |
| router | 21.9 | 23.1 | static, a range | 243.5 | 232.3 |
| cookies | 27.5 | 28.6 | `res.sendFile()` | 77.3 | 74.6 |
| a POST of JSON | 44.3 | 43.2 | `write()` and `end()` | 15.8 | 16.4 |
| conditional GET | 29.6 | 29.8 | `Buffer` of 1 MB | 1,595 | 1,577 |
| 404 | 21.0 | 19.9 | string of 1 MB | 2,256 | 1,894 |

So up to 1.4 µs more (4 to 7 %) for the plainest answers, nothing in the middle, and less from 64 kB on; the memory is
65 to 103 MB where it was 102 to 162 MB in all of them. Every server that leaves no garbage behind is in this state,
the one by hand on uWS too. It is the state of a benchmark: what waits for an answer survives a collection, and makes
the young generation grow. With a handler that answers a millisecond later, as one that asks a database does, there is
one collection per 3,200 responses, and the 13 bytes take 17.5 µs (15.4–20.8) before and 17.5 (15.8–19.1) now, the mean
of 16 differences 0.1 ± 0.6; behind six functions of middleware 17.4 (16.2–19.4) and 18.2 (16.2–25.8), 1.1 ± 1.1, of
which 10.8 and 10.5 in user space. The memory is 129 and 89 MB. `node --min-semi-space-size=16` gives any server the
larger young generation from the start: 18.0 µs (17.2–22.6) for the 13 bytes answered at once, where the layer before
takes 19.2 (17.4–22.2) with it.

### Tried and dropped

- **One `sendmsg()` for the head and the body** instead of two `send`s: 2 to 3 %, inside the spread. It was dropped
  before for the same reason ([cpp-response-writer.md](cpp-response-writer.md), item 3).
- **Sending an ASCII string from where V8 has it**, without a copy: 4 µs of 236. The string may move as soon as
  anything allocates, so the kernel would have to take it whole, and what it does not take needs the copy after all.

## 3. A client that reads slowly

What the kernel does not take of a response, uWS copies and keeps for the connection. For a body of 1 MB and a client
that reads slowly that is nearly 1 MB per connection, beside the body that the application still has. And at every
step of the client uWS moved what was left to the start of its buffer: a client that takes the 1 MB in pieces of
64 kB had it moved seven times over.

**The core** (`BackPressure` in `uWebSockets/src/AsyncSocketData.h`) leaves what was sent where it is and counts it.
The rest moves down only when more is appended than fits behind it, so that the buffer grows no more than before. What
`getBufferedAmount()` and the drain events tell is the same. Taking 1 MB out of it in pieces, µs:

| pieces of | before | now |
| ---: | ---: | ---: |
| 16 kB | 1,510 | 102 |
| 64 kB | 694 | 101 |
| 200 kB | 287 | 101 |

**The layer** sends a `Buffer` of 128 kB or more with `res.tryEnd()`, the way of the raw API for a body that its owner
keeps: the kernel takes what it can, and the rest is sent from the `Buffer` itself when the client has read
(`writeKept()` and `onWritable()` in `src/express/http.js`, which `res.write()` already used). A string has to become
bytes somewhere, and one copy in uWS is the least it can be; `res.json()` and `res.send(string)` gain only by the core.

200 clients that read 1 MB/s each, a connection and a body of 1 MB per response, Node 26, 7 starts of each server in
turn, 5 s each. CPU µs per response (min–max), and the memory of the process in MiB, at its peak (all 200 connect at
once) and in the mean:

| | raw uWS, before | raw uWS, now | layer, before | layer, now | Express |
| --- | ---: | ---: | ---: | ---: | ---: |
| `res.send(buffer)`, CPU µs | 745 (691–854) | 611 (514–701) | 846 (641–914) | 565 (526–636) | 733 (607–836) |
| memory, peak / mean | 241 / 85 | 240 / 86 | 241 / 96 | 70 / 70 | 81 / 78 |
| `res.end(buffer)`, CPU µs | 747 (668–914) | 611 (563–802) | 779 (672–964) | 571 (489–692) | 711 (613–956) |
| memory, peak / mean | 241 / 86 | 238 / 86 | 242 / 94 | 70 / 70 | 82 / 78 |
| `res.send(string)`, CPU µs | 1,500 (1,388–1,844) | 1,443 (1,234–1,603) | 1,765 (1,512–1,947) | 1,639 (1,385–1,782) | 1,762 (1,453–1,888) |
| memory, peak / mean | 248 / 99 | 247 / 99 | 303 / 179 | 247 / 102 | 222 / 213 |
| `res.json(object)`, CPU µs | 3,032 (2,960–3,544) | 3,006 (2,884–3,766) | 3,122 (2,811–3,335) | 3,049 (2,860–3,285) | 3,985 (3,885–4,201) |
| memory, peak / mean | 250 / 94 | 249 / 97 | 291 / 280 | 245 / 107 | 136 / 128 |

With a `Buffer`, 200 clients take hardly more memory than one. Strings win by section 2 (the mean of the memory) and by
the core (the CPU); their peak is that of the raw answer, as all 200 bodies wait at once. Express holds less of the JSON
at that moment, as it takes 4 ms to make each body: the first clients have read most of theirs when the last is made.

Below 128 kB nothing changed: such a body goes out whole nearly always (the send buffer of the kernel grows to megabytes
for a client that reads), and what does not is little. Under Bun nothing changed at all: the adapter keeps no copy, and
tells of nothing to wait for. A client that takes everything at once pays nothing that can be measured: a `Buffer`
of 1 MB takes 1,587 µs (1,585 without this section, 1,592 before), 100 kB of JSON 365 (353–395) against 359 (356–371),
and 13 bytes of text 20 to 60 instructions more, of 21,700.

### What an application sees of it

For a `Buffer` of 128 kB or more, as on node:http where it was different before:

- `'finish'` and the callback of `res.end()` come when the kernel has the whole body. Until then the `Buffer` must not
  be changed. Before, both came at once, and the bytes were uWS's.
- When the client leaves before that, `'close'` comes without `'finish'`, and the callback gets the error of Node 24 and
  26, `write ECANCELED`. (Node 22 emits `'finish'` there.)
- `server.timeout` and `res.setTimeout()` count while the body waits: a client that takes nothing is timed out, one that
  takes something is not.
- `socket.end()` lets the response finish; `socket.destroy()` right after `res.end()` cuts it. Before, what uWS had was
  still sent.

### Defects found on the way

All of them were there for `res.write()` followed by `res.end()`, which already kept what the client did not take:

1. When the last part went out in more than one piece, `'finish'`, `'close'` and the callback of `res.end()` never came.
2. A client that read such a response steadily, but longer than `server.timeout`, was cut off.
3. The callback of `res.end()` was never called when the client left in the middle.
4. `socket.end()` right after it cut the response.

And one of `res.send()`: a `res.setHeader()` that a middleware had wrapped did not see the `ETag`, as uWS made it. It
does now, as in Express.

### Tried and dropped

- **The same for strings**: each would have to be made a `Buffer` first (190 µs for 1 MB of ASCII, where the addon takes
  85), for every client, and a slow one would still cost one copy.
- **Deciding inside `writeEnd()`** which body is kept: 144 instructions more for every small response. The check is
  made once, where `end()` chooses the function.

## How it was checked

The tests that came with this:

- `tests/express/fast-etag.js`: the tags of a corpus of bodies against fixed values, so that Node 22, 24, 26 and Bun
  give the same; 304s, HEAD, an `ETag` of the application's own, files; the default tags as they were.
- `tests/express/large-bodies.js`: bodies of 5 to 48 MB by `send()`, `end()` and `write()` with `end()`, over TCP and
  TLS, to clients that wait, read slowly, leave and take nothing: what arrives, and which events come when.
- `tests/strings.js`: 300 random strings of up to 216,000 characters through the encoder. `tests/respond.js`: the new
  argument.
- `uWebSockets/tests/HttpResponse.cpp`: random operations on the buffer of what waits, against a plain string, and
  that it does not grow.

And on the side:

- 10,200 responses of `res.send()` from the untouched package and from this one: 34 bodies (up to 200 kB; strings,
  among them broken surrogates, `Buffer`s, typed arrays, JSON), 5 settings of `etag`, headers set before, wrapped
  methods, HEAD, conditional requests, `Connection: close`. On Node 26, 24, 22 and Bun the head, the body and the
  headers afterwards are the same, but for the 198 in which a wrapped `setHeader()` now sees the `ETag`.
- 900 responses of `res.end()` in the same way: 30 ways to send a body, 5 sizes from 10 bytes to 1.5 MB, GET, HEAD,
  POST, HTTP/1.0 with and without keep-alive, `Connection: close`. The same bytes and events on all four engines.
- 3,461 strings, 225 MB of UTF-8, up to 1 MB each: the addon writes what `Buffer.from()` does, on Node 26, 24 and 22.
- The buffer of the core against the one before: 4 runs of 1.2 million random operations, the same content and
  lengths, and never more than twice the capacity.
- The order of the events of a large response against Express on node:http. Three differences are left, which were
  there before and concern small responses too: the callback of `end()` comes after `'finish'` and not before it; a
  body after `writeHead()` has a Content-Length where Node sends it chunked; `res.destroyed` is already true at
  `'finish'` with `Connection: close`.

The suites, as on the untouched tree:

| | Node 26 | Node 24 | Node 22 | Bun |
| --- | ---: | ---: | ---: | ---: |
| the files of `tests/` (`runtests`) | pass | pass | pass, see below | pass |
| Express's own suite, of 1,261 | 1,261 | 1,261 | 1,261 | 1,251 |
| the harness, the same + known, of 312 | 302 + 10 | 303 + 9 | 300 + 12 | 198 + 114 |
| the harness over TLS (296 + 16) | 295 + 16, see below | | | |
| `security.js`, pass + known | 77 + 2 | | | 72 |
| `tracing.js`, of 17 | 17 | 17 | 17 | |

`tests/types/run.js`, the files of `tests/express/lib/` and the C++ tests of the core pass. Under AddressSanitizer and
UBSan (gcc, Node 26) all of the first three lines and the tests above ran without a report, and so did, built with
clang 18, the files of `tests/` on strings, responses, flow control, raw sockets and TLS. For arm64 `src/addon.cpp`
was compiled, with the headers of Node 22, 24 and 26, and not run.

Some checks wait for a fixed time, and fail now and then on a machine with twice as many busy threads as it has. Each
was repeated alone on both trees, at the same time, and fails on both as often:

| | before | now |
| --- | ---: | ---: |
| `tls.js` on Node 22: 100 requests behind a slow one, in 3,300 records of one byte (the client needs more than the 10 s the server waits for a head) | 12 of 24 | 12 of 24 |
| `tls.js` on Node 22: 100,000 requests at once (the client gives up after 5 s without an answer; with 30 s all come) | 2 of 6 | 3 of 6 |
| `tls.js` on Node 22: a client that leaves 15 ms before the answer is due | 46 of 500 | 45 of 500 |
| the harness on Node 22: `patterns/keepalive-unread-body` | 3 of 6 | 4 of 6 |
| the harness over TLS: `middleware/morgan-aborted` | 6 of 22 | 8 of 22 |
| the harness over TLS: `software/documents` | 3 of 10 | 3 of 10 |
