# The Express layer against Express, ultimate-express and hyper-express (`express-comparison`)

Area: `benchmark/express`. What one application costs on this package, on Express 5.3.0 with node:http, on
ultimate-express 2.2.4 and on hyper-express 7.0.2, with the same answers by hand on uWS as the floor; and one scenario
of the benchmark that measured V8 and not the subjects (`benchmark/express/data.js`).

Engine: Node 26.15 on Linux x64 (Xeon E5-2696 v3), the addon a gcc 14.2 release build of the tree that has the timeouts
of node:http, tracing, one socket for a connection and small files read from memory ([timeouts.md](timeouts.md),
[express-tracing.md](express-tracing.md), [express-connection.md](express-connection.md),
[express-files-in-memory.md](express-files-in-memory.md)). One run of `run.js`: 100 connections, every subject of a
scenario in one process after the other, 5 rounds of 1 s warm-up and 3 s measured, the server on one core. The section
on 100 kB of JSON has the run of the tree before those four (`c267d242`), for which the data of that scenario changed.

## In short

| | this package | Express | ultimate-express | hyper-express ¹ |
| --- | ---: | ---: | ---: | ---: |
| responses per second, a text | 41,907 | 11,944 | 20,440 | 27,345 |
| a route with two parameters | 43,121 | 12,625 | 20,548 | 32,670 |
| five middlewares | 44,367 | 11,594 | 19,077 | 29,573 |
| a JSON POST | 21,637 | 9,149 | 11,963 | 18,925 |
| a file of 1 kB | 14,298 | 4,042 | 5,766 | 10,897 |
| a file of 1 MB | 4,429 | 477 | 667 | 1,504 |
| 100 kB of JSON | 2,680 | 2,197 | 2,244 | 4,181 |

¹ By its own API, which is not Express's: see "Reading it".

Against Express 2.3 to 3.8 times the responses, and 8.6 to 9.3 times for files the kernel sends; against
ultimate-express 1.4 to 2.6 times, and 5.9 to 7.6 times for those files. 100 kB of JSON is the closest: 1.22 and 1.19
times, as a third of that response is the SHA-1 of Express's `ETag` (see "With the ETag switched off"). That scenario
had been telling something else for as long as it exists: in two of the five subjects, this package one of them,
`JSON.stringify` ran on V8's slow path, for a reason that has nothing to do with either. Its numbers in the earlier
write-ups have about 150 µs per request in them that no subject caused.

## The run

Responses per second and, behind the slash, the CPU time of the server per response in µs (medians of the rounds; the
tables of `run.js` have the ranges, the instructions and what else it counts). `uws` is the floor.

