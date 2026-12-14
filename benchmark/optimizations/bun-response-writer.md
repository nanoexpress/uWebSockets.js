# Bun adapter: the non-streaming response path (`src/bun.js`, `HttpResponse`)

Area: `writeStatus`, `writeHeader`, `end`, `endWithoutBody`, `tryEnd` with the whole body, `cork`,
`_respond` — how status, headers and body become the `Response` that `Bun.serve` sends.

## Machine and method

- Intel Xeon E5-2696 v3 @ 2.30GHz (Haswell), Linux 6.12, Bun 1.4.5.
- Every timing ran through `benchslot`: server pinned to one reserved physical core
  (`taskset -c $BENCH_SERVER_CPU`), load generator to the other.
- **Micro** (`micro.js`): loads the real `HttpResponse` class out of the base `bun.js` (A) and the
  worktree `bun.js` (B) (the file text plus `module.exports.HttpResponse = HttpResponse`, evaluated
  with `new Function`), runs a handler body on 100 000 fresh responses per round, consumes
  `res._response.status`. 3 warm-up rounds, then 9 rounds interleaved A B A B…; ns per response.

  ```js
  const run = (C) => { const t = Bun.nanoseconds(); for (let i = 0; i < N; i++) { const r = new C(req, null); work(r); sink += r._response.status; } return (Bun.nanoseconds() - t) / N; };
  for (let i = 0; i < 3; i++) { run(A); run(B); }
  for (let i = 0; i < R; i++) { a.push(run(A)); b.push(run(B)); }
  // h2:  res.writeStatus('200 OK').writeHeader('Content-Type', 'application/json').writeHeader('X-Powered-By', 'uws').end(json)
  // h5:  res.writeStatus('201 Created') + 5 writeHeader + end(json)
  // bin: res.cork(() => res.writeHeader('content-type', 'application/octet-stream').end(new Uint8Array(64)))
  // tryEnd: res.writeHeader('content-type', 'text/plain').tryEnd(json, json.length)
  ```
- **End-to-end** (`e2e.sh`): `uWS.App().get('/*', handler)` on Bun with the A or B `bun.js`, the
  same handler bodies as above; `.tools/http_load_test 32 127.0.0.1 <port>` (32 keep-alive
  connections, no pipelining); 2 s warm-up, then the `Req/sec` lines of an 8 s window are averaged.
  A and B alternate per round inside one `benchslot` call, 7 rounds. The server core is saturated,
  so server CPU per request is 1/req/s (measured from `/proc/<pid>/stat`, it matched within 1 %).
  Control: the `plain` handler (`res.end('Hello World!')`, a path this work does not change) runs
  the same way and shows no A/B bias (table below). Pipelined load was not used: the load generator
  reported nothing with a pipeline factor against `Bun.serve`.
- **Wire differential** (`diffserver.js` + `diffclient.js`): two servers, base and worktree `bun.js`,
  answer `/c/<seed>` with a response built from a xorshift PRNG seeded by the seed: optional
  `writeStatus` (20 status strings, valid, odd and invalid, as string or `Uint8Array`), 0–7
  `writeHeader` (20 names incl. mixed case, duplicates, `set-cookie`, `content-type`,
  `content-length`, `connection`, `transfer-encoding`, an invalid name; 20 values incl. empty,
  padded, 300 bytes, non-ASCII, an invalid one; string or `Uint8Array`), a body (undefined, string
  incl. Unicode, `ArrayBuffer`, `Uint8Array`, offset `subarray`, `Buffer`, `DataView`), then `end`,
  `end(body, closeConnection)`, `endWithoutBody(n?, close?)` or a whole-body `tryEnd`, 30 % inside
  `cork`. A raw TCP client sends the same request (GET, HEAD or POST by seed) to both and compares every byte of the reply
  (status line, header names, values, order, duplicates, body, content-length/chunked, whether the
  connection was closed or reset), with only the `Date` value masked.

## Kept 1 — headers appended to the `Response` instead of a headers array in its init

