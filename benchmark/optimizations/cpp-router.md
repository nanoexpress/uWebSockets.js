# HTTP router (`uWebSockets/src/HttpRouter.h`)

Machine: Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz nominal, 18 cores / 36 threads, 32K L1d / 256K L2 per core),
Linux 6.12, g++ 14.2 `-O3 -march=x86-64-v3 -std=c++20`, Node 26.15. The machine is shared and was loaded
(load average 40–50) during the work, so every comparison is interleaved (ABAB…) on one reserved core and
reported as median (min–max) over the rounds.

## How it was measured

**Micro-benchmark** (`bench.cpp`, essential part below): the base router (pristine copy of the header, namespace
renamed to `uWSBase`) and the new one are compiled into two binaries from the same file and run alternately,
pinned to the same core. Every scenario replays a shuffled list of 1024–4096 `(method, url)` pairs; handlers
read the parameters into a global sink (so nothing is dead code) and return `true`. A process reports the best
of 24 timed repetitions; the tables give the median (min–max) of those over the rounds.

```cpp
typedef SIDE::HttpRouter<int> R;                  // -DSIDE=uWSBase or -DSIDE=uWS
static void add(R &r, const char *method, std::string pattern, bool yield = false) {
    uint32_t prio = !strcmp(method, " early") ? R::EARLY_PRIORITY : !strcmp(method, "*") ? R::LOW_PRIORITY : R::MEDIUM_PRIORITY;
    r.add({method}, pattern, [yield](R *rr) {
        auto [top, params] = rr->getParameters();
        sink += top + 2;
        for (int i = 0; i <= top; i++) sink += params[i].length() + (unsigned char) params[i][0];
        return !yield;
    }, prio);
}
// timed loop: for (auto &[m, u] : reqs) sink += r->route(m, u);
```

Scenarios:
- `small5-*`: `GET /`, `GET /user/:id`, `GET /api/health`, `POST /user` and `ANY /*` (`-hit`: the four routes,
  `-any`: URLs that fall through to `/*`), or `GET /static/*` instead of the catch-all (`-404`: nothing matches,
  `-use`: plus an early `use('/*')` handler that yields, then a hit).
- `large500-*`: 40 resources × 10 patterns (`/api/v1/resourceN`, `…/:id`, `…/:id/items`, `…/:id/items/:item`,
  `…/stats/daily`, `…/:id/owner/profile/avatar`, over GET/POST/PUT/DELETE) + 100 flat `GET /page-N.html` = 500
  routes. `-hit`: all of them, `-static`: the flat pages only, `-404`: near misses.
- `sibsK`: K static siblings `GET /itemN-name`, hit uniformly.

**End to end**: a Node server (`uWS.App()` with the same route sets, handlers `res.end('ok')` or
`res.end(req.getParameter(0))`) pinned to one core, and a pipelining epoll client on another (4 connections,
16 requests per batch, the same shuffled request mix). Base addon and new addon,
both built by the same script with the release flags, are started alternately inside one run on two reserved cores:
1 s warm-up, 3 s measured; requests/s, and the server's user+system CPU time per request from
`/proc/<pid>/stat`.

**Differential fuzz** (`fuzz.cpp`): both routers get the same randomly generated route set (methods `GET POST * " early" PUT get DELETE`,
all priorities, 0–5 segments from an alphabet with empty segments, `*`, `*x`, `:`, `:a`, long and
near-equal names, random garbage; one set in eight has up to 200 routes with up to 120 static siblings), with adds, re-adds
and removals between routing phases; handlers yield depending on a hash of (handler, URL). For every routed URL
(random, or derived from a pattern; empty, without leading slash, trailing slash, double slashes, up to 106
segments; exact-size heap copies so ASan sees over-reads) the trace (handler ids in call order, with the
parameters and user data each one saw), the return value and the parameters left behind must be equal.

## Kept

### 1. Hash index for long runs of static siblings (algorithmic)

**What**: `Node` gets `staticRuns`; new `indexStaticRuns()`, `hashSegment()`, `executeIndexedHandlers()`;
`getNode()` and `cullNode()` re-index the parent whose children changed; `executeHandlers()` branches to the
indexed walk when the node has an index.

**How**: the children of a node are kept in matching order, and a segment is matched by scanning them all. A
*run* is a maximal stretch of consecutive static children of the same priority. `getNode()` never creates two
children with the same name and priority, so at most one child of a run can equal the segment — scanning the
run and looking its one candidate up give the same result, in the same order relative to the parameter and wildcard children
around it. For every run of 6 or more children the node keeps an open-addressing table
(power of two, load ≤ 0.5) of `{hash of the name, child index + 1}`. The walk iterates the children as before,
but on reaching the first child of an indexed run it hashes the segment once, probes the table, compares the
name of the candidate, descends into it if equal, and jumps to the end of the run. Runs are found from the
actual order of the children, no assumption on how they were sorted. Nodes without such a run (all nodes of a small app) take the old loop, untouched.

**Why it is faster**: the scan costs, per sibling, a pointer load (`unique_ptr` → `Node`, a likely cache miss
with hundreds of nodes), a length compare and, on equal length, a `memcmp` call — and its exit iteration is
data dependent, so the loop branch mispredicts. The lookup is one multiply-mix hash over the segment (8 bytes
per step), one table probe (8-byte slots, usually the first) and a single node dereference with one `memcmp`.
Cost no longer grows with the number of siblings. Break-even measured at 4–5 siblings; the threshold is 6.

**Micro** (ns per `route()`, 9 interleaved rounds):

