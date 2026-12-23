# Express benchmark

See the [external benchmark comparisons](../upstream/README.md) for web-frameworks, SaltyAom and HyperExpress results.

See the [five-optimization results](results-etag-comparison/pass5/README.md) for before and after measurements, compatibility settings and layer costs.
See the [HTTP construction investigation](results-etag-comparison/construction/README.md) for isolated constructor and adapter costs.
See the [HTTP adapter benchmarks](results-etag-comparison/adapter/README.md) for the implemented changes, allocation counters and compatibility results.

See the [small JSON investigation](results-etag-comparison/small-json/README.md) for same-build controls and independent server launches.

What the Express layer of this package costs on top of uWS, and where that time goes. Five subjects serve the same
scenarios with the same answers (status, the headers that matter, the body):

| subject | what answers | file |
| --- | --- | --- |
| `uws` | the uWS API of this package, by hand: the floor | `uws.js` |
| `uws-express` | an Express application on this package (`express` is `--target`) | `app.js` |
| `express` | the same application on Express 5.3.0 and `node:http` | `app.js` |
| `ultimate-express` | the same application on ultimate-express 2.2.4 | `app.js` |
| `hyper-express` | the scenarios on the API of hyper-express 7.0.2 | `hyper.js` |

`server.js` resolves `uWebSockets.js` to the target for every subject, so all but `express` run on the uWS of this
checkout, and `express`, where `app.js` asks for it, to the target for `uws-express` and to ultimate-express for
`ultimate-express`.

## Setup

Linux, a C compiler as `cc`, and this package built (`dist/`). Then, here:

```bash
npm install --ignore-scripts --no-package-lock
```

ultimate-express and hyper-express depend on uWebSockets.js from GitHub, which comes with prebuilt binaries. The
`overrides` of `package.json` put `uws/` in its place, which loads `dist/` of this checkout: nothing is fetched from
GitHub, no prebuilt binary runs, and no package needs its install scripts.

The load generator is `load.c`, on uSockets from the submodule. `run.js` builds it into `build/load` when that is
missing or older than the source.

## Running

```bash
node run.js --check                        # each scenario's request to every subject: the same answer as Express?
node run.js                                # measure every scenario on every subject, then print the tables
node run.js --restart-each-round --rounds 10 --subjects uws,uws-express --scenarios json
node run.js --engine bun                   # uws and uws-express on Bun, where uWS is src/bun.js
node run.js --engine /path/to/node22 --rounds 3
node run.js --tables                       # the tables of what results/ holds
node run.js --generator-check --subjects uws --scenarios text,middleware
node run.js --profile uws,uws-express text,json
BENCH_NO_ETAG=1 node run.js --scenarios text,json,buffer,json-100k   # with app.disable('etag') in app.js
BENCH_FAST_ETAG=1 node run.js --subjects uws-express --scenarios text,json,buffer,json-100k   # explicit fastETag
BENCH_CLASSIC=1 node run.js --subjects uws,uws-express --scenarios json,json-100k --out results-classic
BENCH_CACHE=immutable node run.js --subjects uws-express --scenarios static,static-304,sendfile   # with the option cache
```

An unknown argument prints all options. `--target <file>` measures another build of the package (default:
`dist/index.js` here).

A scenario is measured in one process, all its subjects interleaved: a piece. When `BENCHSLOT` is set, each piece
runs as `$BENCHSLOT node run.js … --piece <scenario>`, a command that reserves cores and exports `BENCH_SERVER_CPU`
and `BENCH_CLIENT_CPU`. A finished piece is written to `results/<engine>/<scenario>.json`, and a run measures only
what is not there yet, so an interrupted run goes on where it stopped (`--fresh` measures everything again). A piece
takes about 10 + subjects × (3 + rounds × (warm-up + window + 0.5)) seconds; `run.js` refuses more than 420.

The server runs on `BENCH_SERVER_CPU`, the generator on `BENCH_CLIENT_CPU` and its hyperthread sibling, one thread
on each (without them, the first two cpus `run.js` may use). Servers run with `NODE_ENV=production`.

## Method

- 100 keep-alive connections (`--connections`), one request in flight on each, no pipelining; at most 8 for
  `static-32m`.
- Every server first gets 3 s of load. Then 7 rounds (`--rounds`): in each, every subject gets 1 s of warm-up and
  3 s measured (`--warmup`, `--window`), the order of the subjects turning by one from a round to the next.
- The generator parses every response (Content-Length, chunked, 304 without a body). Another status than the
  scenario's, a byte too many or a closed connection fails the piece.
