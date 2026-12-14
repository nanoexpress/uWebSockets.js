# Bun adapter: per-request lifecycle and use() chain (`src/bun.js`)

Area: what happens between `Bun.serve` calling in and the user's handlers running — construction of
`HttpRequest`/`HttpResponse`, `TemplatedApp._handle` / `_answer` / `_threw`, the route closures of
`_routes()`, the `use()` chain (`_use`, the `_add` wrapper, `setYield`), and the pending path
(`onAborted`, abort signal). URL parsing, routing tree, accessors, Response building, bodies and
WebSockets were not touched.

**As combined** (`combined-bun.md`): kept 1 and kept 3 are in the combined `src/bun.js`. **Kept 2 is not:** the
review left it out, so the pending path (`_answer` when a handler attached `onAborted` and has not answered) is the
base's. The prebuilt 404 of kept 3 is also what the route compiler's early answer for a method without any handler
returns. The last section has the combined measurements.

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz), Linux 6.12, Bun 1.4.5. Shared machine: every timing ran
  inside `.tools/perf/benchslot`, server/micro pinned with `taskset -c $BENCH_SERVER_CPU`, load
  generator with `taskset -c $BENCH_CLIENT_CPU`; A (base `.tools/base/src/bun.js`) and B (worktree
  `src/bun.js`) interleaved ABAB in the same call, one fresh `bun` process per sample.