| scenario | base median (min–max) | new median (min–max) | delta |
| --- | --- | --- | --- |
| small5-hit | 43.23 (43.10–87.37) | 43.70 (43.29–45.00) | +1.1% (noise) |
| small5-any | 36.57 (36.32–70.65) | 37.49 (37.28–40.06) | +2.5% |
| small5-404 | 38.06 (37.80–50.46) | 39.94 (38.80–40.94) | +4.9% |
| small5-use | 57.99 (57.65–61.91) | 59.79 (59.07–60.62) | +3.1% |
| large500-hit | 237.63 (233.99–258.21) | 149.17 (147.35–153.20) | **−37.2%** |
| large500-404 | 257.87 (254.71–268.82) | 83.04 (82.44–84.60) | **−67.8%** |
| large500-static | 213.20 (211.82–231.61) | 49.17 (49.03–51.79) | **−76.9%** |
| sibs4 | 42.76 (42.16–43.29) | 38.94 (38.82–39.63) | (not indexed) |
| sibs8 | 54.28 (53.95–55.34) | 44.79 (44.52–46.22) | −17.5% |
| sibs16 | 72.60 (72.18–76.16) | 47.13 (46.99–47.76) | −35.1% |
| sibs32 | 114.32 (113.05–120.77) | 48.75 (48.55–49.47) | −57.4% |

The small app pays 1–2 ns for the extra "has an index?" test per level at this stage (the later passes more than take it back, see
the final table).

**End to end** (Node, 500-route app):

| mix | metric | base median (min–max) | new median (min–max) | delta | rounds |
| --- | --- | --- | --- | --- | --- |
| large hit | req/s | 347376 (284421–406570) | 374784 (313178–437540) | +7.9%, inside the spread | 11 |
| large hit | CPU ns/req | 2718.9 (2459.6–3216.5) | 2503.6 (2177.9–3076.0) | −7.9%, inside the spread | 11 |
| large 404 | req/s | 665635 (598363–734900) | 787288 (743673–887751) | **+18.3%** | 7 |
| large 404 | CPU ns/req | 1488.9 (1356.2–1571.3) | 1257.5 (1126.4–1340.2) | **−15.5%** | 7 |
| small hit | req/s | 152866 (89381–163410) | 149164 (96545–156421) | −2.4%, noise | 7 |

**Correctness**: fuzz with the real threshold and with the threshold lowered to 2 (so nearly every node is
indexed): 6 runs × 20000 route sets = 14.8 M routed URLs, no difference; under ASan+UBSan 2 × 4000 route sets =
0.99 M URLs, no difference, no report. `runtests all` equals the baseline.

### 2. Child keys in one array, hot fields first (data layout)

**What**: `Node` gets `keys` (a `ChildKey {Node *node; uint32_t length; uint8_t kind;}` per child, in matching
order) and `isIndexed`, and its fields are reordered (`keys`, `handlers`, flags first; `name`, `children`,
`staticRuns` after). `indexStaticRuns()` became `indexChildren()` and also rebuilds `keys`.
`executeHandlers()` / `executeIndexedHandlers()` iterate `keys` instead of `children`.

**How**: `children` (the owning `vector<unique_ptr<Node>>`) stays the source of truth for everything that
mutates the tree; `keys` is a mirror rebuilt whenever the children of a node change (same two places as the
index). The kind (static / parameter / wildcard) is decided once at registration rather than from `name[0]` on every
request, and a static child is compared length first from the key; only a child whose kind and length
match is dereferenced (`memcmp` of the name, then the descent).

**Why it is faster**: before, every sibling cost a dependent load chain `children[i]` → `Node` → `name`
(pointer, length, first byte) just to be rejected, i.e. one cache line per sibling, scattered on the heap. Now rejected siblings are
decided from a contiguous 16-byte-per-child array (4 children per cache line, prefetch friendly) with no load
from the child. The "is it indexed" test of pass 1 reads a byte on the node's first line instead of two vector
pointers on its second. Fewer loads and fewer instructions per level; on large trees fewer cache misses.

**Micro** (hardware counters of the benchmark thread via `perf_event_open`, user space; cycles = best of 24
repetitions per process, then median (min–max) over 9 interleaved rounds; instruction counts are exact and
identical in every round). "pass 1" is the state after optimization 1.

| scenario | metric | base | pass 1 | pass 2 | pass 2 vs pass 1 | vs base |
| --- | --- | --- | --- | --- | --- | --- |
| small5-hit | cycles | 120.9 (120.0–122.0) | 126.4 (126.0–127.0) | 116.8 (116.2–205.4) | −7.6% | −3.4% |
| small5-hit | instructions | 324.8 | 342.7 | 315.1 | −8.1% | −3.0% |
| small5-any | cycles | 101.7 (101.0–102.4) | 105.8 (105.4–106.5) | 96.9 (96.5–168.6) | −8.4% | −4.7% |
| small5-404 | cycles | 105.4 (104.7–107.2) | 111.5 (110.6–112.6) | 98.9 (98.0–100.9) | −11.3% | −6.2% |
| small5-use | cycles | 159.9 (158.5–163.0) | 167.5 (167.1–170.8) | 145.3 (144.5–147.3) | −13.3% | −9.1% |
| large500-hit | cycles | 663.2 (657.0–670.1) | 417.0 (411.9–419.6) | 357.0 (352.8–359.2) | −14.4% | −46.2% |
| large500-hit | instructions | 1484.3 | 928.3 | 801.8 | −13.6% | −46.0% |
| large500-404 | cycles | 713.3 (707.5–717.8) | 233.1 (232.7–234.1) | 194.3 (193.0–195.1) | −16.6% | −72.8% |
| large500-static | cycles | 590.8 (588.9–592.9) | 134.5 (134.0–135.0) | 128.8 (128.5–129.4) | −4.2% | −78.2% |
| sibs4 | cycles | 119.1 (117.6–120.6) | 116.7 (116.3–117.0) | 118.4 (117.1–120.5) | +1.5% (spread) | −0.6% (spread) |
| sibs16 | cycles | 203.1 (201.3–205.0) | 129.0 (128.4–260.6) | 123.8 (121.5–124.2) | −4.0% | −39.0% |

Wall-clock ns of the same runs were bimodal (machine load: a round is either "quiet" or about 2× slower for all
variants), e.g. small5-hit 85.82 (51.40–86.45) / 88.03 (61.63–88.58) / 72.20 (58.30–137.95) ns: not usable to
resolve a few percent, which is why this pass is judged on cycles and instructions.

