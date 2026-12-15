# Express layer: routing

Area: the router of the Express layer, `src/express/router.js`, `router-route.js`, `router-layer.js` and
`router-path.js`: from `router.handle(req, res, done)` to the handler of a route, `next()` between layers,
mounted routers, parameters, and what happens when nothing matches. Base: `dd6efc33`. Engines: Node 26.15.0
(V8 14.6), Node 22.23.5 (V8 12.4), Bun 1.4.5. Nothing outside these four files changed; the checks
`tests/express/lib/router.js` and `tests/express/lib/router-path.js` are new.

The behaviour is that of `router@2.3.0` and `path-to-regexp@8.4.2`, as `express@5.3.0` resolves them.

## Result

`router.handle()` on requests and responses made by the layer's own constructors, ns per call, median (min–max)
of 7 interleaved rounds, base → changed:

| Shape | Node 26 | Node 22 | Bun |
| --- | --- | --- | --- |
| one static route (`text`) | 431 (424–444) → **154** (150–158) | 517 (514–521) → **191** (189–194) | 502 (496–563) → **195** (182–199) |
| first of 50 static routes | 453 (439–480) → **166** (157–168) | 535 (532–544) → **199** (192–205) | 530 (516–564) → **201** (187–205) |
| last of 50 static routes | 3406 (3392–3435) → **171** (165–175) | 3418 (3386–3483) → **209** (198–239) | 2989 (2925–3003) → **208** (194–221) |
| `/users/:id/posts/:post`, both read | 976 (950–1058) → **453** (440–663) | 1130 (1106–1281) → **497** (493–502) | 804 (799–812) → **404** (393–412) |
| the same, none read | 986 (916–1004) → **423** (418–426) | 1146 (1115–1624) → **473** (470–479) | 796 (784–810) → **389** (385–395) |
| five pass-through `use()`, then a route | 1023 (992–1774) → **360** (354–363) | 1153 (1133–1157) → **403** (397–407) | 1012 (988–1044) → **424** (398–461) |
| router in a router, 50 routes, last hit | 4231 (4224–6012) → **788** (762–825) | 4195 (4123–4266) → **866** (842–949) | 4666 (4539–4824) → **1214** (1165–1247) |
| miss among four routes | 253 (249–262) → **44** (44–46) | 256 (250–273) → **45** (44–45) | 290 (285–321) → **32** (31–36) |

Bytes allocated per call, base → changed, median of 3 rounds. Node 22 counts the growth of its heap, with a
young generation large enough that nothing is collected meanwhile. Node 26 reads its counter of all bytes
allocated, which comes out a little higher. Bun's heap counter moves in blocks too coarse for this.

| Shape | Node 22 | Node 26 |
| --- | --- | --- |
| one static route, or the first or last of 50 | 833 → **496** | 855–901 → **527–536** |
| a parameter route, read or not | 1062 → **542** | 1124–1132 → **576** |
| five middlewares and a route | 1313 → **777** | 1384 → **781** |
| router in a router | 2257 → **1617** | 2290 → **1659** |
| miss | 400 → **0** | 427 → **48** |

What things cost now, from the same runs:

- **A route** costs the same wherever it is: the last of 50 static routes costs 5 ns more than the first on
  Node 26 and 7 ns more on Bun, where the base paid about 60 ns (Node) and 50 ns (Bun) for every route before
  it. Matching a static route is a string comparison. A miss, which makes no walk, costs 44 ns; a static hit
  costs 154: the rest is the walk (one object and one closure), what it sets on the request, and the call
  through the layer.
- **A pass-through middleware** costs about 41 ns on Node 26 ((360 − 154) / 5; base 118), and 46 ns on Bun
  (base 102): the call through the layer's `try`, its `req.params`, and `next()`.
- **A parameter route** costs about 300 ns more than a static one on Node 26, 210 on Bun: the RegExp test,
  the null-prototype object of the parameters, and the values cut out of the path.

End to end with `benchmark/express`, without pipelining: the floor (`uws`, raw uWS), the layer as it was
(`base`) and as it is now (`new`). In each round each of them gets a fresh server process in turn. There are 7
rounds of 2.5 s warm-up and 2 s measured. Values are server CPU µs per request and user-space instructions per
request, median (min–max):