| scenario | uws | this package | Express | ultimate-express | hyper-express |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 97,926 / 10.19 | 41,907 / 23.86 | 11,944 / 83.44 | 20,440 / 48.76 | 27,345 / 36.45 |
| json | 85,072 / 11.64 | 42,822 / 23.35 | 11,356 / 88.05 | 21,207 / 46.99 | 28,813 / 34.81 |
| params | 88,977 / 11.17 | 43,121 / 23.11 | 12,625 / 79.20 | 20,548 / 48.34 | 32,670 / 30.61 |
| query | 92,579 / 10.84 | 35,580 / 27.70 | 11,928 / 83.55 | 19,091 / 52.03 | 30,018 / 33.26 |
| headers | 71,158 / 14.09 | 33,863 / 29.53 | 10,889 / 92.13 | 17,519 / 57.07 | 25,704 / 38.90 |
| middleware | 96,171 / 10.32 | 44,367 / 22.37 | 11,594 / 85.96 | 19,077 / 52.24 | 29,573 / 33.85 |
| router | 89,568 / 11.13 | 35,302 / 28.33 | 9,945 / 100.54 | 18,221 / 54.69 | 32,253 / 30.90 |
| cookies | 75,258 / 13.24 | 29,461 / 33.85 | 11,176 / 89.47 | 15,746 / 63.08 | 21,544 / 46.41 |
| post-json | 41,555 / 23.99 | 21,637 / 46.21 | 9,149 / 109.29 | 11,963 / 83.81 | 18,925 / 52.84 |
| static (1 kB) | 15,969 / 62.61 | 14,298 / 69.48 | 4,042 / 248.2 | 5,766 / 172.06 | 10,897 / 91.76 |
| static-304 | 25,582 / 38.96 | 26,739 / 37.39 | 7,750 / 129.02 | 10,444 / 95.42 | 14,766 / 67.66 |
| static-64k | 10,745 / 92.43 | 8,471 / 118.03 | 2,817 / 354.9 | 3,436 / 290.0 | 8,568 / 116.70 |
| static-1m | 4,596 / 217.3 | 4,429 / 225.6 | 477 / 2,096 | 667 / 1,498 | 1,504 / 664.9 |
| static-32m | 213 / 4,656 | 206 / 4,823 | 24 / 41,667 | 27 / 37,500 | 42 / 23,651 |
| static-range (1 MB) | 4,498 / 221.5 | 4,233 / 236.2 | 481 / 2,072 | 719 / 1,390 | 1,535 / 649.1 |
| sendfile (1 kB) | 15,806 / 63.18 | 12,773 / 77.56 | 4,104 / 243.6 | 6,431 / 154.97 | 11,113 / 89.98 |
| buffer (8 kB) | 78,801 / 12.64 | 26,873 / 36.83 | 11,530 / 86.65 | 13,377 / 74.75 | 26,451 / 37.80 |
| conditional | 58,048 / 17.00 | 32,203 / 31.05 | 12,465 / 79.95 | 19,016 / 52.41 | 21,233 / 47.09 |
| not-found | 71,047 / 13.98 | 38,993 / 25.64 | 15,233 / 65.64 | 27,864 / 35.88 | 27,527 / 36.32 |
| write | 92,123 / 10.87 | 53,263 / 18.77 | 15,439 / 64.64 | 24,175 / 41.36 | 17,897 / 55.85 |
| json-100k ² | 4,499 / 222.5 | 2,680 / 369.6 | 2,197 / 455.2 | 2,244 / 444.1 | 4,181 / 239.2 |

² With the strings of its object as a parser makes them, see below. All the others are as they were.

## Reading it

- **Express and ultimate-express** run the same `app.js`, and answer the same bytes but for what `scenarios.js` lists.
  The package takes 2.3 to 3.8 times the requests of Express where the work is the framework's, and 1.4 to 2.6 times
  those of ultimate-express, which stands on the same uWS. With a file of 1 MB or more it is 8.6 to 9.3 and 5.9 to 7.6
  times, as the kernel sends the file ([express-sendfile.md](express-sendfile.md)).