- Over the window it counts the responses and reads the server's CPU time (user and system, all its threads, from
  `/proc/<pid>/stat`), the instructions the server executed in user space (`perf_event_open` on each of its
  threads, which a `perf_event_paranoid` of 2 allows; `perf` is not needed; "n/a" where the kernel refuses), the TCP
  segments sent both ways (`/proc/net/snmp`: in a network namespace of its own, as in a sandbox, only the
  benchmark's) and its own CPU time.

### Comparing small changes

The default runner keeps the same server process across rounds. Use `--restart-each-round` to measure variation across independent launches. Each round starts and warms all servers before rotating the measurement order. The three seconds of initial load and the configured warm-up are excluded from the measured window. Budget three extra seconds per subject for each additional round. This mode writes to `<out>/<engine>/restart-each-round/`. Pass the same flag to `--tables` to read those results. `--fresh` still controls whether to overwrite existing scores.

When two versions are close, compare several launches on the same cores and report both requests per second and instructions per response. A persistent difference between processes running the same code can exceed the effect being measured.

## Scenarios

`scenarios.js` holds the requests (a browser's headers, plus what a scenario needs) and the headers `--check`
compares, `data.js` the data. The floor answers the same without work the answer does not need: no ETag where the
scenario does not show one (Express puts a weak ETag on every `res.send`), the middlewares as five calls. On Bun,
where `respondWithFile` refuses a file of their type (Bun would add a `Content-Disposition`), it reads the large files
too.

| scenario | request | the application (`app.js`) | the floor (`uws.js`) |
| --- | --- | --- | --- |
| text | GET /text | `res.type('text/plain').send()` of 13 bytes | `writeHeader`, `end` |
| json | GET /json | `res.json()` of a 98-byte object | `JSON.stringify` |
| params | GET /users/42/posts/7 | route `/users/:id/posts/:post`, both echoed | a uWS route, `getParameter` |
| query | GET /search?q=express&page=2&limit=20 | three `req.query` fields echoed | `getQuery(key)` |
| headers | GET /headers, with X-Request-Id | three `req.get()`, three `res.set()` | `getHeader`, `writeHeader` |
| middleware | GET /middleware | five pass-through `app.use()` before the route | five function calls |
| router | GET /api/v1/items49 | a router mounted in a router, 50 routes, the last one hit | 50 uWS routes |
| cookies | GET /cookies, with three cookies | cookie-parser, two cookies read, one set with `res.cookie()` | `indexOf` on the header |
| post-json | POST /echo, 200 bytes of JSON | `express.json()`, one field echoed | `collectBody`, `JSON.parse` |
| static | GET /static/style.css | `express.static()` of a 1 kB file | `stat` and read per request, serve-static's headers |
| static-304 | GET /static/style.css, with a matching If-None-Match | `express.static()`, answered 304 | `stat`, the weak ETag, 304 |
| static-64k | GET /static/file-64k.bin | `express.static()` of a 64 kB file, the largest it reads whole | `stat` and read per request |
| static-1m | GET /static/file-1m.bin | `express.static()` of a 1 MB file, sent by the kernel | `stat`, `respondWithFile` |
| static-32m | GET /static/file-32m.bin | `express.static()` of a 32 MB file, sent by the kernel | `stat`, `respondWithFile` |
| static-range | GET /static/file-32m.bin, with a Range of 1 MB | `express.static()`, answered 206 | `stat`, `respondWithFile` |
| sendfile | GET /sendfile | `res.sendFile()` of the 1 kB file | as static |
| buffer | GET /buffer | `res.send()` of an 8 kB Buffer | `end(buffer)` |
| conditional | GET /conditional, with a matching If-None-Match | `res.json()`, answered 304 | `JSON.stringify`, explicit weak SHA-1 ETag for the shared request, 304 |
| not-found | GET /missing/page | four routes, none matches: 404 of the final handler | `any('/*')`, the final handler's page |
| write | GET /write | four `res.write()` and `res.end()`: chunked | four `write`, `end` |
| json-100k | GET /catalog | `res.json()` of 100 kB | `JSON.stringify` |

The static files are written to `<tmpdir>/uws-express-bench-public/` with a fixed mtime. The object of `json-100k`
goes through `JSON.parse` once, so its strings are flat as those of a parsed record are: made of template literals
alone, `JSON.stringify` of V8 took its slow path in some subjects and not in others, by when the collector ran while
each started ([express-comparison.md](../optimizations/express-comparison.md)).

## Reading the tables

The overhead table compares each framework with raw uWS in the same scenario and run. Extra CPU is the difference in median server CPU time per response. CPU overhead and throughput change each use `100 × (framework median / raw median − 1)` for their respective metric. Positive CPU means more work. Negative throughput means fewer responses per second. See the [paired ETag results](results-etag-comparison/README.md#overhead-relative-to-raw-uws). The [before and after measurements](results-etag-comparison/optimized.md) include three fresh launches per workload, allocation and compatibility checks. The [JSON overhead breakdown](results-etag-comparison/trace/README.md) includes an [interactive flame graph and heatmap](results-etag-comparison/trace/flame.html).

One table per scenario. A cell with a range is the median of the rounds and their minimum–maximum.

- **req/s**: responses per second in the window.
- **CPU µs/req**: the server's CPU time per response, what a request costs it: the column to compare. **user +
  system** splits it (medians).
- **instructions/req**: user-space instructions per response, all threads of the server: the steadiest measure of
  the work, blind to the kernel and to stalls.
- **segments/resp**: TCP segments per response, both ways. 2 is one segment of request and one of response; more
  means a response went out in more than one send, or a large body in more than one segment.
- **server busy**: the server's CPU time over the window. At 100% the server sets the pace; below, something else
  does, and req/s tell less than CPU µs/req.
- **generator busy**: the generator's CPU time per thread over the window. It must stay well below 100%.
- **CPU ×uws**: CPU per request over the floor's.

The summary has, per scenario, the floor's CPU per request, every subject's ratio to it, and what uws-express adds
in µs per request (user + system), with its instructions over the floor's.

System time is not a count of syscalls: every subject makes one `recv` and one `send` per response, yet the more a
server does in user space, the slower the same kernel paths run after it (colder caches and branch predictors).

## Generator check

`--generator-check` loads the first subject of `--subjects` from one generator thread and from two, interleaved as
in a bench. With the server 100% busy and the rate of two threads close to that of one, the generator is not what
limits the rate. Its tables (from `results/<engine>/generator-<scenario>.json`) end with the body bytes per
response.

## Profile

`--profile <subjects> <scenarios>` (Node only; comma lists or `all`) loads each subject and switches one tool on in
the server for one window each, through the control channel of `server.js` (`BENCH_CONTROL=1`):

1. 3 s with nothing on: the bytes allocated (`total_allocated_bytes`, Node 26), the garbage collections, the CPU
   time of each thread of the server, user and system.
2. 4 s of CPU profile (`node:inspector`, sampled every 100 µs). The server's threads other than the main one, the
   sampler's among them, move to the hyperthread sibling of the server's cpu for that window: on the main thread's
   cpu the sampler would only run when the main thread waits.
3. 2 s of sampling heap profile (every 8 kB, objects already collected kept in).
4. 1 s of counting the calls into the methods of the native `res` and `req`, wrapped on their shared prototypes
   (not for `express`).

The files go to `results/<engine>/profile-<scenario>/`: `<subject>.cpuprofile` (Chrome DevTools opens it),
`<subject>.heapprofile` and `summary.json`. For each scenario the report has:

- with more than one subject, a table of them side by side, with their differences to the first one (give `uws`
  first): CPU, instructions, the main thread's time by group, the other threads, bytes allocated, calls into the
  addon. Then the functions that take more self time than in the first subject, and the calls into the addon beyond
  its own.
- per subject, the 25 functions with the most self time and with the most total time, with file and line, the 15
  places that allocate the most, the calls into the addon per request, the garbage collections and the CPU time of
  each thread.

The groups are the layer's JavaScript (the files next to the target, or the package of an npm subject), the
application (`app.js`, `uws.js`, `hyper.js`, `data.js`, cookie-parser), calls into the addon (native functions with the names of uWS
methods), other V8 builtins and Node bindings, Node's own JavaScript (`node:*`), the garbage collector, native code
outside JS (uWS parsing and writing, libuv) and the kernel. They are µs per request of the main thread's time in the
first window, without the profiler and its overhead:

- the kernel is the main thread's system time;
- native code outside JS is the first subject's share of the samples there, less its kernel, and the same for every
  subject: that share moves from one run to the next by more than uWS's work differs between subjects. Where JS
  enters the kernel itself (the floor's synchronous file reads in static) it is 0, and part of the kernel's time
  is in the samples of those calls as well;
- the rest of the main thread's time goes to the other groups, in proportion to their samples.

While the profiler runs, Node reports the poll phase of the event loop as `(idle)`: with the server saturated, that
is uWS at work, and it counts as native code outside JS.
