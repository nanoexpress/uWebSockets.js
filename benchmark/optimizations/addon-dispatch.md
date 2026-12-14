# Addon dispatch: from a matched route into the JS handler

Area: `src/AppWrapper.h` (HTTP part), `src/addon.cpp`, the dispatch helpers of `src/Utilities.h`.
Engine: Node 26.15 (V8 14.6.202.34) with the addon. Nothing in the submodule, the request accessors,
the response methods, `NativeString`, the WebSocket code or `src/bun.js` was touched.

Three optimizations were kept. Together, base against final, 9 interleaved rounds each:

| Server (8 connections) | req/s, median (min–max) | user instructions/request | user cycles/request |
| --- | --- | --- | --- |
| hello world, pipelined 128 | 892 518 (768 546–932 016) → 949 926 (846 149–976 292), **+6.4 %** | 6146.5 (6145.9–6150.2) → 5859.1 (5858.7–5859.6), **−4.68 %** | 2881 (2762–3081) → 2619 (2604–2903), −9.1 % |
| same, 15 rounds | 872 515 (794 709–931 371) → 908 349 (817 171–983 869), +4.1 % | 6146.4 (6146.1–6148.2) → 5859.1 (5858.8–5860.7), −4.68 % | 2823 (2719–3064) → 2695 (2554–2945), −4.6 % |
| 1 `use()` + route, pipelined | 795 960 (762 520–816 430) → 824 497 (781 810–857 095), +3.6 % | 7199.1 (7198.6–7199.4) → 6898.4 (6898.0–6907.0), **−4.18 %** | 3234 (3128–3372) → 3113 (3002–3194), −3.8 % |
| 3 `use()` + route, pipelined | 690 187 (612 474–735 279) → 713 466 (609 958–778 513), +3.4 % | 8036.4 (8035.7–8038.5) → 7615.4 (7614.4–7619.4), **−5.24 %** | 3630 (3453–4135) → 3469 (3313–4120), −4.4 % |
| route yields to route, pipelined | 668 359 (634 507–701 986) → 694 964 (660 932–731 304), +4.0 % | 8036.7 (8036.0–8039.9) → 7697.1 (7696.4–7698.0), **−4.22 %** | 3730 (3660–4042) → 3668 (3497–3817), −1.7 % |
| hello world, not pipelined | 100 051 (84 912–111 804) → 102 743 (85 888–114 042), +2.7 % | 7107.1 (7084.8–7180.1) → 6908.5 (6897.7–6937.6), **−2.79 %** | 7543 (6491–8177) → 6687 (6217–9054), −11.3 % |
| 1 `use()` + route, not pipelined | 94 177 (51 415–111 253) → 97 351 (42 679–107 446), +3.4 % | 8389.3 (8369.8–8621.0) → 8190.8 (8171.0–8418.3), **−2.37 %** | 8077 (6726–9240) → 7712 (6695–9529), −4.5 % |

Read it like this: the **instruction counts are the proof** (the ranges of before and after never
come near each other). The req/s and cycle medians all move the right way, by 3–6 % and 2–11 %, but
**their min–max ranges overlap in every row**, so on this machine the end-to-end time effect is not
separated from the run-to-run spread. The micro-benchmarks below show the time effect of each change
in isolation.

## How it was measured

Machine: Intel Xeon E5-2696 v3 (2.3 GHz nominal, about 2.7 GHz while running), 36 logical CPUs,
Linux 6.12, shared with other jobs (load average between 16 and 67 during the work). g++ 14.2,
`-O3 -flto -march=x86-64-v3` (the release flags). Server and load generator each pinned to one
reserved physical core (`taskset -c`).

Wall-clock numbers were not usable alone: two runs of the *same* binary differed by −5.9 % in req/s
and +4.9 % in user ns/request (5 interleaved rounds). `perf` is not installed, but
`perf_event_open` works, so the harness reads the **user-mode instruction and cycle counters** of the
server process (all threads, opened before `exec`) at the two moments the server reports its request
count. Instructions per request repeat to ±0.03 % between runs of one binary under pipelining
(6147.2–6149.4 over 9 runs), which makes single-digit instruction savings visible; cycles and req/s
are reported next to them with their spread.