**What changed:** `HttpResponse.end()` (and so `endWithoutBody()` and the whole-body `tryEnd()`)
builds its `Response` with the new `HttpResponse._whole(body)`. When headers were written and the
body is `undefined`, a string, an `ArrayBuffer` or an `ArrayBufferView`, it creates
`new Response(body)` (status 200) or `new Response(body, { status })` and then calls
`response.headers.append(name, value)` for each written header, in order. Everything else takes the
old `new Response(body, this._init())` unchanged: a response without headers, a body that carries a
content-type of its own (`Blob`, `FormData`, `URLSearchParams`: an appended `content-type` would
be joined to it rather than replace it), and any construction that throws (so a bad header is still
reported before a bad status, as the init conversion does). The streamed path (`_stream`, `_init`)
and `upgrade` are untouched.

**How it works / why it is faster:** Bun converts a `headers` member of the init as a WebIDL
`sequence<sequence<ByteString>> or record<ByteString, ByteString>`. It walks the outer array and each
pair through the JS iterator protocol, checks each pair's length, and copies the result into a new
`FetchHeaders`. Passing `headers: []` alone costs ~180 ns more than `{ status: 200 }` (475 vs
299 ns per `new Response`), and each pair adds ~200 ns. `response.headers.append()` goes straight
into the `FetchHeaders` the `Response` already owns, with one native call per header and two
strings. Leaving out the init when the status is 200 also skips the conversion of the init
dictionary (~90 ns). Per pair, append does the same work the init does: the same validation and
normalization of names and values, the same merge of duplicates, the same order. So the headers come
out identical, and an invalid name or value throws the same `TypeError` with the same message. Bun
adds its default content-type for string and byte bodies when it sends the response, not when it
builds it, so an appended `Content-Type` still replaces that default.

Raw `new Response` micro-measurements behind this (Bun 1.4.5, 200 000 iterations, median of 7):
`{status:200}` 299 ns, `headers:[]` 476 ns, 1 pair 869 ns, `new Response()` + 1 `append` 603 ns;
2 pairs 939 ns vs 2 appends 652 ns (531 ns without the init); 8 pairs 2530 ns vs 8 appends 1895 ns.

The end-to-end gain (~2 µs per request on `h2`) is larger than the micro delta (~0.42 µs). The init
path also leaves garbage behind (iterator results, the converted sequence, a second headers object)
that the GC of a saturated server has to collect. For comparison, a bare `Bun.serve` returning
`new Response(json)` plus two appends serves ~76 700 req/s on the same core, and the adapter now
serves ~71 000–74 000 (before: ~62 000). The rest of the gap is routing and the request object,
which are outside this area.

| benchmark | A (base) median (min–max) | B median (min–max) | rounds | delta |
| --- | --- | --- | --- | --- |
| micro `h2` (status + 2 headers + string) | 1048 ns (1043–1093) | 628 ns (618–648) | 9 | −40.1 % |
| micro `h5` (201 + 5 headers + string) | 1801 ns (1727–1839) | 1243 ns (1222–1288) | 9 | −31.0 % |
| micro `bin` (cork + 1 header + Uint8Array) | 842 ns (827–942) | 486 ns (476–514) | 9 | −42.3 % |
| micro `tryEnd` (1 header, whole body) | 846 ns (834–863) | 447 ns (442–451) | 9 | −47.1 % |
| micro `plain` / `st` / `ewb` (no headers, unchanged path) | 184 / 328 / 285 ns | 183 / 331 / 288 ns | 9 | within noise |
| e2e `h2` req/s | 61 981 (59 347–63 228) | 71 243 (69 070–73 762) | 7 | +14.9 % |
| e2e `h2` server CPU ns/req | 16 134 | 14 036 | 7 | −13.0 % |
| e2e `h5` req/s | 56 694 (56 514–57 680) | 61 244 (60 181–62 232) | 7 | +8.0 % |
| e2e `h5` server CPU ns/req | 17 617 | 16 308 | 7 | −7.4 % |
| e2e `bin` req/s | 65 680 (63 736–69 265) | 75 292 (71 227–77 173) | 7 | +14.6 % |
| e2e `plain` req/s (control, unchanged path) | 89 208 (88 778–92 431) | 89 353 (88 173–90 729) | 7 | within noise |

