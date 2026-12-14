# bun-url-path: request URL parsing in the Bun adapter (`src/bun.js`)

Area: how `src/bun.js` turns `request.url` from `Bun.serve` into what handlers read. That covers
`HttpRequest._parse`, `getUrl`, `getParameter`, `getMethod` and `getCaseSensitiveMethod`.

**Kept: 2 optimizations.** Both are in `HttpRequest`. Each is a clear win in the micro-benchmark. End to end, both are within noise.

**As combined** (`combined-bun.md`): both are in the combined `src/bun.js`. `getParameter()` differs in two places,
marked below and summed up in the last section: a request that came through `fetch` slices its parameter with the
bounds the tree walk recorded, and a number index is made an unsigned integer as the addon does.

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads, 2.3 GHz), Linux 6.12, Bun 1.4.5 (JavaScriptCore).
- The machine is shared and was heavily loaded the whole time (load average about 60–70 on 36 threads). Run-to-run
  spread was large, often 2× between min and max of one series. That is why every comparison below is interleaved,
  and also reported as **paired ratios**: B/A of the two adjacent measurements in each round.
- Every timing run went through `benchslot`, with the measured process pinned via `taskset -c $BENCH_SERVER_CPU`.
- Micro-benchmarks run the **real code**. They load both bun.js files (base = `.tools/base/dist/bun.js`, new =
  `src/bun.js`) and pull out their internals:

  ```js
  // load.js
  const src = fs.readFileSync(file, 'utf8'); const m = { exports: {} };
  new Function('module', 'exports', 'require', src +
    '\nmodule.exports.__ = { HttpRequest, TemplatedApp, runHandlers, parametersOf, segmentsOf };')(m, m.exports, require);
  ```

  Each round runs base then new (or the reverse), over 1000 inputs × N repetitions. The first 3 rounds are warm-up.
  Every result goes into a `sink` that is printed at the end.
- End to end: `server.js` is a `uWS.App()` from the given bun.js with these routes:
  - `get('/user/:id')`: `getParameter(0)`, `getMethod()`
  - `get('/api/:ver/items/:item')`: `getParameter('item')`, `getUrl()`, `getMethod()`
  - `any('/*')`: `getUrl()`, `getMethod()`, `getQuery()`

  A Node client (`drive.mjs`, 8 connections, 16 pipelined requests each, pinned to `$BENCH_CLIENT_CPU`) sends a
  cyclic list of request paths. It alternates between the base server and the new server, 3 s each, for 15 rounds,
  after a 2 s warm-up. It records req/s and the server's user+system CPU time per request, read from
  `/proc/<pid>/stat`.

## 1. `getMethod()`: no `toLowerCase()` for the usual methods (pass 1, caching / precomputation)

**What changed:** `HttpRequest.getMethod()`. A `switch` maps `GET POST PUT DELETE PATCH HEAD OPTIONS` to string
literals. Any other value still goes through `method.toLowerCase()`.

**How it works / why it is faster:** On JavaScriptCore, `String.prototype.toLowerCase` on a string with upper-case
letters allocates and fills a new string on every call. The `switch` compares against constant atom strings. The
method string from Bun is short, so each comparison is a length check plus a few characters. The result is an
existing literal, so nothing is allocated and the GC has nothing to collect. The output is identical for every input:
each case returns exactly what `toLowerCase()` returns for it, and every other value falls through to
`toLowerCase()`.

**Benchmark.** Micro: `getMethod()` on 1000 real `Bun.serve` Request objects. They were collected inside a
server's `fetch`, with method mix GET×4, POST, PUT, DELETE, PATCH, HEAD, OPTIONS. Each one is wrapped in each
version's `HttpRequest`, with 500 repetitions per round. The timing includes `_live()` and Bun's `method` getter.

| | base (ns/call) | new (ns/call) | rounds | paired new/base | delta |
|---|---|---|---|---|---|
| order base,new | 310.1 (219.7–628.8) | 92.6 (45.3–219.9) | 30 | 0.287 (0.206–0.450), 30/30 < 1 | −70% |
| order new,base | 361.3 (211.4–636.6) | 91.7 (40.9–197.7) | 30 | 0.258 (0.194–0.396), 30/30 < 1 | −74% |

End to end (mix of 6 paths, 9 × 3 s, base vs this change only): base 30505 req/s (24703–34903), 20744 ns CPU/req
(18818–21887). New: 30858 req/s (25097–38180), 21088 ns CPU/req (20396–23376). **Within noise.** The saving is about
0.2 µs out of roughly 20 µs of server CPU per request.

**Correctness:**
- Differential check of base vs new `getMethod()` on 1.1 million strings, with **0 differences**. The inputs were all
  standard methods, CONNECT/TRACE/PROPFIND/M-SEARCH, lower- and mixed-case variants, `__proto__`, `constructor`,
  `''`, non-ASCII (`İ`, `ß`), and 1M random strings of length 0–8.