Server (`server.js <dist> <port> <mode>`), `n` is consumed by the report:

```js
const uWS = require(require('path').resolve(process.argv[2], 'index.js'));
const port = +process.argv[3], mode = process.argv[4] || 'hello';
let n = 0;
const app = uWS.App();
const nUse = mode.startsWith('use') ? +mode.slice(3) : 0;
for (let i = 0; i < nUse; i++) app.use('/*', (res, req) => { n++; });
if (mode === 'yield') app.get('/*', (res, req) => { n++; req.setYield(true); });
if (mode === 'yield') { app.any('/*', (res, req) => { n++; res.end('Hello World!'); }); } else
app.get('/*', (res, req) => { n++; res.end('Hello World!'); });
app.listen('127.0.0.1', port, (s) => { if (!s) process.exit(1); });
const per = nUse + (mode === 'yield' ? 2 : 1);
setTimeout(() => { console.log('MARK ' + n / per); }, 1000);          // after 1 s of warm-up
process.on('SIGTERM', () => { require('fs').writeSync(1, 'MARK ' + n / per + '\n'); setTimeout(() => process.exit(0), 20); });
```

One run of the A/B driver (Python; A and B alternate, ABAB…, inside one run on reserved cores):

```python
def perf_open(pid, config):          # config 1 = instructions, 0 = cycles; inherit, exclude kernel and hv
    attr = struct.pack('IIQQQQQ', 0, 128, config, 0, 0, 0, (1 << 1) | (1 << 5) | (1 << 6)).ljust(128, b'\0')
    return libc.syscall(298, ctypes.c_char_p(attr), pid, -1, -1, 0)
def run(dist):
    srv = subprocess.Popen(['sh', '-c', 'read x; exec taskset -c %s node server.js %s %d %s' % (scpu, dist, port, mode)],
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    fi, fc = perf_open(srv.pid, 1), perf_open(srv.pid, 0)          # before exec: every thread is counted
    srv.stdin.write(b'x\n'); srv.stdin.close(); time.sleep(0.5)
    cl = subprocess.Popen(['taskset', '-c', ccpu, '../http_load_test', '8', '127.0.0.1', str(port), pipe])
    n0 = float(srv.stdout.readline().split()[1]); i0, c0, t0 = rd(fi), rd(fc), time.time()
    time.sleep(secs); srv.send_signal(signal.SIGTERM)
    n1 = float(srv.stdout.readline().split()[1]); i1, c1, t1 = rd(fi), rd(fc), time.time()
    return (n1 - n0) / (t1 - t0), (i1 - i0) / (n1 - n0), (c1 - c0) / (n1 - n0)   # req/s, ins/req, cycles/req
```

Command: `python3 ab.py <mode> 9 3 <pipeline> <distA> <distB>` (9 rounds of 3 s per side,
`http_load_test 8 127.0.0.1 <port> <pipeline>`). Every pass was measured against the build of the
pass before it; the table above is base against final.

A sampling profiler built on the same syscall (instruction-pointer samples of the main thread,
resolved with `nm` against an unstripped link of the addon) and a build with an environment switch
that repeats one V8 call N extra times gave the price list that the work was steered by, in
user instructions on Node 26:

| Call | instructions |
| --- | --- |
| `node::MakeCallback` over `Function::Call` + `PerformCheckpoint` | 879 |
| `Object::Clone()` | 189 |
| `MicrotasksScope::PerformCheckpoint` on an empty queue | 112 |
| `Object::SetAlignedPointerInInternalField` | 106 |
| `isolate->GetCurrentContext()->Global()` | 38 |
| `Global<T>::Get(isolate)` | 10.5 |
| `HandleScope` | about 1 over its two calls |

A hello-world request costs 6147 user instructions on the base: 3175 in the addon (mostly the
submodule: parser, router, socket write), 2501 in Node/V8, 340 in libc, 98 in the dynamic linker
(thread-local lookups).

Correctness, for all three changes together and after each of them:

- `runtests all` before any edit and after every kept change, identical lines:
  `node: PASS 130 lines last: All ESM tests passed`, `bun: PASS 82 lines last: All engine tests passed`,
  `cpp: FAIL (exit 2) 8495 lines last: make: Leaving directory '…/uWebSockets/tests'` (fails the same
  way on the untouched base).
- Differential test of the base addon against the new one: the same script runs a server with
  handlers of every dispatch kind — `use()` alone and in chains of three, one that responds, an async
  one with and without `onAborted`, one that throws; routes that yield once and twice; routes that
  throw, are async, read a body, keep `req` and touch it from a microtask, from `process.nextTick`,
  from `setImmediate` and from the next request; handlers that log `this`, `executionAsyncId()`,
  `triggerAsyncId()`, `executionAsyncResource()`, the `AsyncLocalStorage` store, and the order of
  microtasks and ticks — and a client that sends seeded random batches of 1–8 pipelined requests
  over 4 connections, some split in two writes. The transcript (every server event in order, every
  uncaught exception, every raw response without its `Date`) must be byte-identical.
  Final build against base: 6 seeds × 700 batches, 12 366–13 116 events each, **all identical**;
  earlier, after each pass: 4 more seeds, 7 616–10 976 events, identical.
- The addon compiles against the Node 22 and Node 24 headers too (`g++ -fsyntax-only`, 0 errors);
  only Node 26 could be run here. (As combined: built and run on Node 22, 24 and 26.)

## 1. The internal pointer comes with the clone

**What.** `getResReqObjects` in `src/AppWrapper.h` (new helper `cloneWithPointer`), two arrays in
`PerContextData` (`src/Utilities.h`).

**How it works.** Every request gets a `res` and a `req` object: a `Clone()` of a template object,
then `SetAlignedPointerInInternalField` to point it at the native response or request.
`Object::Clone` copies the internal fields of its original. So the pointer is now set on the
*template*, and only when it differs from the one the template already has; the clone starts out
with it. `PerContextData` remembers the pointer each template holds (compared, never dereferenced).

- `req` is a local of the parser (`HttpParser::consumePostPadded`), so its address is the same for
  every request parsed at the same stack depth: after the first request the pointer is never set again.
- `res` is the socket: it is set again when a request comes from another socket than the one before,
  which costs what it did; requests that follow each other on one socket (pipelining, a burst on a
  keep-alive connection) skip it.

The other places that clone a template (`filter`, the cache handler) set their own pointer after
cloning, as before. `req` is still invalidated on the clone when its handler returns; the template is
never visible to JS.

**Why it is faster.** `SetAlignedPointerInInternalField` is not inlined by the V8 headers (the getter
is): it is a call through the PLT into V8 that checks the object type and the field count before it
stores, 106 instructions, more than half of what `Clone` itself costs (189). One or two of them per
request are replaced by a compare of two pointers.

**Benchmark.** Micro, in a small addon compiled with the same flags (`micro.cc`), per iteration a
`HandleScope`, both objects, a read of both pointers (consumed in a checksum) and the `req`
invalidation:

```cpp
static inline Local<Object> cloneWithPointer(Isolate *isolate, Global<Object> &t, void *&held, void *p) {
    Local<Object> original = t.Get(isolate);
    if (held != p) { setP(original, p); held = p; }
    return original->Clone();
}
// old: resObject = resT.Get(isolate)->Clone(); setP(resObject, res); reqObject = reqT.Get(isolate)->Clone(); setP(reqObject, req);
// new: resObject = cloneWithPointer(isolate, resT, resHeld, res); reqObject = cloneWithPointer(isolate, reqT, reqHeld, req);
```

300 000 iterations per round, 3 warm-up rounds, 15 interleaved rounds, ns per `res`+`req` pair:

| Requests come from | before, median (min–max) | after, median (min–max) | delta |
| --- | --- | --- | --- |
| 1 socket | 83.9 (83.4–89.8) | 66.4 (65.7–76.3) | **−20.8 %** |
| 8 sockets in turn | 83.5 (83.0–84.5) | 77.3 (76.8–101.9) | −7.4 % |
| 64 sockets in turn | 83.9 (83.2–143.7) | 77.2 (76.7–137.8) | −8.0 % |
| 1024 sockets in turn | 84.0 (83.2–93.0) | 77.8 (76.9–84.1) | −7.4 % |