- **hyper-express** has an API of its own, so its subject (`hyper.js`) is each scenario written by hand on it, like the
  floor. It does less than Express does, and where that is most of a request it is level with the layer or ahead: it
  hashes no body for an `ETag` (`buffer`: the layer takes 16 times the instructions of the floor for 8 kB, nearly all
  of them the SHA-1; `json-100k`: 1.2 million of the layer's 2.4 million), and it reads a file with `statSync()` and
  `readFileSync()` on the event loop, where the layer asks the kernel for what it has in memory and goes to the thread
  pool for the rest ([express-files-in-memory.md](express-files-in-memory.md); on the tmpfs of this machine that is
  the bytes of every file): `static` 1.31 times its requests, `sendfile` 1.15, `static-304` 1.81, `static-64k` level
  (0.99; [express-sendfile.md](express-sendfile.md) has why a file of that size is not left to the kernel). Where
  routing, parameters, middleware and headers are the work, the layer answers 1.1 to 1.5 times its requests, and 3.0
  times for a response written in parts.
- **The floor.** A text costs the layer 13.7 µs more than the same answer by hand (9.0 in user space, 4.7 in the
  kernel), 3.15 times the instructions: 22,208 against 7,050. For a JSON POST it is 22.2 µs and 2.1 times.
- **Against the run before** (`c267d242`, in the history of this file). The four pieces since cost a text 1.4 % more
  instructions (21,900 then), of which the floor has its part (6,957 then): the two header fields of
  [timeouts.md](timeouts.md), the channels of [express-tracing.md](express-tracing.md), the bytes counted for
  [express-connection.md](express-connection.md). Requests per second moved by less than two runs differ, but for the
  files, which gained (a file of 1 kB 11,414 then, a 304 for it 15,593, 64 kB 7,051, 1 MB 3,829). `write` reads 53,263
  where it read 60,697, and that is of the run, not of the tree: with the two builds taking turns on the same two cores
  (four turns of three rounds each), the build before answers 64,424 times a second (54,372 to 70,636) and this one
  67,890 (64,689 to 72,225). About one start of the server in six, of either build and of the three between them,
  answers this scenario some 10 % slower for as long as it runs (17 to 18 µs of CPU for a request instead of 15); the
  table has such a start for this package. What the four pieces add to `write` is what they add to a text: 1.7 % of
  instructions (17,860 then, 18,170 now: 140 with the timeouts, 100 with tracing, 70 with the socket).

## With the ETag switched off

Express puts a weak `ETag` on everything `res.send()` sends, a SHA-1 of the body, and so does the layer. An application
that does not want it says so as with Express: `app.disable('etag')` (or `app.set('etag', false)`) for `res.send()` and
`res.json()`, `express.static(root, { etag: false })` and `res.sendFile(path, { etag: false })` for files;
`app.set('etag', 'strong')` and a function of its own work as well. The four scenarios whose answers carry that tag,
measured again with `BENCH_NO_ETAG=1`, which makes `app.js` call `app.disable('etag')` (the floor and hyper-express
compute none in them anyway); responses per second / CPU µs per response:

| scenario | uws | this package | Express | ultimate-express | hyper-express |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 94,541 / 10.58 | 47,921 / 20.82 | 16,000 / 62.49 | 32,482 / 30.78 | 27,853 / 35.90 |
| json | 87,179 / 11.43 | 41,337 / 24.11 | 15,173 / 65.68 | 27,753 / 36.03 | 32,119 / 31.13 |
| buffer (8 kB) | 74,153 / 13.44 | 41,096 / 24.25 | 15,395 / 64.88 | 22,308 / 44.82 | 25,279 / 39.55 |
| json-100k | 4,511 / 221.5 | 4,140 / 240.7 | 3,019 / 331.2 | 4,096 / 242.5 | 4,137 / 238.5 |

Without the tag the 8 kB buffer is answered 41,096 times a second instead of 26,873, and 100 kB of JSON 4,140 times
instead of 2,680: as often as by ultimate-express and hyper-express (4,127–4,223 here, 4,020–4,168 and 4,056–4,203
there), with the instructions of the answer by hand (1,194,383 against 1,202,404 per request). The 19 µs that remain
between the layer and the floor there come without more instructions, and were not looked into.

What that response costs with the tag, on this processor, which has AVX2 and no instructions for SHA-1:
`JSON.stringify` of the 483 records 158 µs, the SHA-1 of the 100 kB 129 µs (`SHA1()` of BoringSSL, which takes the
instructions for it where a processor has them), the rest the copy and the sending. Nothing here is for a parser:
simdjson reads JSON that comes in, in `express.json.validate()`, `compile()` and `get()` ([json.md](json.md), which
also has why there is no serializer: none measured faster than `JSON.stringify` on Node 26). The body parser
`express.json()` makes its value with `JSON.parse`.

## 100 kB of JSON: two subjects on V8's slow path

**What showed.** `json-100k` was the one scenario where the package was behind ultimate-express (0.79 times its
requests) and far behind hyper-express (0.46). The profile of `run.js --profile uws-express,ultimate-express
json-100k` has the same function in both, `stringify()` with its one call of `JSON.stringify(value)`, at 277 µs per
request here and 151 µs there; the hash and the sending are the same in both (161 against 156 µs). 877,000 more
instructions per request, all of them in that call.

**Why.** `JSON.stringify` of V8 in Node 26 has a fast path, which it does not take for an object that has a rope among
its strings: a string put together from pieces. The object of this scenario was made of template literals when
`data.js` loaded, so every string of it was one. A probe: the object made, then some collections, then
`JSON.stringify` of it 2,000 times, two full collections, and 2,000 times again (µs per call, on an idle core, the
second of two runs within 2 µs of it but for one figure):

| before the first of the calls | first 2,000 | 2,000 more |
| --- | ---: | ---: |
| nothing | 166.4 | 163.7 |
| three collections of the young generation (`gc({ type: 'minor' })`) | 302.7 | 303.6 |
| one `JSON.stringify`, then three collections of the young generation | 164.2 | 164.6 |
| two full collections (`gc()`) | 305.2 | 312.8 |
| one `JSON.stringify`, then two full collections | 306.2 | 302.7 |
| the object passed through `JSON.parse`, then two full collections | 160.3 | 158.9 |

A rope that is serialized is copied into one piece, and the next collection of the young generation puts that piece
in its place: from then on the fast path is taken. A rope that reaches the old generation as a rope stays one for the
rest of the process, serialized or not: the collections of the young generation promoted it before the first
`JSON.stringify`, or a full collection came first. In a server that is decided by how the collector happens to run
between the load of the data and the first requests. It came out so for this package and for Express, and not for the
other three: ultimate-express was no faster at this, it was lucky.

**What changed.** `data.js` passes the object through `JSON.parse(JSON.stringify())` once. Its strings are then flat, as
those of a record from a database driver or from an API are, which is what such a response is made of. Both ways, the
five subjects in one process each:

| subject | req/s, strings put together | CPU µs | instructions | req/s, strings of a parser | CPU µs | instructions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| uws | 4,539 (4,444–4,571) | 220.3 | 1,202,562 | 4,466 (4,405–4,536) | 223.9 | 1,202,558 |
| this package | 1,915 (1,910–1,929) | 522.2 | 3,568,802 | 2,680 (2,592–2,737) | 373.1 | 2,399,592 |
| Express | 1,674 (1,529–1,724) | 597.3 | 3,654,379 | 2,208 (2,084–2,341) | 452.9 | 2,525,778 |
| ultimate-express | 2,414 (2,190–2,457) | 414.3 | 2,501,529 | 2,379 (2,019–2,449) | 418.9 | 2,490,803 |
| hyper-express | 4,178 (4,138–4,195) | 238.3 | 1,185,186 | 4,113 (4,038–4,126) | 243.2 | 1,186,226 |

The two that were slow lost 149 and 144 µs per request, 1.17 and 1.13 million instructions; the other three did not
move. What the layer adds to the floor now is 149 µs, 140 of them in user space and 1.2 million instructions: the
SHA-1 of the body for the `ETag`, which Express computes too and which a client that revalidates depends on. This
processor has no instructions for SHA-1.

**The earlier write-ups.** [express-response-path.md](express-response-path.md),
[express-second-pass.md](express-second-pass.md) and [express-third-pass.md](express-third-pass.md) have `json-100k` on
Node 26 at about 500 µs for the layer and 215 to 225 for the floor, and explain the difference by the hash and by the
conversions of the string. About 150 µs of it were this (1.1 million of the 3.5 million instructions they give for
the layer). Their comparisons of before and after hold: both sides had it.

**For an application.** This is Node 26 alone, where `JSON.stringify` got the fast path: with flat strings the
object of this scenario takes 160 µs there, 335 µs on Node 22 and 375 µs on Node 24, and on those two a rope costs
its copying once and no more (an old object of ropes 339 and 376 µs). On Node 26, in any framework:

- An object that is made for one response, with strings put together in the program (template literals, `+`), takes
  twice the time in `JSON.stringify`: 344 µs against 172 µs for this one, made anew for each call. Strings that come
  from a parser, a database driver or a file are flat.
- An object that is kept and serialized again and again takes either time for good, by how the collector ran. Passing
  it through `JSON.parse(JSON.stringify(object))` once, when it is made, settles it.

## Reproduce

```bash
cd benchmark/express
node run.js --rounds 5                                    # every scenario, every subject
node run.js --profile uws-express,ultimate-express json-100k
```

The probe, under `node --expose-gc`, with `catalog` made as `data.js` makes it but without the parser, and one of the
lines of the table in front:

```js
const bench = () => {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) JSON.stringify(catalog);
    return Number(process.hrtime.bigint() - start) / 2000 / 1000;
};
const first = bench();
gc(); gc();
console.log(first, bench());
```
