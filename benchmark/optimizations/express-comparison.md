# The Express layer against Express, ultimate-express and hyper-express (`express-comparison`)

Area: `benchmark/express`. What one application costs on this package, on Express 5.3.0 with node:http, on
ultimate-express 2.2.4 and on hyper-express 7.0.2, with the same answers by hand on uWS as the floor; and one scenario
of the benchmark that measured V8 and not the subjects (`benchmark/express/data.js`).

Engine: Node 26.15 on Linux x64 (Xeon E5-2696 v3), the addon a gcc 14.2 release build of the tree that has the
'upgrade' event, the third round of the Bun adapter and the body after the response. One run of `run.js`: 100
connections, every subject of a scenario in one process after the other, 5 rounds of 1 s warm-up and 3 s measured, the
server on one core. Nothing of the package changed for this; the data of one scenario did.

## In short

| | this package | Express | ultimate-express | hyper-express ¹ |
| --- | ---: | ---: | ---: | ---: |
| responses per second, a text | 42,812 | 12,099 | 24,554 | 28,594 |
| a route with two parameters | 39,824 | 11,650 | 18,637 | 31,018 |
| five middlewares | 42,389 | 12,830 | 18,984 | 29,985 |
| a JSON POST | 21,185 | 8,827 | 12,354 | 19,389 |
| a file of 1 kB | 11,414 | 3,940 | 5,867 | 10,892 |
| a file of 1 MB | 3,829 | 464 | 666 | 1,513 |
| 100 kB of JSON | 2,680 | 2,208 | 2,379 | 4,113 |

¹ By its own API, which is not Express's: see "Reading it".

Against Express 2.0 to 4.1 times the responses, and 7.6 to 8.5 times for files the kernel sends; against
ultimate-express 1.4 to 2.2 times, and 5.2 to 7.1 times for those files. 100 kB of JSON is the closest: 1.21 and 1.13
times. That scenario had been telling something else for as long as it exists: in two of the five subjects, this
package one of them, `JSON.stringify` ran on V8's slow path, for a reason that has nothing to do with either. Its
numbers in the earlier write-ups have about 150 µs per request in them that no subject caused.

## The run

Responses per second and, behind the slash, the CPU time of the server per response in µs (medians of the rounds; the
tables of `run.js` have the ranges, the instructions and what else it counts). `uws` is the floor.