(Four more runs on the loaded machine gave −19 … −27 % for one socket and −8 … −12 % for eight.)

End to end, base against this change, 9 rounds:

| hello world | req/s | instructions/request | cycles/request |
| --- | --- | --- | --- |
| pipelined 128 | 377 005 (347 012–389 042) → 380 083 (340 253–400 840), +0.8 % | 6147.5 (6147.2–6149.4) → 5950.0 (5949.0–5951.8), **−3.21 %** | 2867 (2824–3230) → 2819 (2718–3274), −1.7 % |
| not pipelined | 23 342 (22 255–25 779) → 25 035 (22 945–26 053), +7.3 % | 7147.4 (7123.5–7163.2) → 7041.6 (7027.8–7054.5), **−1.48 %** | 8430 (7455–9402) → 7783 (7357–8279), −7.7 % |

req/s and cycles are inside the spread of this (then heavily loaded) machine; the instruction ranges
are disjoint.

**Correctness.** Besides the tests and the differential test above: 2 000 000 random 2-byte-aligned
pointers (every fourth repeating the one before, some null) through the old and the new sequence in
the micro addon — the clone holds the pointer, a second clone too, nulling one clone changes neither
the template nor the other clone, field counts and the second field of `res` are as before:
**0 mismatches**. This rests on `Clone` copying embedder fields, which it does in the V8 of Node 22,
24 and 26 as built by Node (no V8 sandbox); it was run on Node 26. (As combined: run on Node 22 and 24 as well, see "As combined".)

## 2. Receiver and cork counter are looked up once

**What.** `callRouteHandler` and the `use()` lambda in `src/AppWrapper.h`; two members of
`PerContextData` (`src/Utilities.h`) filled in `Main` (`src/addon.cpp`).

**How it works.** Every handler is called on the global object and inside a
`insideCorkCallback++ / --` pair. Both were looked up per call:
`isolate->GetCurrentContext()->Global()` and a `thread_local`. `Main` now keeps a persistent handle
to the global object and the address of the thread's counter in `PerContextData`, which the handler
lambdas have in hand anyway. `CallJS` is unchanged for its other callers; the route path does the
same three steps itself (`++`, `node::MakeCallback(isolate, global, f, argc, argv, {0, 0})`, `--`).

**Why it is faster.** `GetCurrentContext()` and `Global()` are two calls into V8, 38 instructions
together; turning the persistent into a local is 10.5. A `thread_local` in a shared object is
reached through `__tls_get_addr`, a call into the dynamic linker (the profile shows 98 instructions
per request in `ld-linux`, 53 after the change); a member of a structure already in a register is one
load.

**Benchmark.** Micro (same addon; each variant is a `noinline` function called once per iteration, so
the thread-local address is looked up per call as in the handler; the receiver is consumed by an API
call), 3 000 000 iterations per round, 15 interleaved rounds, ns per call:

| | median (min–max) |
| --- | --- |
| before: `GetCurrentContext()->Global()`, `thread_local` | 39.1 (34.0–61.7) |
| after: kept handle, kept address | 28.4 (26.7–33.1) |
| delta | **−27.5 %** (second run: 37.4 → 27.2, −27.2 %) |

End to end, change 1 against changes 1+2, pipelined 128, 9 rounds:

| | req/s | instructions/request | cycles/request |
| --- | --- | --- | --- |
| hello world | 732 599 (383 918–845 367) → 824 417 (377 142–890 403), +12.5 % | 5949.9 (5949.5–5951.8) → 5870.8 (5870.3–5872.1), **−1.33 %** | 2935 (2793–5493) → 2875 (2722–5435), −2.1 % |
| 1 `use()` + route | 382 856 (272 840–779 283) → 393 368 (244 212–721 729), +2.8 % | 7003.4 (7001.3–7005.0) → 6934.2 (6932.5–6935.9), **−0.99 %** | 3296 (3121–6295) → 3368 (3242–6326), +2.2 % |

