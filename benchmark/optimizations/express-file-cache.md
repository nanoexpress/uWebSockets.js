# Files in caches (`express-file-cache`)

Area: two options of `res.sendFile()`, `res.download()` and `express.static()` that Express does not have. `cache` says how
long browsers and shared caches may use a file without asking (`src/express/lib/cache-policy.js`). `precompressed` sends
`app.js.br` in place of `app.js` (`src/express/lib/precompressed.js`). Both are used in `src/express/lib/send.js`. What each
form of `cache` makes a browser do is the table in [docs/express.md](../../docs/express.md#beyond-express-files-in-caches).

Base: `c267d242` with what waited on it. Engines: Node 26.15, 24.23, 22.23, Bun 1.4.5. Nothing native changed.

## In short

- The cheapest request is the one that is not sent. With Express's defaults (`public, max-age=0`) a browser asks for every
  file at every use. A 304 costs the server 37 µs and the user a round trip; with `cache: 'immutable'` there is neither.
- With `cache` a response costs what it costs without, and without it nothing changed.
- `precompressed` sends a minified script in a third of its bytes: 73,234 of `lodash.min.js` are 23,030 as `.br`, 24,463 as
  `.zst`, 25,894 as `.gz`. The lookup beside the file makes the request dearer for the server: 115 µs where it was 88.
- A form that is not there is looked for without an error being made for it: a quarter fewer instructions for such a
  request ([the lookups beside the file](#the-lookups-beside-the-file)).

## What it costs

CPU per request in µs, Node 26, 100 connections, medians with min–max of 11 rounds of 2 s, interleaved:

| | before | now, no option | `cache: 'immutable'` | `cache: { maxAge, sMaxAge, staleWhileRevalidate }` |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 71.74 (66.85–82.95) | 73.65 (68.88–78.26) | 74.98 (67.30–102.80) | |
| 304, `express.static()` | 36.97 (33.92–52.22) | 38.85 (34.68–43.43) | 35.37 (34.04–44.12) | 37.53 (35.33–41.89) |
| 1 kB, `res.sendFile()` | 83.20 (76.87–89.04) | 81.90 (74.90–89.08) | 82.05 (74.92–85.12) | 79.87 (78.19–96.13) |
| 73 kB, `express.static()` | 88.16 (79.10–134.31) | 91.61 (83.53–98.68) | 86.49 (79.50–112.49) | |

All of it is within the spread. Instructions per request, medians:

| | before | now, no option | `cache: 'immutable'` | object |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 67,820 | 67,927 | 67,437 | |
| 304, `express.static()` | 56,752 | 56,601 | 56,377 | 56,792 |
| 1 kB, `res.sendFile()` | 80,909 | 80,448 | 80,315 | 83,260 |

A process now and then runs 15 to 20 % more instructions from its start to its end, with the old code as with the new: for the
304, 13 new processes of each had 57,225 (56,568–68,062) before and 57,371 (56,979–57,559) now, and two of the 13 before were
above 66,000. 73 kB is left out of the table for that: there "now" was such a process (84,276), and the same code with
`cache` was not (72,167; before 72,018).

Where the options are read, `send(req, path, options)`, ns per call, medians with min–max of 9 processes, measured before
`precompressed` was added:

| | before | now |
| --- | ---: | ---: |
| no option | 211 (206–217) | 208 (202–219) |
| `maxAge: '1h'` | 389 (373–403) | 398 (372–407) |
| `cache: 'immutable'` | | 223 (218–230) |
| `cache: '1h'` | | 225 (221–229) |
| `cache: { maxAge: '10m', sMaxAge: '1d', staleWhileRevalidate: '1m' }`, a new object each time | | 602 (587–629) |

`express.static()` works its policy out once, when it is called. `res.sendFile()` is given its options anew at each call: a
policy is remembered by the value of `cache`, and that of an object by its names and values. The first version worked an
object out at every call, for 2 to 5 µs. Remembering by the object itself would do nothing for a handler that writes the
object in the call, and would miss a change of one that is kept.

`precompressed`, CPU per request in µs, from the same runs (a client that takes `gzip, deflate, br`):

| | without | sent as `.br` | an encoding looked for, no such file |
| --- | ---: | ---: | ---: |
| 1 kB | 73.65 (68.88–78.26) | 84.73 (78.98–142.62) | 78.95 (70.26–98.31) |
| 73 kB, 23 kB as `.br` | 91.61 (83.53–98.68) | 114.72 (104.07–146.02) | 95.90 (84.54–111.15) |

The client is on the same machine, where 50 kB cost next to nothing. At 10 Mbit/s they take 40 ms. Compressing at each
request was not compared.

### The lookups beside the file

Each form that the client takes is looked for beside the file, one after the other, and every lookup is a turn of the loop.
A script sent as `.gz` where there is no `.br` takes three (the file, `.br`, `.gz`); with neither there it takes four, the
last of which reads the file. One call of `uWS.readFile()` alone in its turn, Node 26, 200,000 in a row, in µs:

| | tmpfs | ZFS |
| --- | ---: | ---: |
| a file, its stat alone | 6.7 | 9.7 |
| a file of 1 kB, read (by the thread pool on both, see [express-files-in-memory.md](express-files-in-memory.md)) | 41 | 59.7 |
| no such file, told with nothing | 10.6 | 4.0 |
| no such file, told with an error | 15.4 | 8.0 |

A file that is not there was told with an error, which the addon makes (`node::UVException`), and the error of a
compressed form that is looked for is read by nobody. `lookup()` in `send.js` now asks for these as it asks while a request
may fall through: to be told with nothing. Three of the 71 kinds of request (`tests/express/tier-up.js`), Node 26, 32
connections, medians of 9 rounds, the server's CPU per request in µs and its instructions in user space:

| | before | now | Express |
| --- | ---: | ---: | ---: |
| `precompressed`, sent as `.gz`, no `.br` | 84.18 µs, 117,206 | 76.55 µs, 86,503 | 257.50 µs, 305,868 |
| `precompressed`, neither there | 85.37 µs, 123,010 | 77.26 µs, 91,922 | 251.89 µs, 305,059 |
| the file without the option | 59.59 µs, 53,563 | 61.19 µs, 54,366 | 261.68 µs, 305,776 |

The file without the option runs the code it ran before. Its 1.5 % are less than one server process differs from the next:
48 processes of each ran 52,440 instructions (47,258–56,239) before and 52,972 (46,115–56,045) now, and a copy of the same
build against itself had −1.2 % and +1.5 % for the two kinds of plain file.

Left: the lookups come one after the other, and three of them cost about 16 µs more than the plain file. A table of the
forms that a folder has, kept for a short time, would make them one lookup. Not done.

## Decisions

- **`cache: true` is `no-cache`, not Express's `max-age=0`.** Both have the browser ask each time. But `max-age=0` lets a cache
  use the old file when it does not reach the server (RFC 9111, 4.2.4), and `no-cache` does not.
- **No directive is left to be guessed.** An object without `maxAge` sends `max-age=0`: with none, a cache makes up a time from
  `Last-Modified` (4.2.2).
- **A contradiction throws**, as does a time that is none. In Express `maxAge: '1 hors'` is 0, and nobody notices. `cache` beside
  `maxAge`, `immutable` or `cacheControl` throws too, rather than one of them winning. Not told: an `etag: true` beside
  `cache: false` is ignored, since `res.sendFile()` puts the setting of the application there, as Express does.
- **An error says `no-store`.** Where a file is found and then not sent, Express leaves the `Cache-Control` of the file on the
  error: with `maxAge: '1y', immutable: true`, a 500 for a file without read permission goes out as
  `public, max-age=31536000, immutable`. With `maxAge` that stays, as it is Express's behaviour; with `cache` it is not so.
- **`Transfer-Encoding: chunked`, `Expires` and `Age`** are not sent; docs/express.md says why.
- **The tag of a compressed file is its own** (size and time of `app.js.br`), so `If-Range` never joins parts of two encodings.
- **Of one quality, the server's order decides**, not that of the header: browsers write `gzip` first and mean no preference.

## How it was checked

- `tests/express/file-cache.js`, 9,206 checks: 33 forms by four ways of calling, for a file read whole and one sent by the
  kernel, with `HEAD`, `Range`, `If-Range` and the conditional requests; 135 kinds of mistakes; fields the application set; and
  500 random `maxAge` and `immutable` per server against Express itself: the same status, fields in the same order, and body
  (on Bun without the order). What Express takes and `cache` does not is `immutable` with a `max-age` of 0.
- `tests/express/precompressed.js`, 5,738 checks: 23 `Accept-Encoding` fields, six files, three settings of the option.
- Both on Node 22, 24 and 26, with the addon and without it (`--no-addon`), and on Bun; through `app.listen()` and
  `http.createServer(app)`.
- The ranking of encodings against the `accepts` that Express uses: 900,000 random comparisons, 0 differ.
- Without the options nothing changed: Express's suite (1261 on Node 22, 24 and 26, over node:http and without the addon; 1251
  on Bun), the 321 scenarios (318 the same on Node 22 and 26, 200 on Bun), the suites of `send` and `serve-static` with their
  random comparisons, `tier-up.js` and `garbage.js` with four new kinds, and the type tests: as before.

Not checked: a real browser or CDN. The table in docs/express.md is from the RFCs.

## Reproduce

```bash
cd benchmark/express
node run.js --subjects uws-express --scenarios static,static-304,sendfile
BENCH_CACHE=immutable node run.js --fresh --subjects uws-express --scenarios static,static-304,sendfile
node ../../tests/express/file-cache.js
node ../../tests/express/precompressed.js
```