**End to end** (pass 1 addon vs pass 2 addon, 7 rounds, counters of the server's main thread, user space):

| app / mix | metric | pass 1 median (min–max) | pass 2 median (min–max) | delta |
| --- | --- | --- | --- | --- |
| large hit | req/s | 171920 (164501–182933) | 169600 (162192–176773) | −1.3%, noise |
| large hit | user cycles/req | 4103.3 (3894.4–4337.9) | 4084.2 (3940.4–4228.6) | −0.5%, noise |
| large hit | user instructions/req | 6496.6 (6495.8–6501.6) | 6469.8 (6467.8–6472.0) | −0.4% |
| small hit | req/s | 203797 (176831–214149) | 209163 (173930–214629) | +2.6%, noise |
| small hit | user cycles/req | 3427.6 (3266.0–3670.6) | 3319.0 (3242.6–3979.8) | −3.2%, noise |
| small hit | user instructions/req | 5959.3 (5958.2–5962.9) | 5970.4 (5970.0–5971.9) | +0.2% |

Plainly: end to end this pass is within noise. In the LTO build of the addon the small app even executes 11
instructions more per request than after pass 1 (the micro-benchmark build executes 28 fewer: different inlining),
which is 0.2% of a request. The measured gain is the micro one, and it grows with the size of the tree.

**Correctness**: fuzz 6 runs × 20000 route sets (real threshold and threshold 2) = 14.8 M routed URLs, no
difference; ASan+UBSan 2 × 4000 route sets = 1.0 M URLs, clean. `runtests all` equals the baseline.

### 3. Inline SWAR slash search and inline short compares instead of libc calls (SWAR / call avoidance)

**What**: new `findSlash()` used by `getUrlSegment()` (whose two identical branches were merged); new
`equalBytes()` used for the static-name compare in `executeHandlers()` / `executeIndexedHandlers()` and for
the method compare in `route()`.

**How**: `findSlash` reads 8 bytes at a time while at least 8 remain, XORs with `0x2f…2f` and applies the
zero-byte test `(v - 0x01…01) & ~v & 0x80…80`; the lowest set bit is in the first slash byte, so
`ctz >> 3` is its offset (little-endian GCC/Clang only; otherwise, and for the last < 8 bytes, a byte loop —
it never reads past the URL). `equalBytes` compares 8-byte words, the last one overlapping; 4–7 bytes as two
overlapping 4-byte words; 1–3 bytes as first/middle/last byte; lengths are compared before it is called.
Both use `memcpy` loads only (no alignment or aliasing assumption) and compile under C++17 (the test suite's standard).

**Why it is faster**: `string_view::find` and `std::string == string_view` become calls to `memchr` /
`memcmp` through the PLT into the IFUNC-selected AVX2 routines. Those are built for long inputs: call +
indirect jump, page-cross checks, vector setup, length dispatch — 25–40 instructions for a 4–10 byte segment,
4–6 times per request, which was 26% of the samples of the small scenario after pass 2 (own SIGPROF sampling
profiler: `memcmp` alone 26.5%, after this pass 0%). Inline, a typical segment is one or two word operations with no
call, and the compiler keeps the router's registers live across them.

**Micro** (as in 2: cycles = median (min–max) over 9 interleaved rounds, instructions exact; "pass 2" is the
state before this pass). Quiet machine in this run, so wall-clock ns is given too:

| scenario | metric | base | pass 2 | pass 3 | pass 3 vs pass 2 | vs base |
| --- | --- | --- | --- | --- | --- | --- |
| small5-hit | ns | 43.10 (42.88–43.30) | 41.61 (41.41–42.32) | 37.69 (37.50–38.42) | −9.4% | −12.6% |
| small5-hit | cycles | 120.3 (119.9–120.9) | 116.3 (115.7–118.2) | 105.3 (104.8–107.3) | −9.5% | −12.5% |
| small5-hit | instructions | 324.8 | 315.1 | 287.4 | −8.8% | −11.5% |
| small5-any | cycles | 101.5 (101.1–102.1) | 96.7 (96.1–103.8) | 87.8 (87.2–89.0) | −9.2% | −13.5% |
| small5-404 | cycles | 105.3 (104.7–112.0) | 98.1 (97.4–102.4) | 82.0 (81.1–82.6) | −16.4% | −22.1% |
| small5-use | cycles | 158.9 (158.5–162.1) | 144.3 (143.9–145.5) | 129.9 (129.5–131.1) | −10.0% | −18.3% |
| large500-hit | ns | 234.22 (232.61–235.88) | 125.48 (124.58–127.15) | 108.65 (106.46–110.26) | −13.4% | −53.6% |
| large500-hit | cycles | 654.7 (650.1–658.9) | 350.5 (348.3–355.2) | 303.6 (297.3–307.9) | −13.4% | −53.6% |
| large500-hit | instructions | 1484.3 | 801.8 | 710.0 | −11.4% | −52.2% |
| large500-404 | cycles | 704.8 (703.0–1285.4) | 192.8 (192.2–193.5) | 162.7 (161.9–163.3) | −15.6% | −76.9% |
| large500-static | cycles | 587.8 (587.3–588.8) | 128.3 (127.5–128.8) | 114.1 (113.5–114.7) | −11.1% | −80.6% |
| sibs4 | cycles | 118.2 (117.7–118.5) | 117.6 (117.1–122.0) | 89.3 (88.8–95.9) | −24.1% | −24.5% |
| sibs16 | cycles | 201.1 (200.8–206.0) | 121.9 (120.7–123.4) | 107.1 (107.0–107.9) | −12.1% | −46.7% |

Split of the two parts (3 rounds, cycles, vs pass 2): `findSlash` alone small5-hit −3.9%, large500-hit −2.6%;
with `equalBytes` −9.5% and −14.7%.

**End to end** (pass 2 addon vs pass 3 addon, 7 rounds):

| app / mix | metric | pass 2 median (min–max) | pass 3 median (min–max) | delta |
| --- | --- | --- | --- | --- |
| large hit | req/s | 522538 (496112–546208) | 532736 (409466–540987) | +2.0%, inside the spread |
| large hit | user cycles/req | 3829.9 (3743.6–4075.0) | 3818.6 (3724.3–4736.3) | −0.3%, inside the spread |
| large hit | user instructions/req | 6468.0 (6467.7–6468.2) | 6274.0 (6273.8–6274.6) | **−3.0%** |
| small hit | req/s | 604393 (580746–617786) | 608394 (554239–626003) | +0.7%, inside the spread |
| small hit | user cycles/req | 3325.2 (3212.4–3460.4) | 3229.1 (3161.8–3369.4) | −2.9%, inside the spread |
| small hit | user instructions/req | 5970.7 (5970.3–5970.8) | 5869.0 (5868.9–5869.1) | **−1.7%** |

Plainly: requests/s and cycles per request move in the right direction but stay inside the run-to-run spread;
the instruction count per request, which is reproducible to ±0.01%, drops by 194 (large) and 102 (small).

**Correctness**: `findSlash` vs `memchr` and `equalBytes` vs `memcmp` on 3 M random inputs each (lengths 0–40,
bytes biased to `/`, `0xaf`, `0x2e`, `0x30`, `0x00`, `0x80`, `0xff`; exact-size heap buffers, ASan+UBSan and
`-O3`): equal. Router fuzz 6 × 20000 route sets = 14.9 M URLs and ASan+UBSan 2 × 4000 = 0.98 M URLs: no
difference, no report. `runtests all` equals the baseline. (A first version used `<bit>`; the C++ test suite
compiles with `-std=c++17`, so it was rewritten with `__builtin_ctzll` behind `__GNUC__` — identical code.)

### 4. Index built by the first request, not on every `add()` (lazy evaluation)

**What**: new `staleNodes`, `markStale()`, `indexStaleNodes()`, `Node::isStale`; `getNode()` and `cullNode()`
call `markStale(parent)` instead of `indexChildren(parent)`; `route()` starts with
`if (!staleNodes.empty()) [[unlikely]] indexStaleNodes();`. A local macro `UWS_ROUTER_NOINLINE`
(`__attribute__((noinline))` on GCC/Clang, empty elsewhere, undefined at the end of the header) keeps
`indexStaleNodes()` out of `route()`.

**How**: optimizations 1 and 2 rebuilt the keys and the hash tables of a node every time a child was added
or removed, which made registering n siblings cost n rebuilds of up to n entries. Now a node whose children changed is only
flagged and appended to a list; the next `route()` rebuilds each listed node once. A node that is culled
while listed is taken off the list. The walk itself is unchanged and never sees a stale node, except when a
handler adds routes in the middle of a request: then the rest of that walk goes on over the keys as they were, which
stay valid (the base code inserted into the vector it was iterating).

**Why it is faster**: a batch of n registrations does O(n) index work in total instead of O(n²) hashing,
copying and child dereferencing; the price is one load-and-compare (3 instructions) per request.
The reindex loop has to stay out of line: inlined into `route()` it made every request save
more registers and changed how GCC inlined the walk (+17 instructions and +13% cycles on small5-hit with `route()` out of line, measured), hence the attribute.

**Benchmark** (`reg.cpp`: n × `add({"GET"}, pattern, handler)`, one `route()` (so the lazy index is paid for),
optionally n × `remove()` and one more `route()`; ms, best of 3 per process, median (min–max) over 7 interleaved rounds).
`flat` = n siblings `/page-i.html`, `rest` = `/api/v1/resourceK` × 5 patterns:

| case | base | pass 3 (eager) | pass 4 (lazy) | pass 4 vs pass 3 | vs base |
| --- | --- | --- | --- | --- | --- |
| flat 100 add | 0.07 (0.07–0.07) | 0.13 (0.13–0.13) | 0.07 (0.07–0.07) | −46% | +5.7% |
| flat 500 add | 1.02 (1.00–1.05) | 2.76 (2.70–2.88) | 1.18 (1.12–1.28) | −57% | +15.6% |
| flat 500 add+remove | 2.69 (2.65–2.82) | 14.19 (10.14–14.68) | 3.46 (3.38–7.60) | −76% | +28.7% |
| flat 5000 add | 240.22 (182.67–264.48) | 853.09 (835.60–870.02) | 312.33 (303.13–363.21) | −63% | +30.0% |
| flat 5000 add+remove | 652.86 (638.22–659.02) | 1823.81 (1758.74–1836.39) | 827.95 (777.07–944.22) | −55% | +26.8% |
| rest 500 add | 0.49 (0.48–0.49) | 0.57 (0.56–0.58) | 0.49 (0.48–0.51) | −14% | +0.6% |
| rest 5000 add | 55.43 (52.42–58.48) | 78.88 (74.40–91.68) | 57.70 (53.33–76.40) | −27% | +4.1% |
| rest 5000 add+remove | 541.95 (469.29–543.20) | 673.34 (632.10–709.23) | 689.31 (685.11–705.27) | +2% (spread) | +27.2% |

Plainly: against the base this is not a gain but the removal of most of a regression that 1 and 2 had
introduced. What is left (+0–30% on registration, i.e. +0.16 ms for 500 flat routes, once at startup) comes
from the larger `Node` (136 instead of 88 bytes: the linear duplicate scan of `getNode()` and `remove()`
touches more memory). A name-first field order was tried for that: flat 5000 add +18.8% instead of +27.2%
vs base, but sibs4 routing +7.5% cycles, so it was not kept.

**Routing cost of the check** (pass 3 vs pass 4, 9 rounds; instructions exact):

| scenario | pass 3 cycles | pass 4 cycles | delta | instructions |
| --- | --- | --- | --- | --- |
| small5-hit | 105.5 (105.0–109.1) | 106.6 (105.6–108.1) | +1.0% (spread) | 287.4 → 291.4 |
| small5-404 | 81.7 (81.6–82.3) | 82.7 (82.2–83.0) | +1.2% | 240.2 → 245.7 |
| small5-use | 129.4 (129.0–130.0) | 131.9 (131.6–135.2) | +1.9% | 350.5 → 357.1 |
| large500-hit | 305.4 (298.4–319.1) | 299.1 (296.3–304.5) | −2.1% (spread) | 710.0 → 713.3 |
| large500-404 | 162.5 (162.2–163.5) | 161.0 (160.6–162.3) | −0.9% (spread) | 440.0 → 443.0 |
| sibs16 | 107.3 (106.9–108.1) | 107.3 (106.9–110.8) | 0.0% | 322.7 → 325.7 |

End to end (pass 3 addon vs pass 4 addon, 7 rounds): small app 5869.3 → 5871.7 user instructions/request
(+0.04%), large app 6273.9 → 6277.2 (+0.05%); req/s 206192 (193776–215456) → 205851 (181306–209056) and
185675 (169888–193498) → 181269 (169291–190117), both inside the spread.

**Correctness**: fuzz (routes are added and removed between routing phases, so nodes go stale, get culled
while stale and are reindexed) 6 × 20000 route sets = 14.8 M URLs, ASan+UBSan 2 × 4000 = 0.99 M URLs: no
difference, no report. `runtests all` equals the baseline.

### 5. Index slots that carry the node, hash and length; a hash without a loop (precomputation)

**What**: `Node::StaticRun::Slot {Node *node; uint32_t hash, length;}` replaces the `{hash, child index + 1}`
pair; `indexChildren()` fills it; the probe in `executeIndexedHandlers()` uses it; `hashSegment()` rewritten.

**How**: a probe used to go slot → `keys[index]` → node → name. The slot now holds everything that can
reject a candidate (hash and name length) and the node pointer itself, so a lookup is one slot load and, only
for the matching child, the name compare. The hash takes the first and the last 8 bytes of the segment in two
loads (which covers every name of 8–16 bytes without a loop; longer names mix in the middle words, shorter
ones use the overlapping 4-byte / 3-byte loads), XORs the length, folds the high half into the low one and
multiplies once. The fold matters: sibling names typically differ in their last bytes (`resource7`,
`resource14`), which land in the high bytes of the last word, and a multiplication only carries differences
upwards — without the fold the table index (low bits of the high half) barely depended on them (measured:
large500-hit +10.3% cycles instead of −5.4%).

**Why it is faster**: one dependent load less per probe, no per-8-byte loop with its multiply chain for the
common name lengths (one multiplication on the critical path instead of two or three), and non-matching
candidates of another length are dropped before their node is touched.

**Micro** (pass 4 vs pass 5, 9 interleaved rounds):

| scenario | metric | pass 4 | pass 5 | delta |
| --- | --- | --- | --- | --- |
| small5-hit | cycles | 106.4 (106.0–108.1) | 106.6 (106.1–107.0) | +0.2% (not indexed, spread) |
| large500-hit | ns | 106.18 (105.43–108.22) | 100.43 (99.27–106.18) | −5.4% |
| large500-hit | cycles | 296.8 (294.8–302.5) | 280.8 (277.7–296.8) | −5.4% |
| large500-hit | instructions | 713.3 | 682.8 | −4.3% |
| large500-404 | cycles | 160.8 (160.1–163.2) | 160.4 (160.0–161.7) | −0.2% (spread) |
| large500-404 | instructions | 443.0 | 427.2 | −3.6% |
| large500-static | cycles | 114.5 (113.7–115.1) | 95.7 (95.3–101.2) | **−16.4%** |
| sibs8 | cycles | 98.6 (98.3–103.1) | 86.9 (86.8–92.1) | −11.9% |
| sibs16 | cycles | 107.1 (106.9–108.1) | 94.2 (94.0–95.5) | −12.0% |

**End to end** (pass 4 addon vs pass 5 addon, 500-route app, 7 rounds): user instructions/request 6277.1
(6276.9–6277.3) → 6241.2 (6240.9–6241.5), −0.6%; user cycles/request 3702.2 (3640.7–4094.5) → 3636.3
(3534.1–3861.3), −1.8%, inside the spread; req/s 522885 (481248–553887) → 559157 (527652–571344), +6.9%,
inside the spread. Small app: 5871.9 → 5872.0 instructions/request (unchanged, it has no indexed node).

**Correctness**: fuzz 6 × 20000 route sets (real threshold and threshold 2) = 14.8 M URLs, ASan+UBSan
2 × 4000 = 1.0 M URLs: no difference, no report. `runtests all` equals the baseline.

## All five together: base vs final

Micro, 9 interleaved rounds (both binaries rebuilt from the final benchmark file; the absolute numbers of the base differ
by ~10% from the tables above because GCC inlines `route()` differently into the longer benchmark `main` —
see "what the numbers depend on" below):

| scenario | base ns | final ns | base cycles | final cycles | delta | instructions |
| --- | --- | --- | --- | --- | --- | --- |
| small5-hit | 50.04 (49.86–50.67) | 38.22 (37.95–39.54) | 139.9 (139.4–141.7) | 107.0 (106.0–110.3) | **−23.5%** | 360.5 → 291.4 |
| small5-any | 42.45 (42.30–42.92) | 32.25 (31.84–32.47) | 118.6 (118.3–120.0) | 90.2 (89.1–90.7) | **−23.9%** | 307.3 → 238.1 |
| small5-404 | 45.96 (45.68–47.88) | 29.82 (29.67–30.12) | 128.5 (127.6–133.8) | 83.4 (83.0–84.2) | **−35.1%** | 327.8 → 245.7 |
| small5-use | 60.52 (60.29–60.90) | 47.16 (46.89–47.42) | 169.2 (168.5–170.2) | 131.9 (131.2–132.5) | **−22.0%** | 448.7 → 357.1 |
| large500-hit | 243.36 (242.66–248.65) | 101.62 (99.91–104.04) | 680.0 (678.5–695.2) | 284.0 (279.3–290.9) | **−58.2%** | 1514.1 → 682.8 |
| large500-404 | 244.30 (243.33–247.38) | 57.34 (57.09–57.59) | 682.9 (680.3–691.6) | 160.4 (159.7–161.0) | **−76.5%** | 2436.8 → 427.2 |
| large500-static | 214.24 (213.50–215.91) | 34.21 (34.07–34.33) | 599.0 (597.0–603.7) | 95.7 (95.3–96.0) | **−84.0%** | 1780.7 → 308.8 |
| sibs4 | 59.06 (58.76–60.17) | 32.07 (31.89–32.34) | 165.1 (164.3–168.3) | 89.6 (89.1–90.4) | −45.7% | 332.0 → 258.3 |
| sibs8 | 64.72 (64.13–65.22) | 31.13 (31.05–31.51) | 181.0 (179.3–182.3) | 87.1 (86.9–88.1) | −51.9% | 411.0 → 298.0 |
| sibs16 | 85.20 (84.69–87.35) | 33.82 (33.68–34.18) | 238.2 (236.7–244.2) | 94.6 (94.2–95.6) | −60.3% | 552.1 → 299.7 |

End to end, base addon vs final addon on Node 26.15, 7 interleaved rounds each (4 pipelining connections × 16):

| app, request mix | metric | base median (min–max) | final median (min–max) | delta |
| --- | --- | --- | --- | --- |
| 5 routes, hits | req/s | 217792 (205589–225301) | 207808 (192811–228683) | −4.6%, inside the spread |
| 5 routes, hits | user cycles/req | 3248.6 (3082.6–3390.3) | 3289.0 (3141.2–3584.9) | +1.2%, inside the spread |
| 5 routes, hits | user instructions/req | 5959.9 (5958.8–5962.7) | 5871.8 (5871.2–5872.8) | **−1.5%** |
| 5 routes + `use('/*')`, hits | req/s | 192250 (188352–200938) | 192656 (183136–200053) | +0.2%, inside the spread |
| 5 routes + `use('/*')`, hits | user instructions/req | 7030.0 (7029.6–7033.6) | 6912.3 (6912.0–6913.3) | **−1.7%** |
| 500 routes, hits | req/s | 172725 (165925–176939) | 179755 (173355–198560) | +4.1%, ranges overlap at the edge |
| 500 routes, hits | CPU ns/req | 2023.0 (1959.2–2109.4) | 1874.2 (1779.5–2019.0) | −7.4%, ranges overlap |
| 500 routes, hits | user cycles/req | 4157.3 (4038.4–4405.7) | 3838.6 (3553.9–4134.1) | −7.7%, ranges overlap |
| 500 routes, hits | user instructions/req | 7065.8 (7064.6–7072.3) | 6241.3 (6240.8–6241.9) | **−11.7%** |
| 500 routes, near misses (default 404) | req/s | 258922 (240421–265168) | 337093 (315930–345712) | **+30.2%** |
| 500 routes, near misses | CPU ns/req | 1285.3 (1244.5–1372.6) | 979.0 (971.5–1057.0) | **−23.8%** |
| 500 routes, near misses | user cycles/req | 2221.0 (2178.6–2409.7) | 1460.4 (1435.8–1514.5) | **−34.2%** |
| 500 routes, near misses | user instructions/req | 5168.7 (5167.9–5169.7) | 2977.6 (2977.5–2979.7) | **−42.4%** |

Plainly: for a 5-route app the router is about 5% of the user-space instructions of a request, so the end-to-end
effect (−1.5% instructions) is invisible in requests/s on this machine. For a 500-route app it is visible, and large
when requests miss.

Registration (ms, 7 rounds), base vs final: flat 500 add 0.99 (0.98–1.02) → 1.18 (1.13–1.26), +18%; flat 5000
add 119.56 (118.43–125.84) → 157.21 (151.87–166.40), +31%; rest 500 add 0.49 (0.48–0.50) → 0.51 (0.49–0.53),
+4% (spread); rest 5000 add 29.24 (27.56–30.78) → 27.31 (25.58–28.48), −7% (spread). This startup cost is
the price of the larger node (see 4).

Reproduce: `g++ -O3 -march=x86-64-v3 -std=c++20 -I uWebSockets/src -DBASE_ROUTER='"<base>/HttpRouter.h"'
-DNEW_ROUTER='"<new>/HttpRouter.h"' -DSIDE=uWSBase|uWS bench.cpp`, where the header trick is
`#include "MoveOnlyFunction.h"`, `namespace uWSBase { using uWS::MoveOnlyFunction; }`, `#define uWS uWSBase`,
include the base header, `#undef uWS`, `#undef UWS_HTTPROUTER_HPP`, include the new one; run the two binaries
alternately under `taskset -c <core>`; counters via `perf_event_open(PERF_TYPE_HARDWARE, CPU_CYCLES /
INSTRUCTIONS, exclude_kernel)` read around each timed repetition.

### What the numbers depend on

- Wall-clock time on this machine was bimodal (other jobs on the sibling hyper-threads): a round is either
  quiet or ~2× slower, for every variant alike. Cycle and instruction counters of the measured thread were
  stable to ±1% and ±0, which is why they are the main evidence and why deltas of a few percent could be judged at all.
- GCC's inlining of this small recursive code is fragile: an unrelated source change moved the same router by
  ±10–30% in the micro build (see the rejected items), and the micro build, the micro build with `route()` kept out of line, and
  the LTO addon do not always agree on small effects. Every kept change was therefore also checked as
  instructions per request in the addon. The release compiler (clang-18) was not available here.
- Behaviour under a handler that changes routes while a request is being routed and then yields was undefined before (the code inserted into / erased
  from the vectors it was iterating) and is not specified now either; a request that mutates and then responds
  is fine in both.
- The C++ test suite failed on the untouched base (`testEarly` assertion in `HttpRouter.cpp:526`, abort), and
  identically after the changes, so the router tests after that assertion did not run here. The assertion was a
  defect of the test (it registered its `"*"` handler with the default `MEDIUM_PRIORITY` and removed it with
  `LOW_PRIORITY`); in the combined tree the test registers it with `LOW_PRIORITY`, and every router test after it
  runs and passes, with the base router and with this one (see "As combined").

## Tried and rejected

| what | kind | result | why rejected |
| --- | --- | --- | --- |
| Index threshold 2 or 4 instead of 6 | algorithmic | sibs2 +46.6% ns, sibs3 +13.7%, sibs4 −2.9%, sibs6 −14.2% vs scan | break-even at 4–5 siblings |
| Child keys with the first 8 name bytes inline, compared as one word (eager prefix of the segment) | layout | small5-hit 47.6 vs 43.2 ns (best), small5-404 43.9 vs 39.3; large500-hit 122 vs 147 | the zero-padded load of a short segment costs more than the dereference it saves on small trees |
| Same, prefix computed only on a length match | layout | small5-hit +28% cycles, +31% instructions (425 vs 325) | code growth in the hot loop |
| `string_view` built directly instead of two bounds-checked `substr` in `getUrlSegment` | pass elimination | small5-hit −1.9% cycles, small5-404 −1.2%, large500-hit −0.9%, sibs4 +1.0%; instructions +0.1 to +7.5 | inside the spread |
| Iterative walk with an explicit frame stack instead of recursion | recursion vs iteration | small5-hit +6.4% cycles, small5-404 +47.5%, small5-use +19.2%, large500-404 +14.6%, sibs4 +14.9%, deep4 +6.5%; only large500-hit −6.6% | slower almost everywhere: the frame array and reloads cost more than call/return, whose state lives in registers |
| Branch-free tail in `findSlash` (last 1–7 bytes as one padded word) | branch elimination | small5-hit −0.1% cycles, small5-404 +6.6%, sibs4 +5.9%, large500-hit −2.5% (branch misses −15%) | mixed |
| Static test first in the child loop | branch order | +28% to +52% cycles (GCC stopped inlining `getUrlSegment`/`equalBytes`); with forced inlining still +1% to +9% | slower |
| `always_inline` on `getUrlSegment`, `findSlash`, `equalBytes` | inlining | micro small5-hit −7.5% cycles, small5-use −7.9%, sibs4 −8.2%, large500-404 +2–3%; addon instructions/request 5868.9 → 5858.3 (small, −0.2%) but 6274.0 → 6315.3 (large, +0.7%); forcing only some of them 5938.7 / 6404.7 and 5911.8 / 6360.0 | no end-to-end gain, a loss on the large app |
| Lazy index rebuilt inside the walk (flag tested per node) | lazy evaluation | micro +23 instructions per indexed level (large500-static +7.0%), addon +5 / +34 instructions per request | the variant with a list and one test per `route()` costs 3 |
| Lazy index loop inlined in `route()` (no `noinline`) | lazy evaluation | small5-hit +12.7% cycles, +16.7 instructions with `route()` out of line; addon +9 / +10 | kept out of line instead |
| Name-first field order in `Node` | layout | registration flat 5000 +18.8% instead of +27.2% vs base; sibs4 +7.5% cycles | routing loss |
| Direct hash lookup of fully static URLs | caching | not implemented. Measured parts: an indexed lookup costs ~90–110 instructions more than one plain compare (large500-static 308.8 vs deep1 219), a plain level costs ~111 (deep4 552 vs deep1 219). A whole-URL lookup would pay only from depth 2, charge every parametric request a full hash and probe, and needs a "skip the handlers already tried" path to keep the order when the handler yields | cost on parametric routes and the extra state outweigh the gain on deep static ones |
| Method lookup table, skipping an empty `ANY` tree | precomputation | not measured: GET is the first method node already, the rest is ≤ 2 dereferences on non-GET requests | too small to resolve |

Pass 4 of the plan (inlining, recursion → iteration, branch elimination) produced no keepable win of its own
kind; what it kept is the lazy index (4), which those measurements led to.

## As combined

The combined C++ tree (`combined-cpp.md` next to this file) has this router unchanged, plus `#include <cstdint>`
(the header used `uint32_t` without it, which broke the fork's Linux CI build). With the `testEarly()` fix every
router unit test runs, and all pass (gcc + ASan as the Makefile builds them; clang 18 + libc++ in hardening debug
mode; a static aarch64 build under `qemu-aarch64`).

**Micro**, this write-up's scenarios rebuilt for the combined tree: base and combined header in one binary
(namespaces renamed), 11 interleaved rounds, user-mode cycles per lookup, median [min–max]; gcc 14.2 `-O3
-march=x86-64-v3`, clang 18.1 (`zig c++`, the release compiler) `-O3 -mcpu=x86_64_v3`:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| small5-hit | 138.5 [137.5–151.0] | 148.6 [147.7–210.9] | +7.3 % | 157.8 [157.6–158.5] | 114.9 [114.6–115.7] | −27.2 % |
| small5-any | 107.5 [107.2–109.1] | 94.8 [94.4–95.2] | −11.8 % | 127.6 [127.0–159.8] | 98.6 [98.0–143.3] | −22.7 % |
| small5-404 | 183.7 [118.0–188.3] | 158.4 [103.8–163.8] | −13.8 % | 136.8 [136.2–137.3] | 105.0 [104.7–105.5] | −23.2 % |
| small5-use | 171.8 [171.4–327.8] | 167.1 [167.0–320.6] | −2.7 % | 198.7 [198.5–199.9] | 143.3 [143.0–143.7] | −27.9 % |
| large500-hit | 720.7 [710.1–725.4] | 402.6 [392.9–446.4] | −44.1 % | 873.1 [863.4–923.9] | 296.6 [281.6–350.8] | −66.0 % |
| large500-404 | 767.4 [764.4–787.4] | 251.3 [246.5–263.4] | −67.3 % | 1384 [1001–2007] | 241.5 [193.4–421.1] | −82.6 % |
| large500-static | 757.8 [755.9–762.1] | 141.9 [138.5–146.0] | −81.3 % | 1632 [998–1834] | 173.7 [106.4–224.0] | −89.4 % |
| sibs4 | 158.7 [158.5–165.7] | 136.9 [136.0–145.0] | −13.7 % | 162.5 [161.6–279.4] | 110.4 [106.0–182.8] | −32.1 % |
| sibs8 | 186.8 [186.3–189.0] | 132.5 [132.4–134.4] | −29.1 % | 238.4 [209.4–357.4] | 191.1 [100.1–210.5] | −19.8 % |
| sibs16 | 229.1 [228.7–230.8] | 136.8 [136.1–137.2] | −40.3 % | 420.1 [258.5–434.8] | 214.4 [110.3–219.0] | −49.0 % |
| sibs32 | 318.1 [317.4–451.4] | 145.7 [144.7–193.9] | −54.2 % | 634.2 [397.1–654.0] | 220.5 [117.1–230.2] | −65.2 % |

The clang rows with wide ranges were bimodal in this run; a second clang run (9 rounds) gave sibs8 −51.7 %,
sibs16 −57.4 %, sibs32 −70.1 %, large500-404 −82.2 %, large500-static −89.6 %, with ranges a few percent wide.

The 4-route app's hits, per route (15 rounds, cycles per lookup):

| route | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| all four (small5-hit) | 139.2 [139.0–139.9] | 142.6 [142.2–144.4] | +2.4 % | 159.2 [158.8–160.7] | 115.4 [115.0–116.9] | −27.5 % |
| `GET /` | 69.5 [69.4–70.8] | 84.2 [84.2–85.3] | +21.2 % | 97.7 [97.6–98.2] | 63.5 [63.4–65.8] | −35.0 % |
| `GET /user/123` | 165.2 [164.9–165.5] | 148.6 [148.5–148.9] | −10.0 % | 167.7 [167.5–169.1] | 105.7 [105.5–108.4] | −37.0 % |
| `GET /api/health` | 170.0 [167.5–172.1] | 159.9 [159.7–160.3] | −5.9 % | 176.3 [176.1–177.6] | 109.1 [108.9–109.9] | −38.1 % |
| `POST /user` | 102.9 [102.4–103.4] | 95.7 [95.6–96.9] | −7.0 % | 113.2 [113.0–126.6] | 70.3 [70.2–70.5] | −37.9 % |

With clang every lookup scenario is faster (−20…−90 %). With gcc every scenario is faster except the hits of the
4-route app: +0.4 %, +2.4 % and +7.3 % in three runs, all of it on `GET /` (+15 cycles; the other three routes are
−6…−10 %), another instance of the gcc inlining sensitivity described above. Kept, because clang is the release
compiler and gcc still wins on every other scenario.

Registration, ms per route set (11 rounds): with clang flat 500 add +12.6 %, flat 5000 add +17.1 %, rest 500 add
+8.5 %, rest 5000 add +8.3 %, flat 500 / 5000 add+remove −1.9 % / +3.2 %, rest 5000 add+remove +12.6 %; with gcc
+3.3 %, +14.2 %, +0.8 %, −3.1 %, −2.9 % / +4.4 %, +12.3 %. Absolute: flat 5000 routes take 165 instead of 141 ms
with clang (132 → 151 ms with gcc), once at startup.

**End to end**, Node 26 addon, base against the combined tree (all five areas: the parser and response writer
contribute too), release builds (`-O3 -flto`) with each compiler; the 500-route app of this write-up (40 resources ×
10 patterns + 100 flat pages, handlers `res.end('ok')` / `res.end(req.getParameter(0))`), 16 connections × 16
pipelined requests from a shuffled list (hits: all 500 routes; near misses: wrong method, `/api/v2/…`, `…/resource27s`,
`…/owner/profile/banner`, `/page-12.htm`, 240 URLs), 9 interleaved rounds:

| scenario | compiler | req/s base | req/s combined | Δ | server CPU ns/req base | combined | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 500 routes, hits | gcc | 478 611 [445 063–484 436] | 587 525 [465 603–624 446] | +22.8 % | 2 086 [2 056–2 245] | 1 698 [1 601–2 098] | −18.6 % |
|  | clang | 529 970 [455 663–551 529] | 672 999 [573 816–708 124] | +27.0 % | 1 883 [1 806–2 193] | 1 484 [1 413–1 742] | −21.2 % |
| 500 routes, near misses (404) | gcc | 799 535 [782 305–821 089] | 1 283 975 [1 222 236–1 308 134] | +60.6 % | 1 249 [1 213–1 278] | 778 [764–817] | −37.7 % |
|  | clang | 919 029 [889 575–929 792] | 1 479 366 [1 414 232–1 506 068] | +61.0 % | 1 085 [1 075–1 124] | 675 [664–706] | −37.8 % |

**Correctness** — this write-up's differential fuzz (random route sets with `use()` early handlers, all priorities,
adds, re-adds and removals between routing phases; traces of handler calls, parameters, user data and return
values), rebuilt for the combined tree, base against combined, 0 mismatches in every build: gcc `-O2
-march=x86-64-v3` 400 000 route sets (92.8 M routed URLs, 23.2 M handler calls); the same with the index threshold
lowered to 2, so that every run of 2+ static siblings is indexed, 100 000 sets (23.2 M URLs); clang 18 200 000 sets
(46.3 M URLs); gcc ASan + UBSan 40 000 sets (9.2 M URLs), no reports; clang 18 aarch64 under `qemu-aarch64`
20 000 sets (4.6 M URLs). The router has no vector code, so `UWS_NO_SIMD` does not change it. A deliberately broken
copy (a wrong constant in the SWAR slash search) was caught at once.
