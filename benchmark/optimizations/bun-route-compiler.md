# Bun adapter: route compiler and matcher (`src/bun.js`)

Area: how registered routes become something that matches a request under Bun — the router tree,
`collectHandlers`, `runHandlers`, and what `_routes()` hands to `Bun.serve({ routes })`.

**As combined** (`combined-bun.md`): all five optimizations are in the combined `src/bun.js`. The two prices this
write-up names are gone there: a parameter read through `fetch` no longer splits the path (end of 2), and a
request whose method has no handler anywhere gets its 404 without the url being read (end of 5). The last section
has the combined measurements.

## How it was measured

- Machine: Intel Xeon E5-2696 v3 @ 2.30 GHz (18 cores / 36 threads, `schedutil`), Linux 6.12, Bun 1.4.5.
  Shared with other jobs; every command runs in a sandbox (seccomp, private network namespace), which
  makes a request cost about 20–25 µs of server CPU where the JS of this file is 1–2 µs of it.
- All timing runs through `benchslot` (two reserved cores, server pinned to one, load generator to the other).
- **Requests per second are not usable on this machine**: the same server gave 14 000 to 37 000 req/s
  from one run to the next, depending on what the neighbours did. The end-to-end number is therefore
  **server CPU per request** (on-CPU nanoseconds of all threads of the server from
  `/proc/<pid>/task/*/schedstat`, divided by the responses counted), measured **paired**: the base
  server and the new server listen at the same time, pinned to the same core, and a C load generator
  (epoll, keep-alive, 128 connections, half to each server, the listed requests in rotation) drives both
  for 2 s warm-up + 3–4 s. Whatever disturbs one disturbs the other. Which server starts first alternates
  per round. An A/A control of this method (base against base) gives a per-round delta of ±2 % and a
  median within ±0.5 %; between two calls a systematic bias of up to ±4 % was seen once, so
  **anything below 5 % is treated as noise**.
- Micro-benchmarks call the compiled matcher in-process, base and new alternating (ABAB…), 3 warm-up
  rounds, 9 measured rounds, the result of every call consumed.
- "base" is the untouched `src/bun.js` (`.tools/base/dist/bun.js`).

Bench server (both sides, the file under test as argument):

```js
const uws = require(path.resolve(process.argv[2]));          // base or new bun.js
const app = uws.App();
const ok = (res) => { res.end('ok'); };
const id = (res, req) => { res.end(req.getParameter(0)); };
// scenario "siblingok"
app.get('/user/:id', ok).get('/user/me', ok);
// scenario "sibling"
app.get('/user/:id', id).get('/user/me', ok);
app.listen('127.0.0.1', port, () => {});
```

Paired run (inside `benchslot`), per round:

```sh
taskset -c $BENCH_SERVER_CPU bun srv.js base/bun.js $port     siblingok & p1=$!
taskset -c $BENCH_SERVER_CPU bun srv.js src/bun.js  $((port+1)) siblingok & p2=$!
LG2="$((port+1)) $p2" taskset -c $BENCH_CLIENT_CPU ./lg $port 128 1 2000 3000 $p1 GET /user/123 GET /user/4567 GET /user/abc
# lg: epoll client, counts "\r\n\r\n" per connection, reads schedstat of both pids at the start and
# the end of the measured window, prints req/s and CPU ns/request of each side
```

## 1. A parameter route next to a static one is matched by Bun (`collectHandlers`, `reaches`, `_routes`)

**What changed.** `_routes()` gives a pattern to `Bun.serve` only when the handlers the router tree
would call are the same for every url Bun matches to it. `collectHandlers` used to give up as soon
as a parameter of the pattern met a static segment in the tree: `/user/:id` next to `/user/me` — a
very common shape — was not a Bun route, and every `GET /user/123` came through `fetch`:
`request.url` read, the path cut out and split, the tree walked.

Now `collectHandlers` takes a `guards` map. Where a parameter of the pattern meets a static child, it
records "segment *k* must not be `me`" instead of giving up (and records nothing when no handler
below that child can be reached by the rest of the pattern — the new `reaches()`). `_routes()` turns
the guards into a route handler that looks at `request.params`, which Bun has already filled in:
one `Set.has` per parameter. A value that is in the set goes to `_handle` (the tree, as before);
everything else runs the precomputed handler list without reading `request.url`.

Bun matches the path as it was sent and decodes parameters; the tree matches the path of
`request.url`, which the URL parser has normalised. The guard is built so that the fast path is taken
only where both agree:

- guards exist only for patterns whose static segments are plain (`[\w.~-]*`, not `.`/`..`) and that
  have no wildcard; a static sibling that is not plain (`a%20b`) makes the pattern fall back as before;
- every parameter value of such a route is checked, also the unguarded ones: `.`, `..` (which is also
  what `%2e` decodes to) and a value containing `\` go to the tree, because `request.url` would drop
  or split such a segment;
- a raw segment equal to a plain sibling decodes to itself, so the set catches it; a segment that
  only *decodes* to the sibling (`m%65`) is caught too and the tree then decides (it does not match
  `me`, as before);
- patterns that were Bun routes before get exactly the handler they had (no checks added).

One more line was needed. Bun hands a HEAD request to the GET handler of the matched pattern when
the pattern has no HEAD handler. The base has that hole already (`get('/a/:id')` + `head('/a/me')`:
`HEAD /a/zz` runs the GET handler, where the tree — and the addon — answer 404), and adding routes
moves it around. `_routes()` now registers `fetch` as the HEAD handler wherever GET is a route and
HEAD is not, so HEAD always follows the tree. **This is the one intended behaviour difference to the
base: HEAD requests that the base let slip into a GET handler now get what the router says.**

**Why it is faster.** `request.url` is the expensive part: Bun builds the absolute URL string
(`http://host/path?query`) lazily, on first access, and that alone is 7.7 % of the CPU of a request
here (table, rows "url"). `request.params` is already there for a route with parameters (0.0 %).
On top of `request.url` the fallback slices the path, splits it into an array of segment strings and
walks the tree recursively; the guard is one hash lookup of a string Bun has already made.