- Accessing a dead request throws the same error in both versions.
- `runtests all` matches the baseline.

## 2. `getParameter()` on a route Bun matched: cut out one segment instead of splitting the url (pass 3, algorithmic)

**What changed:** `HttpRequest.getParameter()`. When the segments are already known, nothing changes:
`_handle()` split the url for the router, or a fixed `_routes()` route preset them. When they are not known (a
`Bun.serve` route with parameters, where neither the url nor the tree was used), the method no longer runs
`getUrl().split('/')` and caches the array. Instead it walks `at` slashes with `indexOf('/', from)` and slices out
just that segment. If the url has fewer than `at` slashes, it returns `undefined`, which is what `split('/')[at]`
gives.

*As combined:* `_handle()` no longer splits the url (route compiler, optimization 2), so the segments are known only
for a fixed route. A request that came through `fetch` takes the start and end of its parameter that `runHandlers`
recorded on the way down; the walk of this change remains for the routes Bun matched.

**How it works / why it is faster:** `split('/')` allocates a JS array plus one substring per segment, and the handler
only wants one of them. The walk is `at` calls to `indexOf` with a starting position, then one `slice`. JSC's
single-character `indexOf` is a tight native scan. One allocation replaces N+1 allocations. With two parameter reads
the walk runs twice and still wins, but by less.

**Benchmark.** Micro: 1000 urls, half `http://127.0.0.1:20103/user/<n>` and half
`/api/v<k>/items/<n>`. They are plain `{url}` objects with fresh (non-atom) strings. Note that a Bun Request stored
past its response returns `url === ""`, so stored Requests cannot be used here. Each url gets a
`new HttpRequest(req, null, null)`, the pattern from `parametersOf('/user/:id' | '/api/:ver/items/:item')`, and one
or two `getParameter` calls (by index and by name). 100 repetitions per round. The timing includes `getUrl()`, which
does `_parse()`.

| | base (ns/req) | new (ns/req) | rounds | paired new/base | delta |
|---|---|---|---|---|---|
| 1 call, order base,new | 862.4 (615.2–1289.9) | 522.8 (332.3–798.4) | 30 | 0.585 (0.540–0.619), 30/30 < 1 | −41% |
| 1 call, order new,base | 976.7 (716.4–1325.6) | 529.4 (344.8–738.3) | 30 | base/new 1.798 (1.668–2.078) | −44% |
| 2 calls | 1018.7 (693.2–2328.4) | 844.7 (480.7–2294.7) | 30 | 0.832 (0.625–0.986), 30/30 < 1 | −17% |

End to end, final tree (changes 1+2) vs base, 15 × 3 s each:

| paths | base req/s | new req/s | base CPU ns/req | new CPU ns/req |
|---|---|---|---|---|
| `params.txt`: `/user/12345`, `/api/v1/items/987`, `/user/abcdef`, `/api/v2/items/42` (all Bun-matched routes with parameters) | 38558 (25068–48773) | 43897 (29857–55245) | 20989 (19616–22848) | 19742 (17559–21409) |
| `mix.txt`: the above plus `/static/js/app.min.js`, `/search?q=hello&page=2`, `/` (fetch path) | 19090 (17026–29669) | 19857 (17691–34272) | 20717 (17269–23468) | 20111 (18650–22284) |

The medians improve by 3–6% in CPU per request, but the ranges overlap. **End to end, this is within noise** on this
machine.

**Correctness:**
- Differential check of base vs new on 300 000 random urls × 13 parameter lookups each, plus `getUrl()` and
  `getQuery()`: **4.2 million comparisons, 0 differences**.
- The urls covered 4 host forms, including `[::1]` and `https` with a port, and 0–9 random segments. Segments were
  built from `a b 1 %20 : * . - İ ? # & =` and could be empty, so the inputs include double slashes, trailing slashes
  and `?` inside the path. 30% of urls had a query containing `/`. Fixed cases included `http://h/`, `http://h//`,
  `/a//b/`, `/?a=/b/c` and `/a?`.
- Patterns: 205 in total, with 1–7 segments, up to 9 parameters, and `/`. Indexes covered 0–11, names that exist and
  names that do not, `-1` and `1.5`. (*As combined:* `1.5` now reads parameter 1, as the addon does; see below.)
- 20% of cases preset the segments (the `_handle` path) and 80% left them `null`.
- `runtests all` matches the baseline.

## Tests

Before any edit, and after each kept change (identical every time):

```
node: PASS   130 lines   last: All ESM tests passed
bun: PASS   82 lines   last: All engine tests passed
cpp: FAIL (exit 2)   8495 lines   last: make: Leaving directory '…/uWebSockets/tests'
```

The cpp suite already fails this way on the untouched base, and it is outside this area.

## Tried and rejected