Commands:

```sh
benchslot bash -c 'for m in plain h2 h5 st bin ewb tryEnd; do taskset -c $BENCH_SERVER_CPU bun micro.js base/bun.js src/bun.js $m; done'
benchslot bash -c 'e2e.sh h2 7 8; e2e.sh h5 7 8'     # e2e.sh: per round A then B, server on $BENCH_SERVER_CPU,
benchslot bash -c 'e2e.sh bin 7 8; e2e.sh plain 7 8' # http_load_test 32 conns on $BENCH_CLIENT_CPU, 2 s warm-up, 8 s window
```

**Correctness:**
- `runtests all` gives the baseline result before and after: node PASS ("All ESM tests passed"),
  bun PASS ("All engine tests passed"), cpp FAIL (exit 2) with the same last line as on the untouched
  base.
- Wire differential (raw sockets, base vs final): 6 000 randomized responses with GET/HEAD/POST,
  plus 4 400 GET-only and 3 000 mixed-method responses on the first version. Every byte matched
  (Date value masked). The final run covered 1 654 × 200 with content-length, 776 × 200 to HEAD,
  147 × 204, 147 × 304, ~1 500 other statuses, 340 closed by `Connection: close`, and 1 203 that
  throw (invalid status or header) and reset the connection the same way.
- API differential (`apidiff.js`, the real class of base vs final, 300 000 seeded scenarios):
  status (incl. 101, 199, 600, 1000, `abc`, empty) × 0–4 headers (incl. invalid names and values,
  duplicates, `content-type`/`content-length`/`connection`) × 13 body kinds (undefined, strings,
  bytes, `ArrayBuffer`, `Buffer`, `DataView`, `null`, number, object, `Blob`, `URLSearchParams`) ×
  `end`/`end(…, close)`/`endWithoutBody(n)`/`cork`. All 300 000 had the same outcome: the same
  thrown error class and message (210 335 scenarios), or the same status, statusText, header list
  and body bytes. The first version failed this check in two ways, and both were fixed before the
  final numbers. With an invalid status *and* an invalid header it threw the status `RangeError`
  where the base throws the header `TypeError`. With a `URLSearchParams` body plus a
  `content-type` header the two content-types were joined. Hence the fallbacks described above.

## Tried and rejected

- **Pass 2 — data layout of the accumulated headers (dropped).** Headers as a flat `[k, v, k, v]`
  array instead of `[k, v]` pairs (status + 2 headers + `Response` + appends, 300 000 iterations,
  median of 9): pairs 556 ns (533–702), flat 546 ns (522–623). That is within the spread, and the
  pairs format is also what `upgrade()` and the streamed `_init()` take. A `Headers` object filled
  by `writeHeader` and passed as `init.headers` costs a copy: `new Headers()` + 1 append + init
  753 ns vs `new Response()` + 1 append 603 ns. A plain object (689 ns for 1 header) cannot hold
  duplicates and reorders integer-like names. Not pursued.
- **Pass 3 — copy avoidance for byte bodies (dropped).** Bun copies an `ArrayBuffer`/view body when
  the `Response` is built, whatever form it has. Per `new Response` at 16 KiB / 256 KiB: full
  `Uint8Array` 1620 / 22 514 ns, `ArrayBuffer` 1570 / 22 000 ns, `Buffer` 1577 / 22 414 ns, offset
  views 1609–1652 / 23 878–24 152 ns, `new Blob([u8])` 1942 / 24 055 ns (11 rounds). No form avoids
  the copy, and the copy is what lets callers reuse their buffer after `end()`. String bodies are
  cheaper (537 / 3 309 ns, encoded when sent), but turning bytes into strings, or strings into bytes,
  would change the content-type Bun adds.