**Benchmark.** Paired server CPU per request, `GET /user/123`, `/user/4567`, `/user/abc` in rotation:

| what | rounds | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| end-to-end, handler does not read the url (`siblingok`), CPU ns/request | 7 | — | — | **−14.6 %** per round (−16.3 % … −12.4 %), new lower in 7 of 7 |
| end-to-end, handler calls `getParameter(0)` (`sibling`, + `/user/me`), CPU ns/request | 10 | 23 888 (19 180–25 317) | 23 228 (19 024–24 610) | −2.2 % per round (−4.0 % … +4.5 %): **noise** |
| micro, dispatch of one request, handler does not read the url, ns | 9 | 1 592.6 (1 421.3–1 694.6) | 782.4 (733.9–869.2) | **−50.9 %** |
| micro, same, handler calls `getParameter(0)`, ns | 9 | 1 699.1 (1 538.1–1 935.1) | 1 766.4 (1 522.8–1 920.4) | +4.0 %: noise (base against base in the same harness: +6.1 %) |
| reference: bare `Bun.serve` route, handler reads `request.params.id` vs nothing | 6 | — | — | +0.0 % (−4.7 % … +0.4 %) |
| reference: bare `Bun.serve` route, handler reads `request.url` vs nothing | 6 | — | — | +7.7 % (+7.0 % … +8.8 %) |

Plainly: the win is there when the handlers of the route do not read the url. `getParameter()` gets
its value from `request.url` (that accessor is outside this area), so a handler that reads its
parameter pays for the url either way and ends up where it was; nothing gets slower. The micro
number has no `request.url` cost in it at all (a plain object stands for the request): it is the
JS saved — slice, split, tree walk.

Micro-benchmark, essential part:

```js
const make = (file) => { const app = require(file).App();
  app.get('/user/:id', (res) => { res.end('ok'); }).get('/user/me', (res) => { res.end('ok'); });
  const route = app._routes()['/user/:id']?.GET;                 // new: a route; base: undefined
  return (request) => (route ? route(request, null) : app._fetch(request, null)); };
const reqs = [...Array(1024)].map((_, i) => ({ method: 'GET', url: `http://localhost:3000/user/${i * 7919}`, params: { id: String(i * 7919) } }));
const run = (f) => { const t = Bun.nanoseconds(); for (let i = 0; i < 2e6; i++) sink += f(reqs[i & 1023]).status; return (Bun.nanoseconds() - t) / 2e6; };
```

**Correctness.**

- `runtests all`: the three lines equal the baseline (below).
- Differential check at the socket: random route sets (2–23 registrations of `get`/`post`/`put`/`del`/
  `patch`/`head`/`options`/`any`/`connect`/`trace`/`ws`/`use`, also `use(pattern, null)`, a third of
  the sets with routes added after `listen`; patterns of static, `:param`, `*`, repeated and unnamed
  parameters, `..`, `%20`, `\`, trailing slashes) are registered on a base app and a new app; the same
  raw requests go to both over TCP (three quarters derived from the registered patterns; segments
  such as `me`, `m%65`, `%2e`, `..`, `a\b`, `a%2Fb`, empty, non-ASCII; queries; `//`; absolute-form
  targets). Every handler records itself with `getParameter(0)`, `getParameter(1)`,
  `getParameter('id')`, `getParameter('x')`, `getUrl()`, `getQuery()`, `getMethod()`, then answers or
  yields depending on a hash of its id and the url, so order, parameters and the 404 fall-through all
  show in the response. Status line, trace header, content-length and body are compared.
  - all methods but HEAD, base vs new: **400 sets, 100 000 requests, 0 mismatches** (the new app
    answered 8 026 of them from a route that the base sent through `fetch`);
  - HEAD included, new vs the tree alone (base with all routes through `fetch`), plain segments:
    **300 sets, 75 000 requests, 0 mismatches**;
  - HEAD included, base vs new: 29 of 75 000 differ, all of them HEAD requests that the base gave to
    a GET handler (see above).

## 2. The tree is walked over the path string, not over an array of its segments (`runHandlers`, `_handle`)

**What changed.** For a request that comes through `fetch`, `_handle` used to do
`req._segments = path.split('/')` and `runHandlers` compared `segments[at]` with the names of the
children. Now `runHandlers(node, path, at, res, req)` gets the path itself and the index where the
current segment starts: it finds the end of the segment with `path.indexOf('/', at)`, compares a
static child with `name.length === end - at && path.startsWith(name, at)`, a parameter child with
`end !== at`, and recurses with `end + 1`; "no segment left" is `at > path.length`. `_handle` starts
it past the first slash. `req._segments` stays `null`: `getParameter()` already fills it on first
use (`this._segments ??= this.getUrl().split('/')`), with the same array as before.