- **Pass 2, lazy evaluation: do not slice the query in `_parse`.** The idea was to store the url and the index of the
  `?`, and slice only when `getQuery()` asks. Micro: the `_handle` prologue (`new HttpRequest` + `_parse` + `split`),
  run on 1000 mock urls.
  - 1/3 with a query: base 1179.9 (1096.1–1715.9) vs lazy 1108.8 (1047.3–1525.8) ns.
  - All with a query: base 1225.4 (680.3–1782.2) vs lazy 1112.2 (613.3–1337.3), 30 rounds.
  - Paired, 60 rounds: lazy/base 0.944 (0.896–1.089) in one order, but base/lazy 0.983 (0.728–1.074) in the reverse
    order.

  The difference follows the run order, not the code, and stays inside the spread. It would also add two fields to
  every request. Dropped.

  (The first measurements of this pass were invalid and were redone. Stored Bun Requests have an empty `url`, and an
  input bug made every path `/`.)
- **Pass 4, caching: a `Map` from url to `{path, query, segments}`**, capped at 1024 entries and replaced when full.
  - 50 distinct urls (all hits): 545.1 (458.4–934.6) → 72.1 (54.9–135.1) ns.
  - 20 000 distinct urls, as with ids in paths (all misses): 564.0 (356.7–914.7) → 727.4 (578.2–882.4) ns, **+29%**.

  Real traffic with ids in its paths misses the cache, so the cost lands on the common case. Dropped.
- **Pass 5, engine-specific primitives.** String-primitive micro (`micro6.js`, 40–60 rounds):
  - Skipping the host with `indexOf('/', 8)` took 81.8 (51.1–214.6) ns, and a `charCodeAt` loop took 113.0
    (52.8–245.3). `indexOf` stays.
  - `slice` took 174.5 (132.5–380.5) and `substring` 173.7 (123.6–344.5): the same.
  - Walking path segments with a `charCodeAt` loop beat `indexOf` on its own: 136.5 (89.7–315.0) vs 206.9
    (153.4–462.7). Inside the real `getParameter`, though, it was mixed:
    - 1 call: paired cc/idx 1.031 (0.927–1.138), and idx/cc 0.956 (0.908–1.131) in the reverse order.
    - 2 calls: 0.883 (0.791–0.941).

  No consistent win. Dropped.
- **Building segments with an `indexOf` loop instead of `split('/')`** (`micro4.js`, path + segments of 1000 mixed
  urls, 22 rounds): the loop took 1226.2 (1045.8–1715.7) ns and `split` took 1010.1 (953.5–1836.1). JSC's native
  `split` with a single-character separator wins, so `split` stays.

## As combined

Both changes are in the combined `src/bun.js` as described, with two differences in `getParameter()`:

- **Requests that came through `fetch`.** The router walks the path string and no longer splits it (route compiler,
  optimization 2). While `runHandlers` descends into a parameter child it pushes the start and end of that segment on
  a module-level array (`bounds`, two numbers per parameter, popped when the branch fails). `getParameter()` of a
  request the walk matched (`req._walked`) is then one `slice`. This replaced the route compiler's split-on-demand,
  which cost about 190 ns per request that reads a parameter. Routes Bun matched keep the walk of change 2.
- **A number index is converted as the addon converts it** (`Uint32Value`, here `index >>>= 0`). `getParameter(1.5)`
  reads parameter 1 and `getParameter(NaN)` reads parameter 0; before, both returned `''`. This is a parity fix from
  the addon-against-adapter check, with a case in `tests/engines.js`.

Measured with the combined file against the untouched base, in one `benchslot` call. Micro: 11 interleaved rounds,
the route function or `app._fetch` called in-process, including Bun's `new Response`; ns per request, median
(min–max). End to end: 8 interleaved rounds, a fresh server per run, 32 keep-alive connections, 1.5 s warm-up then
3 s; this write-up's server (`/user/:id`, `/api/:ver/items/:item`, `any('/*')`, six paths in rotation).

| what | base | combined | delta |
| --- | --- | --- | --- |
| micro, `getParameter(0)` on the route Bun matched for `/user/:id` | 544.1 (531.2–554.0) | 431.7 (426.7–437.0) | −20.7 % |
| micro, `getParameter(1)` + `getParameter('x')` on the route Bun matched for `/a/:x/b/:y` | 624.4 (618.5–634.3) | 575.3 (570.2–588.3) | −7.9 % |
| micro, `/user/:id` through `fetch`, `getParameter(0)` | 614.4 (608.4–765.9) | 536.3 (531.2–575.3) | −12.7 % |
| end to end, server CPU ns/request | 15 650 (15 356–16 019) | 15 371 (14 728–16 180) | −1.9 % per round (−4.3 % … +3.8 %), lower in 6 of 8: **noise** |
| end to end, req/s | 63 796 (62 425–64 903) | 65 060 (61 804–67 898) | +2.1 % per round: **noise** |

As in the original measurements, the end-to-end effect of this area is within noise.