Instruction ranges disjoint; req/s and cycles inside the spread (3 `use()`: −0.91 %, yield: −1.41 %
instructions in a 2-round run).

**Correctness.** The differential test logs `this === globalThis` and
`executionAsyncResource() === globalThis` inside handlers called both ways (through `MakeCallback`
and directly after a handover): identical. The kept global is the one of the context the addon was
loaded in, which is the context the event loop runs handlers in; a worker thread loads its own
instance with its own `PerContextData`.

## 3. The `use()` outcome check without calls into V8

**What.** `useHandlerOutcome`, `uWS_useHandlerOutcome`, `createUseRunner` in `src/AppWrapper.h`;
`getInternalPointer` / `setInternalPointer` in `src/Utilities.h`.

**How it works.** After every `use()` handler the addon decides whether the request goes on
(responded? yielded? abort handler attached? promise returned?). For a chain of several handlers the
JS runner calls the native `outcome` function after each of them. Three things changed:

- The function's `data` is now the holder object it needs, not the `External` of `PerContextData`
  from which it fetched the holder: `args.Data()` is read inline, while `External::Value()` and
  `Global::Get()` are calls into V8.
- `returned->IsUndefined()` (inline in the V8 headers) is tested before `returned->IsPromise()` (a
  call into V8): a handler that returns nothing is settled without the call. The result is the same
  for every value, `undefined` not being a promise.
- `getInternalPointer` and `setInternalPointer` are `static inline`. They were plain functions with
  external linkage in a header, and the release build kept them out of line (49 instructions per
  request in `getInternalPointer` in the profile); inlined, the getter is the V8 header fast path, a
  type check and a load.

**Why it is faster.** Per handler of a chain, three to four calls through the PLT into V8 are gone;
what is left is inline loads and compares.

**Benchmark.** Micro: the runner's loop in JS over three handlers that return nothing, calling the
old or the new outcome function (both API callbacks in the micro addon, the old one with the
`External`, the `Global`, the out-of-line pointer getter and the unconditional `IsPromise`),
1 000 000 chains per round, 15 interleaved rounds, ns per handler:

| | median (min–max) |
| --- | --- |
| before | 51.8 (47.7–71.4) |
| after | 44.6 (41.6–74.7) |
| delta | **−13.8 %** (second run: 100.8 → 87.9, −12.8 %); the maxima overlap |

End to end, changes 1+2 against 1+2+3, pipelined 128, 9 rounds:

| | req/s | instructions/request | cycles/request |
| --- | --- | --- | --- |
| hello world | 341 690 (314 624–437 093) → 367 992 (313 523–454 404), +7.7 % | 5871.2 (5870.5–5872.5) → 5859.9 (5858.8–5860.4), −0.19 % | 3487 (2727–3681) → 3095 (2691–3572), −11.3 % |
| 1 `use()` + route | 362 353 (285 319–400 126) → 381 291 (316 738–407 050), +5.2 % | 6935.2 (6932.7–6938.0) → 6900.1 (6898.3–6902.5), **−0.51 %** | 3341 (3084–4057) → 3172 (3064–3802), −5.1 % |
| 3 `use()` + route | 334 414 (280 710–365 972) → 357 983 (292 283–380 932), +7.1 % | 7769.4 (7767.2–7772.6) → 7616.4 (7615.1–7621.2), **−1.97 %** | 3469 (3327–4081) → 3354 (3256–3898), −3.3 % |

This is the smallest of the three: it matters for chains of `use()` handlers (−2 % instructions with
three), hardly for hello world. req/s and cycles are inside the spread. By step, in 2-round runs:
inlining alone −0.18 % (hello) and −0.90 % (3 `use()`); with the `IsUndefined` test −1.11 %; with the
holder as data −1.96 %.

**Correctness.** 300 000 random states in the micro addon — responded or not, yielded or not, abort
handler attached or not, times 19 kinds of returned value (`undefined`, `null`, numbers, strings,
booleans, objects, arrays, promises, async results, thenables, a `Promise` subclass, a `Proxy`, a
symbol, a bigint, a function) — old against new outcome: **0 mismatches** (148 867 go on, 136 183
keep, 14 950 fail). The real function is covered by the differential test (chains that respond, go
async with and without `onAborted`, throw).