**Why it is faster.** `split('/')` allocates an array and one string per segment — about 300 ns here
for `/api/users/123`, more than everything else the matcher does. `indexOf(x, from)` and
`startsWith(x, at)` work on the characters in place and allocate nothing (scan + compare measured at
about 100 ns for the same path). A request whose handlers read no parameter — the 404 fall-through, a
catch-all `any('/*')`, a wildcard route such as static files — never needs the array, and after
optimization 1 that is most of what still comes through `fetch`.

**The price, plainly.** A request that comes through `fetch` *and* reads a parameter now pays for the
scan and then for the same split as before (in `getParameter`): about 190 ns more in the
micro-benchmark. End to end that is inside the noise.

*As combined, the split is gone:* when `runHandlers` descends into a parameter child it pushes the start and end
of that segment on a module-level array (`bounds`, popped again when the branch fails), and `getParameter()` of a
request the walk matched slices the segment with them. Against the base, a request through `fetch` that reads one,
two or three parameters costs −12.7 %, −2.6 % and +1.9 % (about +16 ns) in the micro-benchmark of the last
section; end to end the `/pair/:a/:a` mix is −2.1 % CPU per request, inside the noise.

**Benchmark.** App: 8 resources × 7 routes (`/api/<r>`, `/api/<r>/:id`, `/api/<r>/search`,
`/api/<r>/:id/children/:child`, …), `/health`, `/assets/*`, `/files/:dir/*`, `/pair/:a/:a`,
`any('/*')` answering 404.

| what | rounds | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| micro, no parameter read: `/nope/#`, `/api/unknown/#/zzz`, `/favicon.ico`, `/api/users/#/extra`, `/files/img/a/b/#.png`, `/files/css/#.css?v=3`; ns/dispatch | 25 | 1 953.6 (1 759.7–2 794.6) | 1 488.0 (1 386.7–1 688.5) | **−23.8 %**; per round −24.1 % (−47.0 % … −13.5 %) |
| micro, parameter read: `/pair/#/x`, `/pair/#/y?q=1` (repeated name, so not a Bun route); ns/dispatch | 25 | 1 828.4 (1 723.2–2 117.5) | 2 024.3 (1 789.5–2 192.1) | **+10.7 %**; per round +9.9 % (−1.6 % … +21.3 %) |
| micro control, base against base, the two mixes | 25 | — | — | −1.1 % and −0.3 %; per round −0.2 % (−13.5 % … +15.7 %) and −1.1 % (−23.3 % … +10.0 %) |
| end-to-end, 404 through `any('/*')`: `GET /nope/x`, `/api/unknown/12/zzz`, `/favicon.ico`, `/api/users/42/extra`; CPU ns/request | 7 | 18 943 (18 309–19 834) | 18 015 (17 436–18 444) | −6.2 % per round (−7.0 % … −2.0 %), new lower in 7 of 7 — at the edge of what this machine resolves |
| end-to-end, parameter read through `fetch`: `GET /pair/123/x`, `/pair/4567/y`; CPU ns/request | 7 | 15 293 (14 418–16 822) | 15 496 (14 924–16 248) | +3.0 % per round (−3.4 % … +7.5 %), new lower in 2 of 7: **noise** |

Micro-benchmark, essential part (a plain object stands for the request; `Bun.gc(true)` before each
round; 8 warm-up rounds; the order of base and new alternates per round):

```js
const dispatch = (request) => app._fetch(request, null);        // app built from base or new bun.js
const reqs = [...Array(1024)].map((_, i) => ({ method: 'GET', url: 'http://localhost:3000' + list[i % list.length].replace('#', i * 7919) }));
const run = (f) => { Bun.gc(true); const t = Bun.nanoseconds(); for (let i = 0; i < 5e5; i++) sink += f(reqs[i & 1023]).status; return (Bun.nanoseconds() - t) / 5e5; };
```

**Correctness.**

- `runtests all`: equal to the baseline.
- In-process differential of the `fetch` path (`app._fetch(request)` of base and new with the same
  request objects, so every request walks the tree): random route sets as in 1 (0–25 registrations,
  also patterns without a leading slash, `//`, `**`, `:*`, `a:b`), urls derived from the patterns
  and random ones (empty segments, `m`/`me`/`mee`/`meme` prefixes, `:`, `*`, non-ASCII, queries with
  slashes, urls without a path such as `http://h`), 13 methods; the trace has every handler called,
  in order, with `getParameter(0)`, `getParameter(1)`, `getParameter('id')`, `getParameter('x')`,
  `getUrl()`, `getQuery()`, and the status: **4 000 sets, 2 000 000 requests, 0 mismatches**.
- The socket-level differential of 1 again (all methods but HEAD): 200 sets, 50 000 requests, 0 mismatches.

## 3. Routes added while the app listens are compiled incrementally (`_routes`, `_compile`, `_touched`, `_add`, `use`)

**What changed.** Every `get()`/`post()`/`use()`/… on an app that listens calls `_changed()`, which
called `_routes()`: all patterns × 7 methods walked through three trees and one closure made for
each, then `server.reload()`. Adding *n* routes after `listen` was O(n²) twice over — once in this
file, once inside Bun's `reload`.