- **Pass 4 — precomputed status parsing (dropped).** `writeStatus` parsed with a char-code fast
  path for "ddd" / "ddd …" and fell back to `parseInt(text(s), 10)` otherwise. It matched `parseInt`
  on 2 000 044 random and edge strings. Isolated: one status 35.0 → 10.2 ns, four alternating
  18.7 → 9.1 ns (a "last status" cache: 13.4 / 21.6 ns). Micro `st` on the real class: 320 ns
  (317–516) → 298 ns (294–306), −6.8 %, while `h2` stayed at 606 → 605 ns. End-to-end `st`
  (404 + body, 7 rounds): 76 492 (76 132–78 005) → 76 746 (76 370–78 616) req/s, within noise
  (it saves ~20 ns of ~13 µs). Reverted to keep the diff minimal.
- **Pass 5 — engine-specific init shapes for status-only responses (dropped).** With a status but no
  headers, the response costs ~1 µs more end-to-end than one without an init. Bare `Bun.serve`,
  req/s over 3 interleaved rounds: no init 90 210–91 937; `{}` 86 598–87 912;
  `{status: 201}` 80 600–83 747; `{status: 201, headers: undefined}` (the base shape)
  81 456–82 930; `{status: 200}` 82 142–83 476; a shared preallocated `{status: 201}`
  81 287–85 082. Every way to pass a status costs the same, and Bun has no cheaper API for setting
  one. The adapter already gives no init for status 200 without headers. Related findings: the
  status `init`, and the very existence of a response `FetchHeaders` (touching `response.headers`
  alone drops a bare server from ~92 000 to ~83 000 req/s), are costs inside Bun that no JS-side
  shape avoids. A body-less `endWithoutBody(n)` still needs its `content-length` header, which Bun
  sends for HEAD.

## As combined

The change is in the combined `src/bun.js` as described (`combined-bun.md`). The 404 of the lifecycle area is a
clone of one prebuilt `Response` and does not go through `_whole`.

End to end, combined file against the untouched base: 8 interleaved rounds, a fresh server per run, 32 keep-alive
connections, 1.5 s warm-up then 3 s; `GET /` on `uWS.App().get('/*', handler)` with the handlers of this
write-up. CPU = server utime+stime per request; median (min–max).

| handler | req/s base | req/s combined | CPU ns/req base | CPU ns/req combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| `h2`: `writeStatus` + 2 `writeHeader` + `end(json)` | 65 740 (64 401–67 162) | 71 984 (71 574–72 736) | 15 212 (14 889–15 528) | 13 872 (13 748–13 972) | −8.8 % (−10.3 % … −6.9 %), lower in 8 of 8 |
| `h5`: `writeStatus('201 Created')` + 5 `writeHeader` + `end(json)` | 58 554 (55 824–60 531) | 64 826 (61 776–66 223) | 17 022 (16 465–17 913) | 15 426 (15 100–16 133) | −8.6 % (−14.3 % … −6.1 %), lower in 8 of 8 |
| `bin`: `cork` + `writeHeader` + `end(new Uint8Array(64))` | 69 080 (66 961–70 101) | 80 192 (78 381–82 211) | 14 453 (14 244–14 834) | 12 449 (12 204–12 758) | −14.1 % (−15.4 % … −12.6 %), lower in 8 of 8 |
| `plain`: `res.end('Hello World!')` (control) | 90 120 (85 012–92 498) | 89 035 (82 809–91 580) | 11 097 (10 811–11 763) | 11 232 (10 919–11 955) | +0.5 % (−4.5 % … +10.6 %), lower in 3 of 8 |

`h2` −8.8 %, `h5` −8.6 %, `bin` −14.1 % CPU per round, each lower in 8 of 8 rounds. The control `plain`, a path
this change does not touch, gives +0.5 % (lower in 3 of 8): no bias.

The earlier run's alternative (a `Headers` object built while the handler writes) was measured in the combined
file. It is slower for whole bodies (`h2` 845.0 against 610.6 ns, `h5` 1 365.0 against 1 197.4, `tryEnd` 644.4
against 438.0) and faster only for a streamed response (3 150.5 against 3 465.5 ns). This change stays.