| Node 26 | uws | base | new |
| --- | --- | --- | --- |
| router | 9.43 (9.05–9.83), 7,589 | 48.18 (44.13–48.54), 91,083 (90,788–91,429) | **41.94** (40.46–44.66), **63,035** (62,830–63,118) |
| middleware | 8.45 (7.96–9.13), 6,493 | 39.47 (38.71–41.41), 61,356 (61,220–61,447) | 38.08 (36.33–41.14), **57,243** (56,931–57,477) |
| params | 9.25 (9.02–9.75), 8,331 | 42.60 (42.34–46.66), 64,554 (64,463–64,683) | 41.09 (39.90–43.87), **60,730** (60,446–60,960) |
| text | 8.52 (8.07–9.45), 6,489 | 38.67 (37.14–40.82), 57,531 (57,429–57,849) | 36.60 (35.43–42.52), **55,693** (55,535–55,881) |
| not-found | 10.78 (10.25–11.78), 11,550 | 41.31 (38.98–45.42), 62,589 (62,360–65,995) | 40.12 (38.29–55.07), 62,783 (62,675–63,090) |

| Bun 1.4.5 | uws | base | new |
| --- | --- | --- | --- |
| router | 14.16 (14.00–14.88), 18,589 | 52.16 (51.34–52.61), 81,493 (80,533–81,873) | **46.94** (45.77–48.00), **62,497** (62,292–62,609) |
| middleware | 11.90 (11.82–12.02), 13,314 | 42.82 (41.79–43.12), 59,370 (58,702–59,740) | 41.20 (40.33–42.50), **57,000** (56,975–57,083) |
| params | 15.47 (15.05–15.67), 19,302 | 42.44 (41.62–45.25), 60,036 (59,858–60,259) | 42.72 (40.64–47.12), **58,053** (58,024–58,143) |
| text | 11.67 (11.40–12.14), 13,198 | 41.31 (38.73–44.39), 56,409 (56,218–56,460) | 39.21 (38.58–42.13), **54,731** (54,695–54,820) |
| not-found | 19.48 (18.66–20.23), 22,199 | 50.99 (48.84–52.36), 62,799 (62,542–62,880) | 48.72 (47.96–51.59), **61,092** (60,714–61,712) |

Instructions per request vary by 1–2 % between rounds (one round of base not-found by 6 %), so the bold
changes are real. CPU time is less clear:

- The router scenario drops by 13 % on Node and 10 % on Bun. On Bun the ranges are apart; on Node they touch
  (base 44.1–48.5, new 40.5–44.7).
- In the other scenarios the medians move the right way by 1–2 µs, inside ranges that overlap. On this machine
  that is noise.
- The five middlewares cost 3,825 instructions over `text` before and 1,550 now.
- Not-found: the router does nothing it can avoid. The url it no longer parses is parsed instead by the final
  handler for its 404 page (`parseurl.original`), so the total stays the same.

The routing that is left costs about what the simplest router would cost in this layer. In a run of its own
(7 rounds), a scratch build whose router was only a `Map` from the path to the handler, with the `use()`
middleware called in a bare loop, used 56,765 instructions per request on `text` and 57,074 on `middleware`.
This router used 55,659 and 57,148 (a `Map` lookup hashes the path, a string made for each request). Under the
sampling profiler, which inflates times, the self time in `router*.js` per request went:

| Scenario | self time, µs | bytes allocated there |
| --- | --- | --- |
| router | 21.7 → 2.9 | 1,698 → 1,598 |
| middleware | 3.3 → 2.4 | 885 → 333 |
| params | 4.2 → 2.0 | 490 → 412 |
| text | 2.3 → 0.8 | 452 → 268 |

## What changed

**Which layers can match, decided at registration.** An `Index` of the stack holds a copy of its layers and a
tree of what the paths of those layers start with:

- A node knows the position in the path at which its layers want different characters. It has a child for
  each character that one of them wants, plus one child shared by all characters that none wants. A path is
  read one character at a time with the case bit masked (`code & 0x5f`), so case-insensitive routes need no
  second branch. Where the mask makes other characters equal (`@` and `` ` ``, `[` and `{`, …), a layer is
  tried in vain, but never skipped.
- A leaf lists, in registration order, the positions of the layers that the path can match, and a request
  visits only those. Layers that match everything (`use()` at `/`, foreign layers, RegExp paths) are in every
  leaf, at their place.
- Children are made when a path first leads there. The tree reads only the ASCII start of each path, so it
  never grows larger than a trie of those starts.

When the index is rebuilt:

- `use()`, `route()` and the verb methods drop the index, and the next request makes a new one. A router may
  be made for a single request, so the first request of a stack tries every layer and the tree is built from
  the second request on.
- `router.stack` is an accessor property. Once it has been read or set, the router can no longer tell when the
  array changes, so from then on a walk compares the layers it passes with its copy and makes a new index when
  they differ. Pushes, splices and replaced entries are seen as the original sees them. An array assigned to
  `router.stack` counts from the next request, also as in the original, which keeps the array it found when
  the request came.

**A walk instead of closures.** A request going through a router is one `Walk` object, with all its state in
fields set in one order in the constructor, and one closure, `next`. The original makes, per request, a
`next` closure and a `restore` wrapper (and for OPTIONS another wrapper), and per matching layer a
`processParams` callback.
The guard against deep synchronous recursion stays the original's: after 100 nested synchronous calls of
`next()`, the next one goes through `setImmediate`. When all layers are the package's own, middleware at `/`
is called from the loop itself, with no path test and no url rewriting. It gets the `{}` as `req.params` that
the original gives it.

**The path of a url without `url.parse()`.**

- A url that starts with `/` and has none of the characters for which `parseurl` falls back to `url.parse()`
  is its own path up to the `?`. That takes one RegExp test, or two when the url has a query or a `%`.
- When that path has no `%`, the url is remembered with the length of its query. The next router asked about
  it, and a mounted router asked about what is left of it, then need no test.
- A url that is exactly the path of a static route in its node needs no test at all.
- Everything else goes through `parseurl` as before.

**Compiled paths.** `router-path.js` compiles a path into one of three matchers:

- **`StaticPath`**, for a string path without parameters: a comparison with the path, and where case does
  not count, a comparison of the letters without their case, with `end` and the trailing slash as
  `path-to-regexp` treats them.
- **`PatternPath`**, for any other string path: the RegExp that `path-to-regexp` makes of it (the check
  compares their sources). When the pattern has no optional part and no wildcard, and each parameter is
  followed by `/` or ends the pattern, the values are cut out of the path at the next `/` instead of being
  read from `exec()`. Values are decoded only when the path has a `%`.
- **`RegExpPath`**, for a RegExp given as a path, which matches as in router 2.3.0.

Errors are those of `path-to-regexp` 8, in its order. A pattern with more than 256 combinations and also
another error now reports the error that `path-to-regexp` finds first.

**Routes.** The only handler of a route for a method is called with the walk's own `next`, without a
`route.dispatch` closure, unless `layer.handle` or `route.dispatch` were replaced (tracing tools do that). A
handler added to that route later is still found: the walk comes back to the route and runs the handlers after
it (`route._runFrom`). `route.methods` is a null-prototype object made with `Object.setPrototypeOf({}, null)`,
which V8 keeps in fast mode, where `Object.create(null)` would give a dictionary.

**Layers.** The arity of a handler is read once, at registration: reading `fn.length` cost 21 ns on Node 26 (an
accessor in V8). A handler that returns `undefined` is not tested for being a promise. Two things of router
2.3.0 that the layer lacked are there now: `layer.match()` returns `{ params, path, keys, pattern }`, and
`router.listRoutes()` exists.

**Parameters.** Each layer gets a fresh `req.params`, as router 2.3.0 makes it: `{}` at `/`, a null-prototype
object for string paths, and `{}` for RegExps. Callbacks of `router.param()` are looked for only when the
router has any (`for … in` over `router.params`).

**Nothing matches.** When no layer can match the path, and the stack has not been handed out, `handle()` calls
`done` at once, without a walk.

## Tried and dropped

| Attempt | Why it was dropped |
| --- | --- |
| `req.params` made when it is read (an accessor on the request prototype) | On Node 26 it saved 19–132 ns a request when no parameter was read (one static route 19, five middlewares 36, a parameter route 132), and cost 46 ns when they were (the usual case). It also breaks real code. `celebrate` does `Object.defineProperty(req, 'params', { value })`: on an inherited accessor that makes a non-writable own property, and the router's next write throws. `express-joi-validation` reads the own property descriptor. Making the property own on first read keeps those two working, but not code that spreads or inspects `req` first. Eager is what Express does. |
| A segment scan instead of the RegExp for `/:a/:b` | Not faster. On Node 26 two versions took 198 and 208 ns against 206 for test and cut; on Bun 130 and 161 against 113. |
| A `Map` from the path to a plan | `Map.get` with a string made for the request costs 136 ns on Node 26 (it hashes the string), close to a whole static hit now (154). |
| Comparing the whole stack with the copy on every request | 65–100 ns for 50 layers. Done only once `router.stack` has been handed out. |
| One large `advance()` | Slower than a small hot function with the rare work (mounts, OPTIONS, callbacks) in other functions. |
| Rare fields (OPTIONS list, protohost, param memo) in a side object | No difference outside the spread. |
| The state of `locate()` in module variables instead of one object | The object was as fast or faster, and tidier. |
| Building the tree at the first request | Making a router of four routes and using it once cost 84 µs on Node against 41 for the base, mostly scavenges of what it allocates. The first request now tries every layer: 59–67 µs. |

## Behaviour

Evidence, before the first edit and after the last:

- **Express's own suite** (`tests/express/run.js`):
  - Node 26: 1256 pass and 5 fail, before and after, the same 5 (three `res.redirect`, two cookie-sessions).
  - Bun: 1245 pass and 16 fail, the same 16.
- **The compatibility harness** (`tests/express/compat/run.js`, Node): 157 of 202 scenarios the same before
  and after, and the same 45 differ.
- **The suites of the originals**, fetched at their tags and run against the in-house modules through a
  resolution shim:
  - `pillarjs/router` v2.3.0, 884 tests. Base 740 pass, now 765 on Node (739 → 764 on Bun), none newly
    failing. The 25 extra passes are `layer.match()` returning `keys` and `pattern` (5) and `listRoutes()`
    (20).
  - The 119 that fail are the `diagnostics_channel` tracing of `tracing.js`, which the layer does not have.
  - On Bun one more fails, "Router .use(...fn) should invoke function for all requests"; the original fails
    it there too.
  - `pillarjs/path-to-regexp` v8.4.2, 376 specs: 282 pass before and after. The 94 others test parts of its
    API that the layer does not offer (`compile()`, `stringify()`, `parse()` and `TokenData`, the `delimiter`
    and `decode` options), plus one error-line test.
- **`tests/express/lib/router.js`** is a differential check against the real `express` and `router`.
  - Seeded random routers: nested up to three deep, mount paths of every form, middleware, routes with every
    pattern form and RegExps, `param` callbacks, and the three options.
  - Their handlers call `next` in all its forms: early, late, twice or never. They throw, reject, answer, and
    rewrite `req.url`, `req.method` or `req.params`. They redefine `req.params` as `celebrate` does, and push,
    remove and replace layers or replace `router.stack` while requests are on their way. Some routers have
    their layers wrapped, as tracing tools wrap them.
  - Compared per request: which handlers ran, in which order, before or after `handle()` returned, and what
    each saw (`params` with its prototype and key order, `url`, `baseUrl`, `originalUrl`, `path`,
    `route.path`, the error); then what reached the final callback, and uncaught errors.
  - Then whole applications over HTTP (status, body, `Allow`), the errors for bad arguments, and what
    routers, routes and layers look like from outside.
  - Default volume: 15,930 requests to routers and 1,231 over HTTP, 52,693 comparisons; 4.7 s on Node, 5.2 s
    on Bun.
  - On the final code and the final check, all equal:
    - 66 seeds at four times that on Node 26: 4.2 million requests to routers, 340,000 over HTTP, 13 million
      comparisons;
    - 33 seeds at twice that on Bun: 1.06 million and 85,000;
    - 11 seeds at twice that on Node 22: 351,000 requests, without HTTP because the addon is not built for it.

    Earlier versions ran another 55 seeds on Node and 11 on Bun.
  - Broken on purpose in 21 ways (stack changes ignored, mounts not left, the recursion guard moved, HEAD,
    `next('route')` from the only handler, a wrapped `handle`, foreign layers in the index, …), it notices
    each.
  - The first large sweeps on the final code also showed three faults of the check itself, now fixed:
    - a log held the RegExp of a route, and one with the flag `g` changed after the log was taken; the log
      now keeps its text;
    - Bun ends the process on a rejection that nobody handles, so those are now collected like uncaught
      exceptions;
    - the first answers of a process on the busy machine took longer than 150 ms, so the timeout for open
      requests over HTTP is now 1 s.
- **`tests/express/lib/router-path.js`** checks against `path-to-regexp` and the `Layer` of router 2.3.0.
  - Inputs: the patterns of their documentation and the edges of the syntax under all eight option sets, and
    6,000 random patterns. 15 % of those are damaged with a character that has a meaning, or had one in
    `path-to-regexp` 6.
  - Each pattern is tried on paths made from it: values that do or do not decode, the other case, the case
    bit flipped (also where it is not a letter: `@` and `` ` ``), non-ASCII letters whose case maps outside
    ASCII, a trailing slash, cut short. Then 4,000 layers with RegExps, arrays and the three options.
  - Compared: the errors; the RegExp and parameter names; every match with its params (prototype and key
    order) and decoding errors (status 400); and that `test()`, `prefix()`, `params()` and the head the index
    uses agree with the match.
  - Default volume: about 330,000 cases; 3.2 s on Node, 1.9 s on Bun. 22 seeds at four times that on Node and
    11 at twice that on Bun, all equal.
  - Broken on purpose in 20 ways, it notices each.

Differences that remain, by design:

- The only handler of a route for a method is given the router's own `next`. `req.next` is the same function,
  and so is the `next` of the router's other handlers. Suppose it is called while the request is in the route
  by anyone but the route's handler: `req.next` from inside that handler, or a second `next()` from an earlier
  handler. The walk then goes on in the route, where the original goes on after it. That shows in two ways
  only:
  - a handler for the method added to the route meanwhile runs;
  - `'route'` reaches the final callback as `undefined`, where the original gives `null`.
- The other way round: when the route's handler calls `next()` a second time, later, a handler added to the
  route meanwhile does not run, where the original runs it.
- Each of these needs code that calls `next()` twice or calls `req.next` inside a route. All but the
  `'route'` case also need a handler added to a route while a request is in it.
- The check leaves out exactly these cases. The first sweeps on the final code found one form that it did not
  leave out yet: a second `next()` from a middleware, seen on Bun. That form is now described here and left
  out as well.
- `router.stack` is an own accessor property instead of an own data property (`Object.keys(router)` lists it
  as before). Routers have three more own fields: `_stack`, `_index` and `_shared`.

## What is left

- **The walk.** An object and a closure per router that a request goes through. `next` has to be a function
  with state, and `req.next` must be that function.
- **The parameter objects.** Express gives every layer a fresh `req.params`: `{}` at `/`, and a
  null-prototype object for string paths. Middleware relies on it being an own writable property (see
  above).
- **Mounted routers.** `req.url` and `req.baseUrl` are strings that must be made when the mount path is not
  `/`.
- **Making a router.** Measured on Node, before → now:
  - `new Router()`: 6.3 → 9 µs.
  - Making one with four routes: 26 → 36 µs.
  - Making it and using it once: 41–43 → 59–67 µs (Bun 16 → 22–23).
  - Making it and using it twice: 46–49 → 80 µs, as the second request builds the tree.

  An application that makes a router for each request pays this each time.
- **Tracing.** `diagnostics_channel` (`express.router.request` and its spans) is not implemented, before or
  after.

## How it was measured

The machine is an Intel Xeon E5-2696 v3, shared with other jobs. Every timing ran under the `benchslot`
wrapper, which reserves cores for it, and was pinned with `taskset`: the server (or the function-level script)
on one CPU, and the load generator on both threads of another core.

**Function level.** A script:

- requires `router.js` and `http.js` of a tree and builds the router of a shape;
- calls `router.handle(req, res, done)` on requests and responses made by the layer's own `requestType()` and
  `responseType()`, in batches of 500 made outside the timed part, each with a url that is a new string, as
  the addon makes it;
- warms up for 400 ms, then times windows of 20 batches for 400 ms, and reports the median window.

Each tree, shape and round is a separate process, base and changed alternating, for 7 rounds. For bytes, one
process runs 15 times 4,000 calls with `--min-semi-space-size=256` and takes the median per call
(`total_allocated_bytes` on Node 26, the used heap on Node 22); 3 rounds.

**End to end.** `benchmark/express/run.js`, with two changes in a scratch copy:

- an arm can name its own build: `base` is the tree at `dd6efc33`, `new` is this one, both with the same addon;
- every round starts a fresh server process for each arm in turn, because two processes of one build differed
  by up to 8 % in CPU per request.

The load generator and its counters are those of the benchmark.

**Behaviour checks.** `node tests/express/lib/router.js` and `node tests/express/lib/router-path.js`; set
`CHECK_SEED` to pick another sequence and `CHECK_VOLUME` to multiply the volume.