Now the app keeps what it compiled: `_native` maps a pattern to its split form, `_table` is the
routes object given to Bun, and `_stale` says which (pattern, method) pairs must be compiled again.
`_add()` and `use()` call `_touched(pattern, method)`, which marks only the routes that the change
can reach: a route is stale when its pattern goes the same way down the tree as the changed one, as
far as both have segments, or has a parameter or wildcard where the ways part (there
`collectHandlers` looks at every child, so even the existence of a new child matters); two static
segments that differ rule it out. A method tree stales only its method; `any()`, `use()` and a
pattern that is new stale all seven. `_routes()` recompiles the stale pairs (`_compile`, the body of
the old loop), replaces the entry of the pattern by a new object, and returns the table. While the
app does not listen nothing is tracked (`_stale = null`): `listen` compiles everything once, as before.

**Why it is faster.** The work per added route drops from "all routes" to "the routes this one can
affect" — typically the pattern itself and a few neighbours. What remains is `server.reload()`,
which re-reads the whole table inside Bun on every call; that half is not in this file (see
"Tried and rejected": batching the reloads).

**Benchmark.** `bun reg.js <bun.js> <n> <port> late|early`, base and new alternating, each in a fresh
process pinned to the bench core; three requests check that the routes work.

```js
const app = uws.App(); const h = (res) => { res.end('ok'); };
if (late) app.listen('127.0.0.1', port, () => {});             // late: listen first
// server.reload is wrapped to time it
for (let i = 0; i < n; i++) { const r = `r${i >> 2}`; const k = i & 3;
  if (k === 0) app.get(`/api/${r}`, h); else if (k === 1) app.post(`/api/${r}`, h);
  else if (k === 2) app.get(`/api/${r}/:id`, h); else app.get(`/api/${r}/search`, h); }
if (!late) app.listen('127.0.0.1', port, () => {});            // early: the usual order
```

| what | rounds | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| 200 routes added after `listen`, total ms | 7 | 294.3 (272.3–305.3) | 163.6 (158.3–210.2) | **−44.4 %** |
| … of which outside `server.reload` (this file), ms | 7 | 162.4 (146.6–175.9) | 40.8 (37.3–56.1) | **−74.9 %** |
| 800 routes added after `listen`, total ms | 7 | 4 767.8 (4 583.4–5 076.1) | 3 127.3 (2 891.4–3 204.8) | **−34.4 %** |
| … of which outside `server.reload`, ms | 7 | 2 283.6 (2 021.3–2 469.4) | 253.9 (235.3–293.8) | **−88.9 %** |
| … of which `server.reload`, ms | 7 | 2 583.4 (2 395.8–2 669.7) | 2 872.9 (2 656.1–2 938.4) | +11 %: Bun is given more routes since 1 |
| 1 600 routes added after `listen` (single runs on shared cores, indicative only) | 1 | 46.4 s | 30.5 s | −34 % |

The end-to-end number here *is* the total: wall time until the routes are in place.

The usual order — register, then listen — got slower at this point of the work, by the bookkeeping
and by the guards of optimization 1: 4 000 routes then `listen` 632.9 ms (619.4–667.8) → 708.8 ms
(673.1–911.8), +12.0 %; 200 routes 19.8 ms → 23.9 ms. Optimization 4 takes that back and more; the
final numbers of this order are in its table.

**Correctness.**

- `runtests all`: equal to the baseline.
- Incremental against whole: random route sets as before; the app starts to "listen" (a stand-in
  server whose `reload` does nothing) after a random number of registrations, and after later
  registrations its table is compared with the table of a fresh app given the same registrations and
  compiled at once: same patterns and methods, and every route function called with 6 requests
  (parameter values that include the static siblings, `..`, `a\b`), traces and statuses compared.
  **6 000 sets, 18 990 table comparisons, 5 168 850 route calls, 0 mismatches.** (The first version
  of the staleness rule was wrong — it let a deeper static mismatch rule a route out although the
  route had a parameter where the new child appeared — and this check caught it in 13 of 944 comparisons.)
- Socket-level differential of 1 with every set adding a random part of its routes after `listen`:
  all methods but HEAD, base vs new, 300 sets, 60 000 requests, 0 mismatches; HEAD included, new vs
  the tree alone on plain segments, 200 sets, 40 000 requests, 0 mismatches.
- In-process differential of 2: 1 000 sets, 500 000 requests, 0 mismatches.

## 4. Tree nodes know the kind of their children and find a static child by name (`Node`, `addHandler`, `childrenFor`, `runHandlers`, `collectHandlers`, `reaches`)

**What changed.** A node had one array of children, and everything looked through all of it,
comparing names as strings (`name === '*'`, `name === ':'`, `name === segment`): `addHandler` to find
a child, `collectHandlers` for every pattern × method at `listen`, `runHandlers` for every request
that comes through `fetch`. With many static siblings under one node (`/api/<resource>` × 1000) that
is a scan of 1000 strings per level.

A node now also has

- `kind` (0 static, 1 parameter, 2 wildcard) and `rank` (its place among its siblings: upgrade
  routes first, then static, parameter, wildcard; the tree of `use()` the other way around) as small
  integers, set once in the constructor;
- `statics`: a `Map` from name to the static children of that name (one, or two when a `ws()` route
  shares the name), and `others`: the parameter and wildcard children (at most four).