- **Micro, pipeline** (`micro.js`): the app's own entry points called in a loop with no network —
  the `GET` route function from `app._routes()` (a static route Bun matches itself) or `app._fetch`
  (fetch path). Per sample: 3 warm-up rounds, then 9 rounds of 300 000 requests, the sample is the
  fastest round; the table gives median and min–max over the samples. `FAKE=1` replaces Bun's native
  `Response`, `Request` and `AbortSignal` with plain JS objects so that only the adapter's JS is
  timed (with the real ones a native `new Response()` costs ~300 ns and a `request.signal` +
  `addEventListener` ~1.2 µs, which buries the adapter's own cost in noise). Scenarios: `s0` route
  answers synchronously, no `use()`; `u1`/`u3` one/three `use('/*')` middlewares in front;
  `a0` route attaches `onAborted` and answers in a later microtask (pending path).

  ```js
  // micro.js (essentials)
  for (let i = 0; i < nUse; i++) app.use('/*', (res, req) => { res.mark = i; });
  app.get('/hello', sync ? (res) => res.end('ok') : (res) => { res.onAborted(() => {}); pending.push(res); });
  const fn = app._routes()['/hello'].GET;            // or app._fetch for the fetch path
  for (let i = 0; i < N; i++) { sink += fn(reqs[i & 1023], server) === undefined ? 0 : 1;
      if (pending.length === 1024) { for (const res of pending) res.end('ok'); pending.length = 0; } }
  ```
- **End to end** (`e2e.sh`): `bun server.js <impl> <scenario> <port>` (same apps as the micro),
  a small C epoll load generator, 16 keep-alive connections, one request in flight each, 1 s warm-up
  then 3 s measured; CPU ns/request from the server's `utime+stime` in `/proc/<pid>/stat`.
  On this machine loopback HTTP through Bun costs ~14–25 µs CPU per request and run-to-run spread of
  req/s is ±25 %: changes worth tens of ns per request cannot show end to end.
- **Correctness**: `runtests all` (baseline before any edit: `node: PASS 130 lines`, `bun: PASS 82
  lines`, `cpp: FAIL (exit 2) 8495 lines, last: make: Leaving directory …/uWebSockets/tests` — the cpp
  suite already fails on the untouched base) and `diff.js`: base and worktree adapters serve the same
  app (4 `use()` middlewares that stop / yield / answer later / return a promise, routes that answer
  sync, with status and headers, with `write()`, `tryEnd()` whole and in parts, in a microtask, after
  a timer, `close()`, no answer, throw, `setYield`, double `end()`, request access after return,
  client abort, plus a non-native fetch-path route, `any()` and 404s), random paths, query strings,
  headers and methods (GET/POST/HEAD/DELETE), 20 ms client aborts; status, headers (without `date`),
  body or network error, and the handlers' side effects (`onAborted` calls, thrown errors) compared.

## Kept 1 — stream fields of `HttpResponse` as prototype defaults (pass 1, allocation/object layout)

**What changed.** `HttpResponse` constructor (`src/bun.js`): the four fields of the body stream
(`_controller = null`, `_offset = 0`, `_onWritable = null`, `_blocked = false`) are no longer
stored on every response; the same defaults are set once on `HttpResponse.prototype`.

**How it works.** Reads of `this._controller` etc. find the prototype's value until `_stream()`,
`write()` or `tryEnd()` assign one, which then creates the own property on that response only. Every
reader already starts from these defaults, so the values seen are the same as before.

**Why it is faster.** Each request allocates an `HttpResponse`. JSC sizes the inline property
storage of objects made by a constructor from the stores it sees in it: 12 → 8 own fields makes the
object smaller and drops four stores from every construction, i.e. less to allocate, initialise and
later scan/sweep per request. Only a streamed response (already the costly path: a `ReadableStream`
and its controller) pays one structure transition when the first of these fields is written; JSC's
inline caches at those sites stay at most 2 shapes (polymorphic, not megamorphic).

**Benchmark.**

In-process ABAB of the per-request objects (`ctor.js`: `bun.js` of A and B loaded in the same
process, fake `Response`; per iteration `new HttpResponse`, `new HttpRequest`, `res.end('ok')`;
21 rounds × 1 000 000 per side after 5 warm-up rounds; three runs in one benchslot call, plus an A/A
control of base against itself):

| run | A base ns/req median (min–max) | B ns/req median (min–max) | delta | A/A control delta |
| --- | --- | --- | --- | --- |
| 1 | 162.2 (116.9–219.6) | 136.3 (103.9–204.5) | −16 % | −3 % |
| 2 | 133.4 (117.9–220.9) | 114.1 (101.9–195.9) | −14 % | +0.5 % |
| 3 | 118.4 (105.9–230.4) | 99.8 (91.3–166.0) | −16 % | −0.7 % |

Pipeline micro, 9 ABAB samples each (`FAKE=1 .tools/lm/micro.sh 9 300000 s0 u1 u3 a0`, then with
Bun's real objects `FAKE=0 … s0 u3`), ns per request:

| scenario | A median (min–max) | B median (min–max) | delta |
| --- | --- | --- | --- |
| s0 (fake) | 64.1 (60.8–70.1) | 58.1 (57.1–59.9) | −9 % |
| u1 (fake) | 50.0 (47.0–51.1) | 41.8 (39.7–43.1) | −16 % |
| u3 (fake) | 58.9 (55.8–63.6) | 53.5 (51.9–54.9) | −9 % |
| a0 (fake) | 190.9 (179.6–229.2) | 170.9 (163.6–185.7) | −10 % |
| s0 (real Bun objects) | 261.4 (239.8–277.1) | 257.4 (245.2–281.9) | within noise |
| u3 (real Bun objects) | 289.6 (278.2–310.7) | 281.5 (268.7–307.2) | within noise |

End to end, `s0`, 7 ABAB rounds (`e2e.sh s0 /hello 7 3`): req/s A median 27 729 (16 624–32 455),
B 26 850 (20 304–32 025); CPU ns/req A 14 256 (13 249–16 843), B 14 525 (13 427–17 185) — **within
noise** (the saving is ~6–20 ns of a ~14 µs request).

**Correctness.** `runtests all` after the change: identical to the baseline (node PASS 130 lines,
bun PASS 82 lines, cpp FAIL exit 2 with the same last line). `diff.js`, 3 000 randomized requests
against base and new: 3 000 same, 0 differ (outcomes: 200 ×626, 201 ×53, 400 ×64, 403 ×103,
404 ×1713, `tryEnd` ×65, closed connection ×208, request access after return ×61, client abort ×53,
double end ×54). Note: `Object.keys(res)` no longer lists the four internal stream fields before a
stream starts (internal `_` fields; the addon's `HttpResponse` exposes none of them either).

## Kept 2 — abort signal made only when a pending answer outlives the microtasks (pass 2, lazy evaluation)

*Not in the combined file (left out by the review); kept here as the record of what was measured.*

**What changed.** `TemplatedApp._answer`, the pending branch (a handler attached `onAborted` and
has not answered when the handlers return). Before: in the executor of the returned promise,
`res._request.signal.addEventListener('abort', () => res._abort())`. Now the executor queues one
microtask; when it runs, a response that is already `_done` (answered, closed or upgraded meanwhile)
gets no signal at all; otherwise the signal is taken then, and `_abort()` is called at once if it is
already aborted, else the same listener is added.

```js
return new Promise((resolve) => {
    res._resolve = resolve;
    queueMicrotask(() => {
        if (res._done) return;
        const signal = res._request.signal;
        if (signal.aborted) res._abort();
        else signal.addEventListener('abort', () => res._abort());
    });
});
```

**How it works.** The handlers' own microtasks (e.g. `await` of an already resolved value, a
`Promise.resolve().then(() => res.end())`, an async middleware that answers after an in-memory await)
were queued before this one, so they have run when it runs. A response they answered has
`_done === true`; for it the listener would only ever have called `_abort()`, which returns at once
when `_done` — so skipping it changes nothing. A response still pending (or one that started a body
stream with `write()`, which leaves `_done` false) gets the listener as before.

Why no abort can be missed: Bun drains the microtask queue right after every `fetch`/route call,
before its event loop handles anything else. Measured (`drain.js`/`drain2.js`): a handler that checks
whether the previous call's microtask has run — 0 of 67 823 calls under 16-connection load, and 0 of
50 pipelined requests in one TCP write (static route and fetch path alternating), saw it not run. A
closed connection is an event-loop event, so it cannot come between the return and this microtask;
the `signal.aborted` check covers it anyway.

**Why it is faster.** In Bun `request.signal` is created lazily per request (a native `AbortSignal`
plus its JS wrapper, ~550 ns) and `addEventListener` on it costs ~700 ns more (`p.js`, best of 5 ×
1024: `signal` 533–691 ns, `signal+listener` 1254–1637 ns). Responses answered within the
microtasks of the request no longer pay either. The price on a response that really answers later is
one `queueMicrotask` (~90 ns in Bun, `p4.js`: `qmt-closure` 102 ns vs `none` 6 ns per call).

**Benchmark.** Pipeline micro, A = state after kept 1, B = this change, 9 ABAB samples of
`micro.sh 9 102400` (102 400 requests per round in batches of 1024; `a…` handler answers in a
microtask it queues, `m…` answers after the batch in a later macrotask; `…3` = three `use()` in front):

| scenario | A median (min–max) ns/req | B median (min–max) ns/req | delta |
| --- | --- | --- | --- |
| a0, real Bun objects | 4190.0 (3957.0–4472.7) | 1241.0 (1054.2–1534.2) | **−70 %** |
| a3, real Bun objects | 4273.7 (4049.0–4618.2) | 1197.6 (1063.2–1353.5) | **−72 %** |
| m0, real Bun objects | 3818.3 (3083.2–4098.3) | 3593.3 (3430.5–4320.6) | within noise |
| m3, real Bun objects | 3845.1 (3411.3–4426.9) | 3504.1 (3159.2–3960.2) | within noise |
| m0, `FAKE=1` (adapter JS only) | 312.7 (201.9–390.3) | 483.0 (400.4–597.8) | **+170 ns** (the extra microtask) |
| s0, `FAKE=1` (sync, unaffected) | 19.7 (18.9–21.4) | 19.0 (18.8–24.7) | same |

End to end, 7 ABAB rounds, A = after kept 1 (`AIMPL=p1.js e2e.sh a0|m0 /hello 7 3`; `a0` answers
in a microtask, `m0` with `setImmediate`):

| scenario | req/s A median (min–max) | req/s B median (min–max) | CPU ns/req A | CPU ns/req B |
| --- | --- | --- | --- | --- |
| a0 | 56 510 (48 185–61 586) | 62 338 (52 034–74 717) | 17 283 (16 183–19 438) | 15 979 (13 339–17 396) |
| m0 | 55 998 (52 987–66 668) | 56 933 (51 436–61 349) | 17 332 (14 999–17 886) | 17 096 (16 191–18 793) |

a0: +10 % req/s and −7.5 % CPU/request by median, but the ranges overlap — a trend, not proven end
to end on this machine. m0: within noise.

**Trade-off to know.** A pending answer that comes after real I/O (timer, socket, database) pays
~90–170 ns more JS per request (one microtask), which is ~3–5 % of the ~3.6 µs the pending path
costs with Bun's objects and was within noise there and end to end. A pending answer that comes
within the request's microtasks saves ~3 µs.

**Correctness.** `runtests all`: identical to the baseline. `diff.js` base vs new, 4 000 randomized
requests (incl. 84 client aborts of pending requests, compared by the `onAborted` calls they cause):
4 000 same, 0 differ. `abort.js`, 3 000 raw-socket requests per side, dropped after 0–5 ms (0 = right
after the write): 2 400 to a route that never answers — base 2 400 `onAborted`, new 2 400, none twice
— and 600 answered in a microtask: 0 `onAborted` on both.

## Kept 3 — the 404 answer cloned from one prebuilt `Response` (pass 3, caching/precomputation)

**What changed.** `TemplatedApp._answer`, the branch for a request no handler took: instead of
`new Response(NOT_FOUND, { status: 404 })` per request it returns `NOT_FOUND_RESPONSE.clone()`, where
`NOT_FOUND_RESPONSE = new Response(NOT_FOUND, { status: 404 })` is made once when `bun.js` loads.

**How it works.** `clone()` gives a new, independent `Response` with the same status, headers
(`content-type: text/plain;charset=utf-8`, set by the constructor for a string body) and body. The
prebuilt one is never sent or read, so its body is never used up.

**Why it is faster.** `new Response(string, init)` makes Bun convert the JS init object (read and
validate `status`, `statusText`, `headers`, build a `FetchHeaders`) and wrap the string body on every
call. `clone()` copies the already-built native status/headers and shares the immutable string body.
Measured per call (best of 30 × 1024, `p3.js`): `new Response(NOT_FOUND, {status: 404})` 466–505 ns,
same with a hoisted init object 468–503 ns (the init object allocation is not the cost),
`cached.clone()` 339–344 ns. RSS stays flat: 27 MB after 1 M clones, 28 MB after 3 M.

**Benchmark.** A = state after kept 2, B = this change, one benchslot call.

Pipeline micro (real Bun objects), `micro.sh 9 102400 n0 nu3` (`app._fetch` with `/nope/x`, which no
route takes; `nu3` with three `use('/*')` that pass):

| scenario | A median (min–max) ns/req | B median (min–max) ns/req | delta |
| --- | --- | --- | --- |
| n0 | 573.7 (565.8–608.1) | 531.3 (486.9–562.7) | −7 % |
| nu3 | 664.6 (647.6–685.4) | 575.4 (570.9–676.9) | −13 % |

End to end, `e2e.sh s0 /nope/x 7 3` (16 connections, every request a 404 through the fetch path),
7 ABAB rounds: req/s A median 63 669 (58 537–66 445), B 68 793 (65 496–71 183), +8 %; CPU ns/req
A 15 377 (14 999–16 831), B 14 439 (14 048–15 013), −6 %. The ranges touch at one end; the
direction agrees with the micro numbers.

**Correctness.** `runtests all`: identical to the baseline. `wire.js`: raw bytes (Date masked) of 75
request pairs — GET/HEAD/POST/DELETE/OPTIONS × 5 unmatched or matched paths × plain /
`Connection: close` / with a body, each pipelined with a second 404 — identical between A and B
(e.g. `HTTP/1.1 404 Not Found\r\ncontent-type: text/plain;charset=utf-8\r\nDate: X\r\nContent-Length:
81\r\n\r\n<html>…`). `diff.js` A vs B, 3 000 randomized requests (1 707 of them 404s): 3 000 same.

## All three together: base vs final, end to end

*This table is the state of this area alone, with kept 2. The combined file has kept 1 and kept 3 only; see
"As combined" at the end.*

One `benchslot` call per block, 7 ABAB rounds (9 for the second m-block), 16 connections, 3 s
measured after 1 s warm-up (`e2e.sh <scenario> <path> 7 3`, A = untouched base, B = final). Median
(min–max).

| scenario | req/s A | req/s B | CPU ns/req A | CPU ns/req B | verdict |
| --- | --- | --- | --- | --- | --- |
| s0 sync, no use() | 32 960 (31 289–35 247) | 31 791 (29 196–35 414) | 13 213 (12 294–14 275) | 13 284 (12 518–14 728) | within noise |
| u3 sync, 3 use() | 31 879 (28 899–33 185) | 32 240 (30 036–33 639) | 13 697 (13 155–14 648) | 13 250 (12 980–14 094) | within noise |
| a3 answer in a microtask, 3 use() | 21 578 (18 871–27 220) | 25 928 (20 065–31 119) | 19 368 (16 531–21 726) | 16 276 (14 674–20 765) | −16 % CPU by median, ranges overlap |
| m3 answer after `setImmediate`, 3 use() | 25 607 (19 795–28 261) | 26 098 (19 073–27 363) | 17 129 (16 158–19 365) | 17 370 (16 811–19 549) | within noise (+1.4 % CPU by median) |
| m0 answer after `setImmediate` | 20 348 (18 783–27 447) | 19 581 (18 208–26 728) | 17 364 (16 273–18 811) | 17 874 (17 085–19 039) | within noise (+2.9 % CPU by median) |
| 404 through fetch (`/nope/x`) | 25 433 (23 203–27 454) | 28 313 (23 007–30 399) | 17 169 (16 026–19 250) | 15 658 (15 022–17 820) | −9 % CPU by median, ranges overlap |

(An earlier 7-round m3 block in the same session gave CPU ns/req A 17 591 (17 213–18 583), B 18 617
(17 977–21 488); the 9-round repeat above is what is reported. Both point the same small way the
micro numbers predict for answers after I/O — the extra microtask of kept 2 — and both sit inside
the spread.)

Final correctness, base vs final: `runtests all` equal to the baseline; `diff.js` 5 000 randomized
requests — 5 000 same, 0 differ (200 ×1125, 201 ×100, 400 ×91, 403 ×134, 404 ×2809, closed ×389,
client abort ×114, request access after return ×89, `tryEnd` ×82, double end ×67); `abort.js`
3 000 raw-socket drops per side — 2 400/2 400 `onAborted` on both, none twice, 0 for answers made in
a microtask.

## Tried and rejected

- **Pass 4 (inlining / monomorphism, branch elimination) — dropped, nothing kept.**
  - *Route closure of `_routes()` calling the first two handlers from call sites of their own*
    (`handled = first !== undefined && (first(res, req) || (second !== undefined && second(res, req)))`,
    loop from index 2), so that the `use()` node closure and the route wrapper each get a monomorphic,
    inlinable call site instead of one polymorphic `handlers[i](res, req)`. With middlewares that do
    nothing (`MW=noop`, `FAKE=1`, 9 ABAB samples, ns/req median (min–max)): u1 69.4 (28.8–98.9) → 25.7
    (25.4–26.5), u3 81.8 (70.4–118.5) → 52.4 (34.1–87.7), 20 routes ru1 102.1 (32.9–159.1) → 29.3
    (28.0–30.0) — but A is bimodal (JIT luck) and with middlewares that write to `res` (`MW=mark`,
    the realistic case): u1 60.2 (39.0–72.5) → 70.7 (40.3–77.2) (worse), u3 82.3 (52.4–93.1) → 69.1
    (45.8–88.6), ru1 98.7 (79.4–177.7) → 77.2 (44.5–84.5), all inside the spread; with Bun's real
    objects u1 451.3 (402.0–514.8) → 426.8 (404.2–471.1), ru1 508.4 (365.0–539.4) → 487.9
    (449.0–515.9): within noise. Not a robust win: reverted.
  - *`_use`: `_locked` set once around the whole loop (one try/finally) instead of per handler*, the
    `ASYNC_USE` close moved after unlocking. `FAKE=1 MW=mark`, 9 samples: u3 51.5 (49.8–67.4) → 51.3
    (50.4–54.2), u8 73.9 (73.2–75.2) → 73.2 (71.8–74.4): no difference. Reverted.
- **Pass 5 (engine-specific: cheaper deferral / fewer closures on the pending path) — dropped,
  nothing kept.** Goal: win back the ~90 ns `queueMicrotask` that kept 2 adds when an answer comes
  after real I/O. Cost per deferred check including its run, best of 300 × 1024 (`p5.js`/`p4.js`,
  3 repetitions): `queueMicrotask(closure)` 118–136 ns, `queueMicrotask(sharedFn)` 90 ns, async
  function with `await undefined` 188–200 ns, `Promise.resolve().then(closure)` 131–140 ns. A shared
  queue drained by one `queueMicrotask` only amortises when several requests share a microtask
  checkpoint, and Bun drains after every request (0 of 67 823 calls batched, see kept 2), so it would
  save only the ~10–20 ns closure allocation — not measurable against ~3.6 µs of pending path; a
  shared promise executor (module variable instead of a closure) likewise ~10 ns. Nothing beat the
  kept form; no change made.
- **Pass 1 variant: `_resolve` also as a prototype default** (8 → 7 own fields): `ctor.js`, 3 runs of
  21 rounds: 162.5 → 148.2, 132.8 → 111.4, 119.5 → 103.7 ns — no better than the four stream fields
  alone (162.2 → 136.3, 133.4 → 114.1, 118.4 → 99.8) and it adds a structure transition to every
  pending answer. Not kept.
- **`signal.onabort = fn` instead of `addEventListener`** on the pending path: 1218–1268 ns vs
  1254–1637 ns per request incl. creating the signal (`p.js`) — inside the spread. Not kept.

## Appendix — essential harness code (scratch files were removed)

```js
// ctor.js: both bun.js files loaded in one process with HttpResponse/HttpRequest exported, fake Response
function run(M) { const t0 = Bun.nanoseconds();
  for (let i = 0; i < 1e6; i++) { const res = new M.HttpResponse(request, server);
    const req = new M.HttpRequest(request, '/hello', null); res.end('ok');
    sink += res._response.body.length + (req._yield ? 1 : 0); }
  return (Bun.nanoseconds() - t0) / 1e6; }
for (let w = 0; w < 5; w++) { run(A); run(B); }  for (let k = 0; k < 21; k++) { a.push(run(A)); b.push(run(B)); }

// p.js / p3.js / p4.js / p5.js: cost of one operation on fresh objects, best of N rounds of 1024
t('signal+listener', (r) => { r.signal.addEventListener('abort', () => s++); });   // r = new Request(url)
t('new404', () => { s += new Response(NF, { status: 404 }).status; });  t('clone', () => { s += cached.clone().status; });
t('qmt-closure', (i) => { queueMicrotask(() => { s += i; }); });  // each round ends with await setImmediate

// drain.js: does Bun run a request's microtasks before the next request?
Bun.serve({ port, fetch() { total++; if (drained !== seq) batched++; seq++;
  queueMicrotask(() => { drained = seq; }); return new Response('ok'); } });
```

End to end: `bun server.js <bun.js> <scenario> <port>` builds the app (`use('/*', (res) => { res.mark = i; })`
n times; `app.get('/hello', …)` answering with `res.end('ok')`, or `res.onAborted(() => {});` then
`Promise.resolve().then(() => res.end('ok'))` (a…) or `setImmediate(() => res.end('ok'))` (m…)); the
load generator is a C epoll client: N keep-alive connections, `GET <path> HTTP/1.1\r\nHost: …\r\n\r\n`,
next request on a connection as soon as `HTTP/1.1 ` of the previous answer is read; req/s over the
window; server CPU = Δ(utime+stime) of `/proc/<pid>/stat` / requests.

## As combined

Kept 1 and kept 3 are in the combined `src/bun.js`; kept 2 is not, so the pending path is the base's
(`combined-bun.md`). The prebuilt 404 of kept 3 also serves the route compiler's early answer to a method that has
no handler anywhere.

End to end, combined file against the untouched base: the apps of this write-up, 8 interleaved rounds, a fresh
server per run, 32 keep-alive connections (not 16 as above), 1.5 s warm-up then 3 s. CPU = server utime+stime
per request; median (min–max).

| scenario | req/s base | req/s combined | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| `s0`: `GET /hello`, sync, no `use()` | 88 679 (87 004–90 107) | 88 165 (86 866–90 142) | 11 277 (11 098–11 455) | 11 343 (11 094–11 474) | +0.0 % (−1.8 % … +2.7 %), lower in 4 of 8 |
| `u3`: the same behind three `use('/*')` | 88 819 (85 302–90 878) | 88 214 (85 928–89 444) | 11 239 (11 040–11 684) | 11 336 (11 217–11 676) | +0.2 % (−1.8 % … +5.1 %), lower in 4 of 8 |
| `a3`: three `use()`, `onAborted`, the answer in a microtask | 68 786 (66 413–69 377) | 67 923 (66 859–70 020) | 14 563 (14 414–15 057) | 14 747 (14 234–14 957) | +0.2 % (−1.5 % … +2.2 %), lower in 4 of 8 |
| 404 through `fetch` (`/nope/x`) | 66 915 (63 737–68 206) | 68 697 (64 888–69 887) | 14 946 (14 661–15 637) | 14 533 (14 309–15 411) | −2.5 % (−7.0 % … +0.6 %), lower in 6 of 8 |

All four are within noise; the per-round medians run from −2.5 % to +0.2 %. As in the original measurements, kept 1
and kept 3 save tens of ns per request, which this machine does not resolve end to end. Without kept 2, `a3` is
where it was in the base. The micro numbers above still describe kept 1 and kept 3.