| scenario | uws | this package | Express | ultimate-express | hyper-express |
| --- | ---: | ---: | ---: | ---: | ---: |
| text | 101,756 / 9.83 | 42,812 / 22.97 | 12,099 / 82.64 | 24,554 / 40.62 | 28,594 / 34.85 |
| json | 90,217 / 11.04 | 39,892 / 25.02 | 11,588 / 85.24 | 21,782 / 45.45 | 29,794 / 33.56 |
| params | 82,260 / 12.01 | 39,824 / 25.19 | 11,650 / 85.34 | 18,637 / 53.65 | 31,018 / 32.35 |
| query | 82,968 / 11.87 | 34,810 / 28.72 | 11,404 / 87.39 | 18,098 / 55.25 | 28,217 / 35.32 |
| headers | 74,733 / 13.38 | 32,594 / 30.60 | 10,638 / 93.68 | 16,570 / 59.94 | 25,389 / 39.25 |
| middleware | 103,624 / 9.58 | 42,389 / 23.35 | 12,830 / 77.67 | 18,984 / 52.60 | 29,985 / 33.35 |
| router | 94,977 / 10.46 | 37,572 / 26.61 | 10,688 / 93.55 | 19,627 / 50.69 | 29,875 / 33.58 |
| cookies | 84,128 / 11.89 | 34,996 / 28.57 | 11,310 / 88.41 | 16,813 / 59.47 | 22,218 / 45.00 |
| post-json | 43,779 / 22.84 | 21,185 / 46.76 | 8,827 / 112.89 | 12,354 / 80.93 | 19,389 / 51.40 |
| static (1 kB) | 15,864 / 63.03 | 11,414 / 87.31 | 3,940 / 252.92 | 5,867 / 170.44 | 10,892 / 91.49 |
| static-304 | 24,658 / 40.54 | 15,593 / 63.70 | 7,730 / 129.36 | 10,896 / 91.77 | 14,808 / 67.52 |
| static-64k | 10,710 / 93.05 | 7,051 / 142.26 | 2,687 / 372.16 | 3,463 / 287.75 | 8,492 / 117.75 |
| static-1m | 4,633 / 215.1 | 3,829 / 261.2 | 464 / 2,162 | 666 / 1,502 | 1,513 / 661.1 |
| static-32m | 214 / 4,665 | 205 / 4,870 | 24 / 41,667 | 29 / 34,091 | 43 / 23,178 |
| static-range (1 MB) | 4,382 / 227.8 | 3,568 / 279.4 | 471 / 2,129 | 681 / 1,463 | 1,456 / 686.5 |
| sendfile (1 kB) | 16,041 / 62.47 | 11,089 / 90.17 | 4,043 / 247.30 | 6,395 / 156.89 | 11,426 / 87.51 |
| buffer (8 kB) | 76,125 / 13.05 | 28,945 / 34.55 | 11,343 / 88.15 | 13,357 / 74.11 | 27,779 / 35.99 |
| conditional | 54,182 / 18.38 | 32,114 / 31.14 | 12,385 / 80.73 | 20,698 / 48.10 | 21,761 / 45.95 |
| not-found | 81,866 / 12.23 | 40,838 / 23.93 | 15,560 / 64.26 | 27,494 / 36.49 | 27,507 / 36.35 |
| write | 95,569 / 10.36 | 60,697 / 16.42 | 14,801 / 67.04 | 30,226 / 33.01 | 18,683 / 53.44 |
| json-100k ² | 4,466 / 223.9 | 2,680 / 373.1 | 2,208 / 452.9 | 2,379 / 418.9 | 4,113 / 243.2 |

² With the strings of its object as a parser makes them, see below. All the others are as they were.

## Reading it

- **Express and ultimate-express** run the same `app.js`, and answer the same bytes but for what `scenarios.js` lists.
  The package takes 2.0 to 4.1 times the requests of Express where the work is the framework's, and 1.4 to 2.2 times
  those of ultimate-express, which stands on the same uWS. With a file of 1 MB or more it is 7.6 to 8.5 and 5.2 to 7.1
  times, as the kernel sends the file ([express-sendfile.md](express-sendfile.md)).
- **hyper-express** has an API of its own, so its subject (`hyper.js`) is each scenario written by hand on it, like the
  floor. It does less than Express does, and where that is most of a request it is level with the layer or ahead: it
  hashes no body for an `ETag` (`buffer`: the layer takes 16 times the instructions of the floor for 8 kB, nearly all
  of them the SHA-1; `json-100k`: 1.2 million of the layer's 2.4 million), and it reads a file with `statSync()` and
  `readFileSync()` on the event loop, where the layer makes one trip to the thread pool for both, as Express makes
  several (`static`, `sendfile`, `static-304`: level; `static-64k`: 0.83 times, and
  [express-sendfile.md](express-sendfile.md) has why a file of that size is not left to the kernel). Where routing,
  parameters, middleware and headers are the work, the layer answers 1.2 to 1.6 times its requests.
- **The floor.** A text costs the layer 13.1 µs more than the same answer by hand (8.9 in user space, 4.2 in the
  kernel), 3.15 times the instructions: 21,900 against 6,957. For a JSON POST it is 23.9 µs and 2.1 times.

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
conversions of the string. About 150 µs of it were this (1.1 million of the 3.5 million instructions they give for the layer).
Their comparisons of before and after hold: both sides had it.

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