`children` stays as it was, in the same order. `addHandler` finds a child through `statics`/`others`
and inserts by `rank` from the end. `collectHandlers` and `reaches` take, for a static segment of a
pattern, `childrenFor(node, segment)` — the children of that name merged with `others` by rank —
instead of all children. `runHandlers` compares `kind` instead of names, and at a node with more
than 16 static children (`WIDE`) takes the segment out of the path once, gets the children of that
name from the `Map` and merges them with `others` by rank; below that it scans as before (measured:
the scan is faster up to a few dozen children, the lookup costs about 200 ns flat).

The order in which children are tried is the one of `children` in every case: the children skipped
are static children of another name, which could not match.

**Why it is faster.** An integer compare against a string compare for the kind; a hash lookup
against a linear scan for the name. At `listen`, `collectHandlers` was 44 % of all CPU samples of
"register 1 200 routes and listen" (`bun --cpu-prof`), nearly all of it in that scan.

**Benchmark.**

| what | rounds | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| register 4 000 routes, then `listen` (`reg.js … early`, see 3): total ms | 9 | 1 262.2 (1 159.2–1 331.4) | 597.7 (580.4–648.7) | **−52.6 %** |
| same, second call on a quieter core pair | 9 | 628.2 (579.9–1 296.6) | 292.1 (280.9–614.7) | **−53.5 %** |
| … the 4 000 registrations alone, ms | 7 | 155.9 (153.3–179.8) | 44.3 (42.3–47.2) | **−71.6 %** |
| … `_routes()` alone, ms | 7 | 288.7 (276.2–323.8) | 44.4 (37.2–63.1) | **−84.6 %** |
| … `Bun.serve()` alone, ms | 7 | 156.0 (149.7–175.2) | 177.4 (174.2–227.3) | +13.7 %: more routes for Bun since 1 |
| register 200 routes, then `listen`: total ms | 9 | 43.9 (34.3–64.6) | 39.1 (35.8–43.6) | −10.9 %: **noise** (registrations 11.1 → 9.1 ms, `_routes()` 7.1 → 9.6 ms) |
| micro, request through `fetch` at a node with 1 000 static children (`/api/r0…r999`, `GET /api/x<i>` → 404 by `any('/*')`), ns/dispatch | 15 | 48 615.6 (47 620.4–50 145.0) | 1 620.2 (1 548.9–1 995.3) | **−96.7 %** |
| micro, same shape with *k* static children of mixed names, ns/dispatch: k = 8 | 11 | 1 448.6 (1 433.2–1 482.2) | 1 119.8 (1 105.0–1 147.9) | −22.7 % (mostly 2) |
| k = 16 | 11 | 1 636.0 (1 507.8–1 889.1) | 1 276.0 (1 240.1–1 354.2) | −22.0 % |
| k = 17 (first node that looks up by name) | 11 | 1 594.0 (1 564.8–1 991.9) | 1 385.4 (1 377.7–1 461.8) | −13.1 % |
| k = 64 | 11 | 2 336.6 (2 300.9–2 555.8) | 1 349.3 (1 317.6–1 749.8) | **−42.3 %** |
| k = 1 000 | 11 | 28 518.1 (27 838.6–29 346.4) | 1 461.3 (1 413.0–1 537.3) | **−94.9 %** |
| end-to-end, 1 000 static siblings, `GET /api/x1`, `/api/nope`, `/api/r77/x` (404 through `fetch`): CPU ns/request | 7 | 57 251 (54 603–61 667) | 33 388 (32 164–37 323) | **−41.3 %** per round (−42.5 % … −39.5 %), 7 of 7 |
| end-to-end, 100 static siblings, same requests: CPU ns/request | 7 | 21 052 (20 567–24 892) | 17 572 (17 294–20 833) | **−15.5 %** per round (−20.2 % … −14.1 %), 7 of 7 |
| micro, `kind` instead of name compares alone, small nodes (mixes of 2; against this file with the name compares put back) | 25 ×2 | — | — | −0.8 % / −8.2 % and −2.3 % / −6.2 %: **noise** |

Plainly: for an app with a handful of siblings per level nothing measurable changes at request
time; the win is registration time and nodes with many static children. The crossover of scan and
lookup (k from 1 to 64, scan forced against lookup forced):

```
k        1     2     4     8    16    64        (ns/dispatch, median of 11)
scan   528   567   546   569   616   940
lookup 717   735   747   754   765   787
```

(names of mixed length; with names of equal length, `r0…r999`, the scan costs about 28 ns per child
instead of 6, which is why the limit is 16 and not 40.)

Micro-benchmark of the wide node, essential part:

```js
for (let i = 0; i < 1000; i++) app.get(`/api/r${i}`, ok);
app.any('/*', (res) => { res.writeStatus('404').end('nope'); });
const reqs = [...Array(1024)].map((_, i) => ({ method: 'GET', url: `http://localhost:3000/api/x${i}` }));
const run = () => { Bun.gc(true); const t = Bun.nanoseconds(); for (let i = 0; i < 1e5; i++) sink += app._fetch(reqs[i & 1023], null).status; return (Bun.nanoseconds() - t) / 1e5; };
```

**Correctness.**

- `runtests all`: equal to the baseline.
- In-process differential of 2 (fetch path, base vs new): **4 000 sets, 2 000 000 requests, 0 mismatches**;
  again with the lookup by name forced at every node (`WIDE = 0`, which puts upgrade routes, `use()`
  trees and parameter/wildcard siblings through the merge): **4 000 sets, 2 000 000 requests, 0
  mismatches**; and with the limit as shipped on sets of up to 300 registrations over 61 static
  names, so that nodes really are wide: **600 sets, 900 000 requests (652 998 answered by a route), 0 mismatches**.
- Socket-level differential of 1, routes partly added after `listen`: all methods but HEAD, base vs
  new, 400 sets, 100 000 requests, 0 mismatches; HEAD included, new vs the tree alone on plain
  segments, 300 sets, 75 000 requests, 0 mismatches; `WIDE = 0`, all methods but HEAD, 150 sets,
  30 000 requests, 0 mismatches.
- Incremental against whole (3): 4 000 sets, 10 247 table comparisons, 2 239 962 route calls, 0 mismatches.

## 5. Bun is not given routes that `fetch` answers identically (`_compile`, `_add`, `use`)

**What changed.** `_routes()` registered every pattern for all seven methods, also where no handler
exists: `get('/health')` became seven routes, six of them a closure that answers 404. Bun's cost to
take a route table — in `Bun.serve()` and in every `server.reload()` — grows with the number of
(pattern, method) entries: 1 000 patterns cost 23.4 ms per reload with seven methods and 6.3 ms with
two (table below).

`_compile()` now leaves an entry out in two cases where the request, coming through `fetch` instead,
gets exactly the same answer:

- the method has no handler anywhere in the app — no tree of that method, no `any()`, no `use()`.
  Then the tree walk finds nothing for any url, as the left-out route did for any url it matched;
- the pattern is static, its segments are plain (`[\w.~-]*`, not `.`/`..`), and the handler list is
  empty. Bun matches a static pattern only for exactly that path, `request.url` leaves such a path
  as it is, and the tree walk for it is what `collectHandlers` computed: nothing.

Entries with handlers, and empty ones of patterns with parameters or wildcards in an app that has
handlers for the method, stay (for those the path Bun matched and the path of `request.url` can
differ, see 1). Where GET is a route and HEAD is left out, HEAD is `fetch` (the line of 1). When a
method gets its first handler, or `any()`/`use()` their first, everything is compiled anew once
(`_stale = null`), since entries of other patterns are then due.

**Why it is faster.** Less for Bun to parse, sort and store per `serve`/`reload`; fewer closures made here.

**The price, plainly.** A request with a method the app has no handler for, to a path that is a route
for other methods (`POST /user/me` where only `get` routes exist), got its 404 from a Bun route and
now gets the same 404 through `fetch`: +13.1 % CPU for such a request (row below). Requests that
have a handler are not touched.

*As combined, the price is gone:* `_handle()` first looks the method up. When it has no tree, there is
no `any()` and no `use()` — the very case in which this optimization leaves the entry out — the request
gets a clone of the prebuilt 404 (lifecycle, kept 3) without `request.url` being read or a
`HttpRequest`/`HttpResponse` being made. The same three requests now cost −6.6 % CPU against the base
(last section).

**Benchmark.** `reg.js` as in 3 (per resource: `get /api/r`, `post /api/r`, `get /api/r/:id`,
`get /api/r/search`: 21 entries before, 8 now). "before" in the first block is this file after
optimization 4.

| what | rounds | before median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| micro: `Bun.serve()` alone with the table of 4 000 routes, ms | 7 | 359.2 (346.6–472.5) | 141.1 (125.7–150.4) | **−60.7 %** |
| register 4 000 routes, then `listen`: total ms | 9 | 600.6 (586.9–671.7) | 384.9 (377.2–394.8) | **−35.9 %** |
| register 200 routes, then `listen`: total ms | 9 | 41.2 (35.3–51.0) | 38.8 (34.0–46.9) | −5.8 %: **noise** |
| 200 routes added after `listen`: total ms | 7 | 350.3 (333.3–411.3) | 233.9 (218.8–300.7) | **−33.2 %** (`server.reload` 234.3 → 125.5) |
| 800 routes added after `listen`: total ms | 7 | 5 892.8 (5 602.2–6 378.1) | 2 873.6 (2 720.0–3 398.6) | **−51.2 %** (`server.reload` 5 331.7 → 2 487.5) |
| price: `POST /user/me`, `DELETE /user/123`, `OPTIONS /user/me` on the `siblingok` app (404), base vs new, CPU ns/request | 7 | 13 118 (12 699–13 791) | 14 881 (14 349–15 611) | **+13.1 %** per round (+11.3 % … +16.0 %) |

Bun alone, by entries (`Bun.serve({ routes })`, then `server.reload` 9 times, median):

```
patterns 1000 methods 7: Bun.serve 25.8 ms  reload 23.42 ms (22.15-24.28)
patterns 1000 methods 2: Bun.serve  6.1 ms  reload  6.31 ms (6.18-6.81)
patterns 1000 methods 1: Bun.serve  6.0 ms  reload  6.07 ms (5.82-6.36)
patterns 3000 methods 7: Bun.serve 162.7 ms reload 161.63 ms (160.97-163.51)
patterns 3000 methods 2: Bun.serve 48.8 ms  reload 39.73 ms (39.07-40.82)
```

**Correctness.** On the final file:

- `runtests all`: equal to the baseline.
- Socket-level differential (1), routes partly added after `listen`: all methods but HEAD, base vs
  new: **500 sets, 125 000 requests, 0 mismatches**; HEAD included, new vs the tree alone on plain
  segments: **400 sets, 100 000 requests, 0 mismatches**; HEAD included, base vs new: 80 of 100 000
  differ, **all 80 are HEAD requests** (the base's GET-handler hole, see 1); with `WIDE = 0`: 150
  sets, 30 000 requests, 0 mismatches.
- In-process differential of the fetch path (2): 4 000 sets, 2 000 000 requests, 0 mismatches; with
  `WIDE = 0`: 4 000 sets, 2 000 000 requests, 0 mismatches; wide nodes: 600 sets, 900 000 requests, 0 mismatches.
- Incremental against whole (3): 6 000 sets, 16 290 table comparisons, 2 937 360 route calls, 0 mismatches.

## All five together, against the base

| what | rounds | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- | --- |
| `GET /user/123`, `/user/4567`, `/user/me` with `/user/:id` next to `/user/me`, handlers that do not read the url: CPU ns/request | 7 | 14 831 (14 654–14 984) | 12 854 (12 693–13 075) | **−12.7 %** per round (−13.6 % … −12.3 %), 7 of 7 |
| register 4 000 routes, then `listen`: ms | 9 | 615.2 (588.7–836.7) | 180.2 (173.8–183.2) | **−70.7 %** |
| register 200 routes, then `listen`: ms | 9 | 19.8 (19.4–20.9) | 18.3 (17.3–19.0) | −7.6 % |
| 200 routes added after `listen`: ms | 7 | 277.1 (261.5–303.3) | 103.6 (98.5–123.2) | **−62.6 %** |
| 800 routes added after `listen`: ms | 7 | 4 554.4 (4 388.1–4 665.5) | 1 349.2 (1 329.9–1 393.5) | **−70.4 %** (this file 2 209.3 → 120.9, `server.reload` 2 385.1 → 1 228.3) |

Test lines, before any edit and after the last one:

```
node: PASS   130 lines   last: All ESM tests passed
bun: PASS   82 lines   last: All engine tests passed
cpp: FAIL (exit 2)   8495 lines   last: make: Leaving directory '<worktree>/uWebSockets/tests'
```

## Decision points for the reviewer

1. **HEAD (optimization 1).** The base lets a HEAD request run the GET handler of a pattern whose
   HEAD route could not be compiled (Bun's HEAD-to-GET fallback). The new code closes that hole
   (`entry.HEAD ??= this._fetch`), because adding routes moved it around and could have opened it in
   new places. It is a behaviour difference to the base, in the direction of the router tree and of
   the addon; 80 of 100 000 random requests in the differential show it, all HEAD.
2. **Fetch path with a parameter read (optimization 2)** is about 190 ns slower in the micro-benchmark
   (end to end inside the noise), fetch path without one about 470 ns faster. *As combined: settled, the
   parameter bounds are recorded during the walk (end of 2).*
3. **Wrong-method 404s (optimization 5)** cost 13 % more CPU; in exchange `Bun.serve`/`reload` take a
   table that is up to 4× cheaper. *As combined: settled, `_handle()` answers them before reading the url
   (end of 5).* Dropping optimization 5 is taking the first `if` clause and the
   `handlers.length === 0 && fixed && plain` clause out of `_compile` and the two `_stale = null` lines.

## Tried and rejected

- **Requests per second as the end-to-end number.** The same server gave 14 441–37 130 req/s (base)
  and 14 687–36 321 (new) over 15 alternating rounds; CPU per request measured one server at a time
  still spread 23 050–29 159 ns. Replaced by the paired measurement described at the top.
- **`request.params` for the guard — does reading it cost?** Bare `Bun.serve` route reading
  `request.params.id` against one reading nothing: +0.0 % per round (−4.7 % … +0.4 %). Reading
  `request.url`: +7.7 % (+7.0 % … +8.8 %); both: +7.6 %. So the guard is free and the url is the cost.
- **Parameter routes whose handler reads the parameter.** `getParameter()` takes the segment from
  `request.url`, so such a request pays for the url with or without optimization 1: −2.2 % per round
  (−4.0 % … +4.5 %), noise. Serving `getParameter()` from `request.params` would remove that cost,
  but Bun's values are decoded (`a%20b` → `a b`) and the accessor is outside this area. Not done.
- **Wildcard patterns that fall back** (`any('/*')` next to other routes, `/static/*` next to
  `/static/x/y`) as guarded Bun routes: Bun gives a wildcard route no parameter (`params` is `{}`),
  so a guard would need `request.url` — the very cost to avoid. Not done.
- **Optimization 1 without the HEAD line.** 9 of 12 000 socket-level requests differed from the
  base, all HEAD: requests the base gives to a GET handler and the new table gave to a HEAD route of
  a more specific pattern, or the other way around. Hence the line, and decision point 1.
- **First staleness rule of optimization 3** ("a deeper static mismatch rules a route out"): wrong,
  13 of 944 table comparisons differed. Replaced by the rule in the file.
- **Integer `kind` instead of name compares, alone, at request time:** −0.8 % / −8.2 % and −2.3 % /
  −6.2 % in two runs of 25 rounds — inside the spread. Kept only because optimization 4 needs the field.
- **Lookup by name at every node** (`WIDE = 0`): slower below about 40 static children of mixed names
  (717 ns against 528 ns per dispatch at one child, 765 against 616 at 16, 787 against 940 at 64).
  Hence the limit.
- **Leaving out more entries in optimization 5** — every entry of a plain static pattern whose
  handlers are only catch-alls (`any('/*')`), which `fetch` also answers identically: would cut the
  table further (7 → 2 methods is 4.2× cheaper for Bun), but moves real traffic such as CORS
  preflights to the slower `fetch` path. Not done.
- **Keeping HEAD as a Bun route in optimization 5** when it has no handler (a second method next to
  GET costs Bun nothing measurable: 6.07 against 6.31 ms): needs HEAD to be recompiled with GET in the
  incremental path; the request is a 404 either way. Not done.
- **Batching `server.reload()`** (one reload per tick instead of one per registration) would remove
  the remaining 1 228 ms of 1 349 ms for 800 late routes. Not done: `reload` throws on a pattern Bun
  rejects (non-ASCII, for one), and today that exception comes out of the `get()`/`post()` call that
  added it; deferred, it would not.
- **Not tried:** a cache from path to handler list for the fetch path (a `Map` lookup needs the hash
  of a fresh substring, about what the walk of a small tree costs); generated matcher code
  (`new Function`), which also changes what the module needs from its environment.

## As combined

All five optimizations are in the combined `src/bun.js` (`combined-bun.md`), with two changes that remove the
prices above:

- **Parameter bounds.** `runHandlers` records where each parameter segment starts and ends on the way down
  (`bounds`), and `getParameter()` of a request it matched slices with them. Nothing is split any more; see the end
  of 2. Alternatives measured in the combined file:
  - the split on demand of 2: +21.2 % with one parameter read, +12.2 % with two;
  - the start alone, with the end found again by `indexOf`: +5.2 % to +6.7 % with three;
  - resuming from the last segment found (an earlier run's way): +14.7 % with three, +8.6 % without a read;
  - every percentage is against the base, measured with that variant put into the combined file.
- **An early 404.** `_handle()` answers a method that has no tree, no `any()` and no `use()` with a clone of the
  prebuilt 404 before it reads the url; see the end of 5.

The HEAD line of 1 (`entry.HEAD ??= this._fetch`) is the parity the review asked for. Of the 361 HEAD requests in
which old and new differ in the 60 000-request differential, 342 get exactly the addon's answer, and the other 19
follow two addon bugs (`combined-bun.md`).

Micro (in-process; the full route call with Bun's `new Response`; 11 interleaved rounds, ns per request; median and
min–max):

| what | base | combined | delta |
| --- | --- | --- | --- |
| `/user/:id` through `fetch`, one parameter read | 614.4 (608.4–765.9) | 536.3 (531.2–575.3) | −12.7 % |
| two parameters read through `fetch` | 773.9 (763.2–796.0) | 753.8 (745.2–787.8) | −2.6 % |
| three parameters read through `fetch` | 836.5 (833.8–856.1) | 852.7 (849.2–868.3) | +1.9 % (≈ +16 ns; was +190 ns) |
| the same route, no parameter read | 675.1 (668.9–683.5) | 583.5 (574.7–598.3) | −13.6 % |
| route Bun matched, `/user/:id` | 544.1 (531.2–554.0) | 431.7 (426.7–437.0) | −20.7 % |
| 404 through `any('/*')` | 811.4 (804.6–836.1) | 631.4 (625.8–638.1) | −22.2 % |
| wrong-method 404 | 530.3 (525.6–545.8) | 221.5 (219.1–234.7) | −58.2 % |

End to end: 8 interleaved rounds (ABBA), a fresh server per run, 32 keep-alive connections, 1.5 s warm-up then 3 s.
CPU = server utime+stime per request; "per round" = combined/base − 1 of the two runs of a round. These are
sequential runs, not the paired method above, so the req/s column carries more noise.

| scenario | req/s base | req/s combined | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| `siblingok`: `/user/:id` next to `/user/me`, handlers that read nothing | 68 778 (67 224–70 549) | 84 908 (79 520–85 872) | 14 550 (14 174–14 875) | 11 758 (11 625–12 534) | −18.8 % (−21.7 % … −11.6 %), lower in 8 of 8 |
| `sibling`: the same with `getParameter(0)` | 67 162 (64 721–68 823) | 67 894 (66 852–70 490) | 14 891 (14 578–15 451) | 14 680 (14 186–14 908) | −1.5 % (−5.1 % … +0.3 %), lower in 7 of 8 |
| 404 through `any('/*')`, the app of 5, four unknown paths | 60 904 (57 127–62 815) | 64 796 (62 205–65 451) | 16 392 (15 920–17 505) | 15 433 (15 253–16 022) | −5.6 % (−12.7 % … −2.1 %), lower in 8 of 8 |
| price 1: `/pair/123/x`, `/pair/4567/y?q=1` (fetch path, two parameters read) | 67 044 (65 397–68 271) | 68 573 (62 492–69 675) | 14 891 (14 696–15 291) | 14 559 (14 352–15 949) | −2.1 % (−4.4 % … +7.7 %), lower in 7 of 8 |
| price 2: `POST /user/me`, `DELETE /user/123`, `OPTIONS /user/me` on the `siblingok` app (404) | 83 109 (77 553–85 120) | 88 872 (86 056–91 169) | 12 020 (11 787–12 851) | 11 245 (10 969–11 620) | −6.6 % (−12.5 % … −2.1 %), lower in 8 of 8 |

Clear, lower in 8 of 8 rounds: `siblingok` −18.8 %, the 404 mix −5.6 %, and price 2 −6.6 %. Before, price 2 was
+13.1 %. `sibling` −1.5 % and price 1 −2.1 % are within noise. Price 1 was +190 ns in the micro-benchmark; it is no
longer a slowdown.