## Tried and rejected

**Pass 1 — dropped (no code change measured in time).** It went into finding out that the stock
measurement cannot see this area (same binary twice: req/s −5.9 %, user ns/request +4.9 %, load
average 64 on 36 CPUs) and building the counter-based harness, the sampler and the price list above.

**Replacing `node::MakeCallback`** (879 instructions over a plain call, the largest item of the
area). Not replaceable without changing what users see: a direct `Call` + `PerformCheckpoint` (what
the handed-over path does) defers `process.nextTick` callbacks to the end of the loop iteration;
whether a tick is scheduled is only known inside Node. `node::CallbackScope` + direct `Call` instead
of `MakeCallback` was measured: hello world **6045.0 / 6036.9 against 5887.5 / 5887.2
instructions (+2.6 %, worse)** — the scope heap-allocates its internal scope and adds a `TryCatch`.

**V8 fast API call (`CFunction`) for the outcome function** (pass 4). V8 took the fast path
(5 572 716 fast calls against 16 788 slow ones in a run), but it saved only about 21 instructions per
handler: 3 `use()` −0.82 … −0.86 %, 2 `use()` −0.56 %, 1 `use()` −0.01 %. It needs
`ConstructorBehavior::kThrow`, a version switch (the options struct differs in Node 22) and could not
be run on Node 24 here. Rejected; change 3 gets more (−1.97 %) with plain code.

**`Clone(isolate)` instead of `Clone()`**: 116.4 (108.8–135.0) against 117.2 (113.0–135.3) ns for
two clones, 15 rounds, +0.7 %: nothing.

**Reinterpreting the persistent handles as locals** (no `Global::Get`): 10.5 instructions per handle,
about 42 per hello-world request (0.7 %). Not done: it depends on the layout of V8 handles.

**Not invalidating `req` between a handler that yields and the next one** (two pointer stores, 212
instructions per hop). Not done: when the request does not reach another JS handler, any JS that
runs before the loop post handler (a WebSocket message, a callback of another library, a microtask
the handler queued) would see a valid `req` that points into a stack frame that is gone.

**Pass 5 — dropped**, three candidates:

- *Loop post handler*: skip clearing the third holder field when it is already undefined, kept
  global for `RunPendingTicks`. Not pipelined, 3 rounds: 1 `use()` 8170.4 (8169.1–8207.3) → 8160.8
  (8157.2–8177.7) instructions, −0.12 %; yield 8968.6 (8966.8–8979.2) → 8960.8 (8957.1–8963.4),
  −0.09 %. Inside the spread.
- *An original per socket for `res`* (256 slots, the socket pointer hashed into them), so that `res`
  also skips its pointer store when sockets alternate. End to end it looked like a win in
  instructions: not pipelined hello world 6899.8 (6899.0–6910.0) → 6802.8 (6802.6–6830.2), −1.41 %;
  1 `use()` −1.05 %; pipelined +0.03 %. The micro-benchmark in time said otherwise (ns per pair,
  15 rounds, change 1 → table): 1 socket 66.4 → 70.8 (**+6.7 %**, hash and extra loads in front of the
  clone), 8 sockets 77.3 → 72.0 (−6.9 %), 64 sockets 77.2 → 75.8 (−1.8 %), 1024 sockets 77.8 → 87.5
  (**+12.5 %**, and +4.2 % over the base: every request misses and the originals are spread over
  memory). Fewer instructions, more time at both ends: rejected.
- *One-time costs*: `App()` takes 68–78 µs (it builds its template with all methods on every call),
  `get()` 11–13 µs with 2000 routes, `use()` 3 µs. The `App()` template cannot be shared without a
  visible change: every app has its own prototype and method functions
  (`Object.getPrototypeOf(app1) !== Object.getPrototypeOf(app2)`). Left alone.

## As combined

All three changes are in the combined code (`combined-addon.md`), unchanged, on Node 22, 24 and 26.

- **Pass 2 settled: `Object::Clone` copies the internal fields on all three versions.** The check of
  change 1 (2 000 000 random 2-byte-aligned pointers, every fourth repeating the one before, through the
  old and the new sequence; the clone holds the pointer, a second clone too, nulling one clone changes
  neither the template nor the other) was built as an addon for each version and run on V8 12.4.254.21
  (Node 22.23.5), 13.6.233.17 (Node 24.23.0) and 14.6.202.34 (Node 26.15.0): **0 mismatches** on each.
  `cloneWithPointer` therefore needs no version guard. The randomized wire-level differential check of
  `combined-addon.md` (with `use()` chains of 1 and 3 handlers, a handler that returns a value, one that
  yields with `onAborted`, one that keeps the request, an async one, and async routes) is identical to the
  base on all three versions and both compilers.

Base against the combined code, end to end: server CPU time and user-space instructions per request, median
"base → combined (Δ)" of 7 interleaved rounds (min–max of every cell in `combined-addon.md`). `hello`: 32
connections without pipelining; the `-pipelined` rows: 16 connections × 16 requests. Node 26.15 / 24.23 /
22.23; gcc 14.2 and clang 18.1, `-O3 -flto -march=x86-64-v3`.

| | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
|---|---|---|---|---|
| hello, req/s | 117.5k → 116.8k (−0.6 %) | 125.6k → 125.5k (+0.0 %) | 109.8k → 113.1k (+3.0 %) | 111.2k → 114.0k (+2.5 %) |
| hello, server CPU ns/req | 8512 → 8621 (+1.3 %) | 7962 → 7949 (−0.2 %) | 9066 → 8842 (−2.5 %) | 8990 → 8774 (−2.4 %) |
| hello, instructions/req | 6961 → 6622 (−4.9 %) | 6120 → 5836 (−4.6 %) | 7492 → 7207 (−3.8 %) | 7529 → 7232 (−3.9 %) |
| hello-pipelined, req/s | 649.6k → 692.1k (+6.6 %) | 721.8k → 764.1k (+5.9 %) | 526.3k → 611.7k (+16 %) | 571.5k → 613.8k (+7.4 %) |
| hello-pipelined, server CPU ns/req | 1540 → 1435 (−6.8 %) | 1377 → 1317 (−4.4 %) | 1840 → 1635 (−11 %) | 1745 → 1629 (−6.6 %) |
| hello-pipelined, instructions/req | 6172 → 5737 (−7.0 %) | 5549 → 5172 (−6.8 %) | 6658 → 6275 (−5.8 %) | 6704 → 6287 (−6.2 %) |
| use1-pipelined, req/s | 559.5k → 576.1k (+3.0 %) | 623.6k → 648.8k (+4.0 %) | 519.0k → 543.0k (+4.6 %) | 513.8k → 546.3k (+6.3 %) |
| use1-pipelined, server CPU ns/req | 1790 → 1718 (−4.0 %) | 1593 → 1538 (−3.5 %) | 1927 → 1842 (−4.4 %) | 1945 → 1831 (−5.9 %) |
| use1-pipelined, instructions/req | 7556 → 7198 (−4.7 %) | 6947 → 6661 (−4.1 %) | 7792 → 7325 (−6.0 %) | 7876 → 7406 (−6.0 %) |
| use3-pipelined, req/s | 436.8k → 455.9k (+4.4 %) | 479.0k → 494.3k (+3.2 %) | 397.8k → 421.8k (+6.0 %) | 400.2k → 429.0k (+7.2 %) |
| use3-pipelined, server CPU ns/req | 2305 → 2194 (−4.8 %) | 2074 → 2023 (−2.5 %) | 2514 → 2355 (−6.3 %) | 2482 → 2331 (−6.1 %) |
| use3-pipelined, instructions/req | 10599 → 10123 (−4.5 %) | 10005 → 9665 (−3.4 %) | 11038 → 10393 (−5.8 %) | 11223 → 10559 (−5.9 %) |

`hello` without pipelining is dominated by the kernel (one read and one write per request): its CPU time is
inside the spread, the instruction counts are not. The pipelined rows show the gain on every version and
compiler:
- 3.4–7 % fewer instructions per request, with ranges that never overlap;
- 2.5–11 % less CPU in the medians, with min–max ranges that overlap in most columns.

