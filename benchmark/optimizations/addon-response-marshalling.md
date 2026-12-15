# Node addon: how response arguments reach uWS (`addon-response-marshalling`)

Area: `src/HttpResponseWrapper.h` and the argument helper `NativeString` in `src/Utilities.h`.
Engine: Node 26.15 (V8 14.6) with the addon, release build (`-O3 -flto -march=x86-64-v3`, gcc 14.2).

The code was later combined with the request accessors, dispatch and WebSocket work; the combined code
differs from what the passes below describe in three points (encoder also on V8 13, x86-64 only; no NEON
or portable fallback; no two-byte block path of Kept 4). See "As combined" at the end.

## Summary: base → all five kept changes

Same method as below (7 rounds ABAB, median [min–max]; `api10k` 11 rounds).

| micro, ns per call | base | final | delta |
| --- | --- | --- | --- |
| `writeStatus('200 OK')` | 58.07 [57.86–60.38] | 48.45 [48.11–49.19] | −16.6 % |
| `writeHeader(k, v)` | 220.61 [215.24–223.73] | 161.06 [160.28–168.88] | −27.0 % |
| ASCII 1 kB string | 89.64 [89.00–91.46] | 72.93 [71.00–75.20] | −18.6 % |
| ASCII 10 kB string | 380.39 [379.00–399.57] | 262.80 [261.73–298.93] | −30.9 % |
| Latin-1 1 kB, accents throughout | 1418.18 [1414.09–1449.26] | 500.94 [500.18–501.66] | −64.7 % |
| two-byte 1 kB, mostly ASCII | 2129.87 [2126.01–2141.75] | 193.21 [191.67–195.51] | −90.9 % |
| two-byte 1 kB, Cyrillic-heavy | 2898.25 [2837.48–2948.46] | 974.58 [971.81–979.41] | −66.4 % |
| Uint8Array 1 kB (control) | 44.97 [44.49–45.96] | 44.64 [44.15–45.73] | −0.7 % (noise) |

| end-to-end, 5 headers + body | base req/s | final req/s | delta | base user ns/req | final user ns/req | delta |
| --- | --- | --- | --- | --- | --- | --- |
| two-byte 1 kB JSON (`apitwo`) | 79456 [77129–80501] | 86961 [80829–95843] | **+9.4 %** | 6438 [6215–6690] | 4756 [4312–4902] | **−26.1 %** |
| Cyrillic 1 kB JSON (`apicyr`) | 71589 [69846–74025] | 77973 [74301–80210] | **+8.9 %** | 7520 [7083–7701] | 5555 [5051–5937] | **−26.1 %** |
| Latin-1 1 kB JSON (`apilatmix`) | 81193 [79420–82689] | 88325 [81610–90804] | **+8.8 %** | 5707 [5512–6162] | 4815 [4419–5132] | **−15.6 %** |
| ASCII 1 kB JSON (`api1k`) | 97118 [80111–98324] | 97833 [90971–98913] | +0.7 % (noise) | 4229 [4178–4542] | 4177 [3950–4435] | noise |
| ASCII 10 kB JSON (`api10k`, 11 rounds) | 69069 [64923–75974] | 69081 [65206–71766] | 0.0 % (noise) | 5471 [4907–5963] | 5565 [4885–6010] | noise |
| 1 kB Buffer (`apibin`) | 96938 [93517–98292] | 92892 [81733–96525] | −4.2 % (noise) | 4161 [4014–4793] | 4470 [4253–4683] | noise |

Responses whose strings contain any non-ASCII character get 9 % more throughput and 16–26 % less server
CPU per request. For pure-ASCII and binary responses the argument path was already a small part of a request:
the micro gains (10–120 ns per call) are real, but end-to-end they are inside the noise. An earlier 7-round
`api10k` run showed −8.7 % with overlapping ranges; the 11-round re-run above is 0.0 %. `apibin` barely touches
the changed code (only the inlined validity check and short headers).

## Machine and method (all numbers below)

- Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz base / 3.8 GHz turbo), shared machine. Every timing run went
  on two reserved physical cores: the server pinned to one, the load generator to the other.
- A = the addon built from the untouched base (its own `dist`), B = this tree (`dist`). One
  call per comparison, A and B interleaved ABAB…, 7 rounds, each side a fresh server process.
- Server (`srv.js`, essentials):

  ```js
  const uWS = require(dist + '/index.js');
  // micro: writeStatus is a no-op in uWS after the first call, so a loop of it measures only the
  // argument conversion (+ the fixed cost of a native call), with the result consumed by uWS
  app.any('/*', res => {
    res.writeStatus('200 OK');
    const t = process.hrtime.bigint();
    for (let i = 0; i < 200; i++) res.writeStatus(arg);
    acc += process.hrtime.bigint() - t; calls += 200;
    res.end('x');
  });
  // micro "hdr": the same loop with res.writeHeader('Content-Type', 'application/json; charset=utf-8')
  // end-to-end: a typical API response
  app.any('/*', res => {
    res.writeStatus('200 OK');
    res.writeHeader('Content-Type', 'application/json');
    res.writeHeader('Cache-Control', 'no-store');
    res.writeHeader('X-Request-Id', 'abcdef0123456789');
    res.writeHeader('Vary', 'Accept-Encoding');
    res.writeHeader('X-Powered-By', 'bench');
    res.end(body);                     // body: string or Buffer, see the tables
  });
  // every second: requests, process.cpuUsage() delta, micro ns/call -> file; the first and last
  // second of a run are dropped
  ```

  Load: micro `taskset -c <client cpu> http_load_test 1 127.0.0.1 <port>` for 3 s per side;
  end-to-end `http_load_test 10 127.0.0.1 <port>` for 4 s per side. "user ns/req" and "cpu ns/req"
  (user+system) are the server's CPU time divided by the requests served.
- Inputs: `s100`/`s1k`/`s10k` ASCII JSON of 100 B / 1 kB / 10 kB; `latmix1k` 1 kB JSON with
  `Zürich café` in every record (one-byte string with chars ≥ 0x80 throughout); `two1k` 1000 ASCII chars
  of JSON + `Привет😀`×3 (a two-byte string, as `JSON.stringify` makes as soon as one character is outside
  Latin-1); `cyr1k` 1 kB JSON with `Привет мир` in every record; `status` = `'200 OK'`;
  `u8_1k` a 1 kB `Uint8Array` (path not changed, control).

## Kept 1 — `NativeString`: encode strings from the characters in place, ASCII runs a vector at a time

**What changed.** `src/Utilities.h`, `NativeString` constructor (string branch), new private helpers
`asciiRun` (one-byte and two-byte overloads) and `toUtf8`. As combined: built where `String::ValueView`
exists and the vector code is written, V8 13 and 14 (Node 24 and 26) on x86-64 (`NATIVE_STRING_ENCODER`);
Node 22 and arm64 builds keep the old code unchanged. (This pass had it on V8 14 only.)

**How it works.** Before, every string argument (`writeStatus`, `writeHeader` key and value, `write`, `end`,
`tryEnd`, `upgrade`) went through `String::WriteUtf8V2` into the per-thread pool. Now the constructor opens a
`String::ValueView` (a direct pointer to the flat Latin-1 or UTF-16 characters, no copy) and encodes the
UTF-8 itself, straight into the pool, in one pass:

- a run of ASCII is tested and copied a vector at a time: 32 bytes per step with AVX2, 16 with SSE2
  (one-byte strings: load, `movemask`, store; two-byte strings: two loads, test the high 9 bits of each
  unit, `packus` into 16 bytes). This pass also had a NEON branch and a portable 64-bit-word fallback;
  the combined code has neither (see "As combined");
- the characters that are not ASCII are written one at a time, exactly as V8 writes them with
  `kReplaceInvalidUtf8`, which is what `Buffer.from` gives: Latin-1 ≥ 0x80 → 2 bytes, BMP → 2 or 3 bytes,
  a valid surrogate pair → 4 bytes, a lone surrogate → U+FFFD (`EF BF BD`). Until a later fix
  (`portability.md`) a lone surrogate became the 3 bytes of its code unit, which is not UTF-8. The fix
  costs nothing measurable here: 1000 two-byte characters, 2050 → 2052 ns on Node 26 and 2057 → 2056 ns
  on Node 24 (15 rounds).

The pool space check uses the worst case (2 bytes per Latin-1 unit, 3 per UTF-16 unit). When that does not fit
(strings over about 43 k–64 k characters), the view is closed first and the old V8 path runs
(`Utf8LengthV2` + `WriteUtf8V2` into `alloc`), so huge strings behave and cost as before. The view lives only
while we copy out of it; nothing in that window allocates on the V8 heap (the `ValueView` contract).

**Why it is faster.** V8 14's `WriteUtf8V2` walks a two-byte string one character at a time (≈ 2 ns per
character, ASCII included: a 1 kB two-byte JSON string cost 2.1 µs), and its one-byte path falls back to
per-character work as soon as a byte ≥ 0x80 appears. Typical JSON is mostly ASCII even when it contains
non-ASCII text, so copying the ASCII runs 16–32 bytes per instruction removes almost all of the per-character
work; the remaining non-ASCII characters are still cheaper than V8's generic encoder. For short strings
(headers, status) the gain is the fixed overhead: `ValueView` plus an inline loop is cheaper than the
`WriteUtf8V2` call with its capacity / processed bookkeeping (`writeHeader` with two strings: −19 %).

**Benchmark** (7 rounds, ABAB, median [min–max]):

| micro, ns per call (`res.writeStatus(arg)`) | A (base) | B (new) | delta |
| --- | --- | --- | --- |
| `status` `'200 OK'` | 59.06 [58.06–59.86] | 55.55 [55.32–60.23] | −5.9 % |
| `s100` ASCII 100 B | 68.32 [67.45–68.95] | 63.24 [62.56–66.21] | −7.4 % |
| `s1k` ASCII 1 kB | 90.25 [89.30–92.74] | 84.68 [83.57–85.82] | −6.2 % |
| `s10k` ASCII 10 kB | 381.58 [379.15–387.40] | 339.34 [336.50–344.32] | −11.1 % |
| `latmix1k` Latin-1 1 kB | 1422.38 [1415.74–1442.55] | 820.46 [797.32–845.19] | −42.3 % |
| `two1k` two-byte 1 kB, mostly ASCII | 2133.41 [2125.18–2137.03] | 204.23 [201.20–207.12] | −90.4 % |
| `cyr1k` two-byte 1 kB, Cyrillic-heavy | 2881.61 [2830.26–2895.29] | 1368.04 [1362.25–1379.81] | −52.5 % |
| `hdr` `writeHeader(k, v)` | 222.93 [220.98–224.05] | 181.16 [180.58–182.89] | −18.7 % |
| `u8_1k` Uint8Array (unchanged, control) | 45.29 [45.04–47.48] | 46.59 [46.27–49.09] | +2.9 % (overlapping ranges: noise) |

| end-to-end, 5 headers + body | A req/s | B req/s | delta | A user ns/req | B user ns/req | delta |
| --- | --- | --- | --- | --- | --- | --- |
| `apitwo` two-byte 1 kB JSON | 76396 [69861–77813] | 89118 [81551–94872] | **+16.7 %** | 6617 [6087–7231] | 4709 [4552–5410] | **−28.8 %** |
| `api1k` ASCII 1 kB JSON | 95977 [87035–97618] | 94861 [87805–97101] | −1.2 % (noise) | 4392 [4153–4815] | 4708 [4351–4810] | noise |
| `api10k` ASCII 10 kB JSON | 66303 [63665–73175] | 66806 [61456–71548] | +0.8 % (noise) | 5948 [5194–6370] | 5555 [5105–6834] | noise |
| `apibin` 1 kB Buffer (unchanged path) | 95324 [86584–99381] | 90893 [86001–96316] | −4.6 % (noise) | 4380 [4251–4689] | 4415 [4128–4728] | noise |

End-to-end, a response whose strings are ASCII saves 5–40 ns of ~10 µs per request: within the noise of the
socket path. A response with any non-Latin-1 character in its JSON (Cyrillic, CJK, emoji, typographic quotes…)
gets the large win.

**Correctness.**

- `runtests all` equals the baseline (node PASS 130 lines "All ESM tests passed"; bun PASS 82 lines "All
  engine tests passed"; cpp FAIL (exit 2) 8495 lines "make: Leaving directory …/uWebSockets/tests", as on the
  base).
- Raw-socket differential, base addon vs new addon, two servers on the same deterministic inputs, raw TCP
  client, responses compared byte for byte (only uWS's `Date:` line normalised):
  - 16 000 randomized responses (780 MB): random status text, 0–8 headers with random keys and values,
    `end` / `tryEnd` / `write`×N + `end` / `cork` from `setImmediate`, bodies of 0–12 k characters and 2 %
    of 100 k–250 k (the pool-overflow path), strings drawn from ASCII, Latin-1, full one-byte with
    controls, Cyrillic mix, any BMP width with surrogate pairs, lone and reversed surrogates, any code unit;
    flat, cons and sliced representations; Uint8Array / ArrayBuffer / DataView / SharedArrayBuffer
    arguments. **16 000 / 16 000 identical.**
  - 3 569 edge cases: lengths 0–70 (all vector-block boundaries) with 0x7F, 0x80, 0xE9, 0xFF, 0x100, 0x7FF,
    0x800, 0xFFFF and each surrogate edge at the start, middle and end; an emoji pair straddling every
    16-unit boundary; runs of `é`, `Ж`, `😀`, reversed pairs, `a\uD800`; every code unit 0–0xFFFF in 512-unit
    strings; all 256 Latin-1 bytes (×1 and ×300); the pool limits (65 535 / 65 536 / 65 537 ASCII,
    43 690 / 43 691 `Ж`, 32 767 / 65 536 `é`). **3 569 / 3 569 identical.**

## Kept 2 — per-call lookups: inline response validity check, one TLS lookup per string

**What changed.** `src/Utilities.h`:

1. `getInternalPointer` / `setInternalPointer` are now `static inline` (both V8 branches).
2. `NativeString`: the thread-local pool is reached through `threadPool()`, a constant-initialized
   `thread_local Pool *` that is set on first use to a function-local `thread_local Pool` (which still frees
   the buffer at thread exit), instead of the `inline static thread_local Pool` itself.

**How it works / why it is faster.** Read from the disassembly of an unstripped release build:

1. Every response method starts with `getInternalPointer(args.This())` (the "res still valid" check), and
   `end`/`close`/`tryEnd` also call `setInternalPointer`. They were ordinary external functions defined in a
   header. In a `-fPIC` shared object an external function may be interposed by another library, so gcc
   neither inlines it nor calls it directly: each call went through the PLT
   (`call getInternalPointer@plt`), while the V8 accessor it wraps is `V8_INLINE` (a type check and a load).
   `static inline` gives internal linkage: the check is now a few inline instructions. The same helpers
   are used by the request, app and WebSocket wrappers; they get the same inlining with no change to their
   code.
2. A `thread_local` object with a constructor (the pool holds a `std::vector`) is reached through its TLS init
   function on every access (`call TLS init function for NativeString<true>::threadPool@plt`, which checks a
   guard), plus `__tls_get_addr` calls. A trivially-initialized pointer needs no init function: one
   `__tls_get_addr` and a null test per string.

**Benchmark** (before = build with Kept 1, after = Kept 1 + 2; 7 rounds ABAB, median [min–max]):

| micro, ns per call | before | after | delta |
| --- | --- | --- | --- |
| `writeStatus('200 OK')` | 55.57 [55.39–57.25] | 49.38 [49.04–49.66] | −11.1 % |
| `writeHeader(k, v)` | 181.75 [180.21–185.82] | 167.20 [165.05–170.57] | −8.0 % |
| `writeStatus(Uint8Array 1 kB)` (only 1.) | 46.39 [46.10–48.32] | 44.94 [44.75–45.73] | −3.1 % |
| `writeStatus(ASCII 1 kB)` | 83.18 [82.50–85.88] | 81.17 [79.98–91.01] | −2.4 % (noise) |

| end-to-end, 5 headers + body | before req/s | after req/s | delta | before user ns/req | after user ns/req |
| --- | --- | --- | --- | --- | --- |
| `api1k` ASCII 1 kB JSON | 94952 [84875–96798] | 96251 [81015–97726] | +1.4 % (noise) | 4340 [4069–4784] | 4168 [3773–4772] (−4.0 %, noise) |
| `apibin` 1 kB Buffer | 92872 [83790–94929] | 94804 [93101–96014] | +2.1 % (noise) | 4339 [4051–4815] | 4263 [4026–4499] (noise) |

About 6 ns saved per response method call, ~40 ns per typical response: real, but inside the end-to-end
noise.

**Correctness.** No behaviour involved (linkage and how a pointer is reached). `runtests all` equals the
baseline (same three lines as above). Raw-socket differential base vs new: 10 000 further randomized responses
(ids 20000–29999, 512 MB) and the 3 569 edge cases, all identical.

## Kept 3 — `ArrayBuffer_NewCopy`: no zero fill, no `shared_ptr` round trip

**What changed.** `src/Utilities.h`, `ArrayBuffer_NewCopy`, used by `res.getRemoteAddress`,
`getRemoteAddressAsText`, `getProxiedRemoteAddress(AsText)` (and, unchanged in their code, the WebSocket
`getRemoteAddress*` and `getParts`). On V8 ≥ 13 the buffer is created with
`BackingStoreInitializationMode::kUninitialized`, and the bytes are copied to `ab->Data()` instead of
`ab->GetBackingStore()->Data()`; the copy is skipped for length 0.

**Why it is faster.** `ArrayBuffer::New(isolate, length)` zero-fills the new memory (the Node allocator's
`calloc` path), which the copy then overwrites entirely. `GetBackingStore()` makes a `std::shared_ptr` to the
backing store only to read its data pointer: an out-of-line call plus an atomic increment and decrement of the
reference count. `ArrayBuffer::Data()` reads the pointer directly. (uWS keeps the remote address in userspace,
`UWS_REMOTE_ADDRESS_USERSPACE`, so this helper was most of `getRemoteAddress`'s cost; the rest is V8 creating the
ArrayBuffer.)

**Benchmark** (before = Kept 1 + 2, after = + Kept 3; 7 rounds ABAB, median [min–max]; micro loop is
`res[meth]()` 200× per request, result consumed):

| | before | after | delta |
| --- | --- | --- | --- |
| micro `res.getRemoteAddress()` ns/call | 386.96 [385.01–425.59] | 320.28 [317.89–361.98] | −17.2 % |
| micro `res.getRemoteAddressAsText()` ns/call | 1100.01 [1098.72–1104.42] | 1041.31 [1038.12–1087.48] | −5.3 % |
| end-to-end `apiaddr` (API response + `writeHeader('X-Client', res.getRemoteAddress())`) req/s | 77316 [74206–79937] | 79846 [77088–81183] | +3.3 % (overlapping ranges: noise) |
| same, user ns/req | 5653 [5409–6126] | 5499 [5159–6071] | −2.7 % (noise) |

`getRemoteAddressAsText` is dominated by uWS's `snprintf` formatting (submodule, not changed).

**Correctness.** `runtests all` equals the baseline. Differential base vs new with the server now also writing
`getRemoteAddress()`, `getRemoteAddressAsText()`, `getProxiedRemoteAddress()` (empty: the length-0 path),
`getProxiedRemoteAddressAsText()` and a mutated copy of `getRemoteAddress()` (proves the result is a fresh,
independent buffer) as headers: 8 000 randomized responses (ids 40000–47999, 398 MB) and the 3 569 edge cases,
all identical.

## Kept 4 — branch and call elimination: two-byte text blocks, `cork`'s context

**What changed.** (Part 1 is not in the combined code: after Kept 5 it measured slower, see "As combined".)

1. `src/Utilities.h`, `NativeString::toUtf8` (two-byte strings only): after an ASCII run, a block of 16 units
   whose OR is below 0x800 (all ASCII or 2-byte UTF-8: Latin, Cyrillic, Greek, Hebrew, Arabic… mixed with
   ASCII) is written without a branch per character:
   `d[0] = c < 0x80 ? c : 0xC0 | c >> 6; d[1] = 0x80 | (c & 0x3F); d += 1 + (c >= 0x80);`
   (the second byte of an ASCII character is overwritten by the next one; the worst-case pool bound of 3 bytes
   per unit leaves room for it). Other blocks take the per-character path as before.
2. `src/HttpResponseWrapper.h`, `res_cork`: the callback is called with one `isolate->GetCurrentContext()`
   instead of two (same context, same receiver `context->Global()`).

**Why it is faster.** 1. In natural-language text ASCII (spaces, punctuation, JSON syntax) and 2-byte letters
alternate at word boundaries, which the branch predictor cannot learn: the per-character `if` mispredicts about
once per word (~15 cycles on Haswell). The select compiles to `cmov`/arithmetic and the store of 2 bytes is
unconditional, so the loop has no data-dependent branch. For Latin-1 strings the same block path measured
+42 % on the sparse-accent case (`latmix1k`), so it is used for two-byte strings only.
2. `GetCurrentContext()` is an out-of-line V8 call that also creates a handle; once is enough.

**Benchmark** (before = Kept 1–3, after = + Kept 4; ABAB, median [min–max]):

| micro, ns per call | rounds | before | after | delta |
| --- | --- | --- | --- | --- |
| `cyr1k` two-byte, Cyrillic-heavy 1 kB | 7 | 1341.31 [1337.04–1343.84] | 1117.67 [1115.74–1125.39] | −16.7 % |
| `twomix1k` two-byte, sparse accents + 1 emoji | 7 | 967.55 [953.50–973.37] | 874.69 [870.70–876.94] | −9.6 % |
| `latmix1k` Latin-1 (path unchanged) | 7 | 785.73 [768.01–801.23] | 779.77 [769.35–787.18] | −0.8 % (noise) |
| `two1k` two-byte, ASCII + emoji tail | 9 | 196.14 [194.70–213.01] | 212.32 [198.54–221.32] | **+8.2 %** (regression, see below) |
| `res.cork(f)` (already corked: calls f) | 9 | 106.15 [104.44–108.55] | 98.90 [97.78–109.63] | −6.8 % (B faster in 8 of 9 pairs) |

| end-to-end | before req/s | after req/s | delta | before user ns/req | after user ns/req |
| --- | --- | --- | --- | --- | --- |
| `apicyr` 5 headers + Cyrillic 1 kB JSON | 80669 [78445–81898] | 79323 [76967–82802] | −1.7 % (noise) | 5267 [4859–5760] | 5492 [5087–6009] (noise) |
| `apicork` `setImmediate` → `res.cork(…)` API response | 93201 [91723–96922] | 96463 [88537–97581] | +3.5 % (noise) | 4619 [4428–4943] | 4631 [4299–4937] (noise) |

Trade-off: a two-byte string whose only non-ASCII characters are 3/4-byte ones (emoji, CJK) pays the failed
16-unit test: +16 ns on `two1k`, against −224 ns on Cyrillic text and −93 ns on sparse accents. End-to-end the
effect (≈ 0.2 µs of ≈ 12 µs per request) is inside the noise.

**Correctness.** `runtests all` equals the baseline. Differential base vs new: 10 000 randomized responses
(ids 60000–69999, 475 MB; the generator includes Cyrillic-mix and any-width strings) and the 3 569 edge cases
(0x7F/0x80/0x7FF/0x800 at every position of lengths 0–70, runs of `Ж`), all identical.

## Kept 5 — exact ASCII runs: resume vector copying right after a non-ASCII character

**What changed.** `src/Utilities.h`, `NativeString::asciiRun` (both overloads) and `toUtf8`.

- `asciiRun` now returns the exact length of the leading ASCII run (before: a multiple of the block size).
  One-byte strings: each 32/16-byte vector is stored first, then tested; on a non-ASCII byte the run length
  is `i + countr_zero(movemask)`. Two-byte strings: the same store-then-test; the exit is finished by the
  scalar tail loop (packing the two halves' masks for the exact position measured 14 % slower on sparse
  accents). Both end with a scalar loop that copies ASCII up to the first other unit.
- `toUtf8` then encodes only the non-ASCII characters up to the next ASCII one (`do … while (src[i] >= 0x80)`)
  and goes back to `asciiRun`; before, it ran the per-character loop over a whole block of 16 after any
  non-ASCII character. The two-byte 16-unit block path of Kept 4 is unchanged (removed later, see "As
  combined").
- The NEON branches are now guarded by `__aarch64__ || _M_ARM64` (`vmaxvq_*` is AArch64-only; 32-bit ARM
  with NEON takes the portable 64-bit-word fallback). Both are left out of the combined code.

**How it works / why it is faster.** Text with a few accented characters (`Zürich`, `café`, names) has a
non-ASCII byte every few dozen bytes. Before, each of them cost a 16-character trip through the branchy scalar
loop, with a mispredicted branch for the non-ASCII byte in it. Now it costs one vector step, a bit scan and
one 2-byte store, and vector copying resumes at the next byte (unaligned loads cost the same on Haswell and
later). Storing before testing takes the store off the dependency on the test, which also speeds up pure
ASCII (−19.5 % at 10 kB). What the whole-vector store writes past the run is overwritten by what follows; the
pool space check reserves 2 bytes per Latin-1 and 3 per UTF-16 unit, which always leaves room for it (checked
below).

**Benchmark** (before = Kept 1–4, after = + Kept 5; 7 rounds ABAB, median [min–max]):

| micro, ns per call | before | after | delta |
| --- | --- | --- | --- |
| `latmix1k` Latin-1, accents throughout | 781.76 [772.23–796.54] | 503.95 [502.36–504.87] | −35.5 % |
| `s10k` ASCII 10 kB | 326.62 [325.66–330.12] | 262.92 [261.81–264.61] | −19.5 % |
| `cyr1k` two-byte, Cyrillic-heavy | 1127.06 [1124.38–1128.04] | 975.47 [973.29–977.90] | −13.5 % |
| `s1k` ASCII 1 kB | 77.28 [76.68–77.72] | 73.45 [71.34–73.77] | −5.0 % |
| `hdr` `writeHeader(k, v)` | 167.74 [166.63–171.79] | 161.93 [160.32–170.17] | −3.5 % |
| `twomix1k` two-byte, sparse accents | 864.79 [864.08–868.13] | 840.48 [839.61–849.43] | −2.8 % |
| `two1k` two-byte, ASCII + emoji tail | 197.81 [197.57–199.24] | 194.76 [190.56–198.61] | −1.5 % (noise) |
| `lat1k` Latin-1, accents only at the end | 111.80 [110.97–119.65] | 111.93 [110.17–112.78] | 0 % |

| end-to-end, 5 headers + body | before req/s | after req/s | delta | before user ns/req | after user ns/req |
| --- | --- | --- | --- | --- | --- |
| `apilatmix` Latin-1 1 kB JSON | 84587 [81129–93104] | 93164 [86333–96108] | +10.1 % (ranges overlap) | 4925 [4445–5309] | 4549 [4188–4921] (−7.6 %) |
| `api10k` ASCII 10 kB JSON | 72900 [71152–76059] | 68728 [62978–74829] | −5.7 % (noise, wide B range) | 5534 [5275–5751] | 5583 [4951–6603] (noise) |
| `apicyr` Cyrillic 1 kB JSON | 81877 [79642–83840] | 79963 [77572–88691] | −2.3 % (noise) | 5204 [4628–5469] | 5237 [4781–5842] (noise) |

The micro savings are 0.06–0.28 µs per response against ≈ 11–14 µs per request end-to-end; only the
Latin-1 case shows a likely end-to-end gain, the others are inside the run-to-run spread.

**Correctness.**

- `runtests all` equals the baseline.
- Raw-socket differential base vs new: 16 000 randomized responses (ids 80000–95999, 789 MB) and the 3 569
  edge cases, all identical (edge cases re-run after the final rebuild: identical).
- The encoder alone, extracted from `Utilities.h` and compiled three ways: AVX2 + SSE2
  (`-march=x86-64-v3`, what ships), SSE2 only (`-march=x86-64-v2`), and the portable fallback
  (`-U__SSE2__ -U__AVX2__`). Each against a straightforward reference encoder with V8's rules on 600 000
  random strings (0–2000 units: ASCII, sparse/dense Latin-1, Cyrillic mix, lone/paired surrogates, any unit),
  checking the bytes and that nothing is written past 2n (Latin-1) / 3n (UTF-16): 0 mismatches for each
  build. The AArch64 NEON branch could not be compiled here (no cross compiler on the machine); it uses only
  standard ACLE intrinsics (`vld1q_u8/u16`, `vmaxvq_u8/u16`, `vorrq_u16`, `vmovn_u16`, `vcombine_u8`,
  `vst1q_u8`) and the same tail logic as the fallback.

## Tried and rejected

- Pass 1, first version: scalar helpers (`high += src[i] >> 7` count, then 8-byte SWAR blocks). gcc does not
  vectorize the widening count and the `char *` stores alias the source, so it ran ≈ 1 cycle per byte:
  `s1k` 90 → 327 ns, `s10k` 384 → 2601 ns (+578 %), while `two1k` improved 2131 → 529 ns. Replaced by the
  explicit SIMD runs above. A separate scan pass followed by `memcpy` was also slower than V8 for 10 kB ASCII
  (537 ns standalone vs V8's ≈ 340 ns); fusing the scan into the copy fixed it.
- Pass 1, standalone: branchless encoding of the 1–2 byte range for all strings: Cyrillic −20 % but Latin-1
  mix +15 %. In the addon (pass 4) the same for Latin-1 strings measured `latmix1k` 783 → 1109 ns (+42 %),
  so Kept 4 uses it for two-byte strings only.
- Pass 1, V8 13 (Node 24): the `ValueView` path would compile there too, but V8 13's lone-surrogate output
  could not be verified on this machine (only Node 26 is installed), so Node 22/24 keep the old code.
  (As combined: verified and enabled on Node 24, see "As combined".)
- Zero-copy string arguments (handing the `ValueView` pointer itself to uWS instead of copying into the pool):
  rejected without building. The view forbids any V8 heap allocation while it lives; `writeHeader` opens two
  views, and the second one may flatten (allocate) and move the first string. Copying out of the view is
  safe, and for a 10 kB ASCII body the copy is ~0.1 µs.
- V8 Fast API calls (`CFunction`) for `writeHeader` / `writeStatus` / `end`: not possible without an API
  change, because they return `this` for chaining and fast calls can only return primitives.
- `getHttpResponse` stays out of line (gcc does not inline it because of the throwing path); not pursued, the
  saving is a direct call, ~1 ns.
- Pass 3, `onData` / `onDataV2` chunk path: per chunk it creates a `BackingStore` over the receive buffer, a
  `shared_ptr` control block, an `ArrayBuffer`, then calls through `node::MakeCallback` and detaches. The
  `MakeCallback` (async context, tick queue) dominates and is required semantics; the ArrayBuffer must be new
  per chunk (it is detached after the call, which user code can observe). No allocation could be removed
  without changing the API, so nothing was changed there.
- Pass 3, end-to-end note: one `getRemoteAddress()` per request costs far more end-to-end (≈ 2.4 µs: `apiaddr`
  ≈ 12.9 µs vs `api1k` ≈ 10.5 µs per request) than its 0.32 µs micro cost: the V8 work of creating and later
  sweeping one ArrayBuffer per request. Returning anything other than a fresh ArrayBuffer would change the API.
- Pass 4, `cork`: the rest of its ≈ 100 ns is V8's `Function::Call` into the callback; calling with
  `undefined` as receiver would be cheaper but changes `this` for strict-mode callbacks, so only the
  duplicate `GetCurrentContext()` was removed.
- Pass 5, exact run end for two-byte strings via the two halves' masks (`packs` + `movemask` + bit scan, on
  every block): `twomix1k` +14.5 %, `two1k` +9.4 %; computing it only on the exit block still left `twomix1k`
  +14.5 %. Finishing the two-byte run with the scalar tail loop instead measured −2.8 % / −2.5 %: kept that.
- Pipelined end-to-end runs (`http_load_test 4 … 16`) with 10 kB responses: the load generator produced no
  complete samples; not used.

## As combined

The combined code (`combined-addon.md`) keeps Kept 1, 2, 3, part 2 of Kept 4 (`cork`) and Kept 5, with three
differences from the passes above:

- **Also on V8 13, x86-64 only.** The encoder is compiled where `String::ValueView` exists and the vector
  code is written: V8 13 and 14 (Node 24 and 26) on x86-64, macro `NATIVE_STRING_ENCODER` in
  `src/Utilities.h`. On Node 24 the differential check of `combined-addon.md` covers it (lone surrogates
  included: the same bytes as V8 13's `WriteUtf8`; since the fix in `portability.md` both write U+FFFD
  for them, V8 with `REPLACE_INVALID_UTF8`), and it measured faster than V8 13's own path on every
  input but dense Latin-1 (Node 24, 9 rounds, ns, V8's path → encoder): `s10k` 582.2 → 298.9, `two1k`
  1205.4 → 203.4, `cyr1k` 1483.8 → 852.3, `latmix1k` 915.6 → 555.0, `fr1k` 961.3 → 315.7.
- **No NEON branch, no portable fallback.** Neither can be run here (no arm64 machine or emulator). Other
  targets keep V8's path, as the base does. `src/addon.cpp` compiles for arm64 against the Node 22, 24
  and 26 headers (`zig c++ -target aarch64-linux-gnu`, clang 18).
- **No two-byte 16-unit block (Kept 4, part 1).** After Kept 5 the per-character path is short, and the block
  test costs more than it saves on every two-byte input (Node 26, 9 rounds, ns, with → without the block):
  gcc `cyr1k` 1165.6 → 856.9, `cjk1k` 946.5 → 780.0, `emoji1k` 746.2 → 573.7, `prose1k` 1719.4 → 1662.9,
  `two1k` 204.4 → 202.5 (noise); clang `cyr1k` 1621.5 → 1014.8, `cjk1k` 919.3 → 841.6, `emoji1k`
  690.6 → 588.3. Without it the slowdown that Kept 4 accepted for two-byte strings whose only non-ASCII
  characters are emoji or CJK is gone: against the base `two1k` is −93 %/−92 %, `emoji1k` −79 %/−78 %,
  `cjk1k` −77 %/−76 % (gcc/clang).

Base against the combined code: thread CPU ns per call, 9 rounds interleaved, median "base → combined (Δ)"
(min–max of every cell in `combined-addon.md`). End to end: server CPU time and user-space instructions
per request, 7 rounds interleaved, 16 connections × 16 pipelined requests. Node 26.15 / 24.23 / 22.23;
gcc 14.2 and clang 18.1, `-O3 -flto -march=x86-64-v3`. New inputs: `fr1k` French prose in a one-byte string, `latdense1k`
`'café '` × 200 (every fifth character accented, periodic), `cjk1k` / `emoji1k` JSON with CJK names /
emoji, `prose1k` Russian prose.

| | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
|---|---|---|---|---|
| `writeStatus(status)` | 59.31 → 47.00 (−21 %) | 54.02 → 44.18 (−18 %) | 60.04 → 47.79 (−20 %) | 57.42 → 51.27 (−11 %) |
| `writeStatus(s100)` | 76.97 → 50.28 (−35 %) | 73.85 → 45.16 (−39 %) | 63.19 → 48.59 (−23 %) | 67.14 → 60.20 (−10 %) |
| `writeStatus(s1k)` | 101.7 → 73.90 (−27 %) | 108.1 → 72.38 (−33 %) | 126.0 → 74.03 (−41 %) | 117.3 → 118.1 (+0.7 %) |
| `writeStatus(s10k)` | 377.1 → 301.8 (−20 %) | 375.9 → 281.8 (−25 %) | 575.0 → 297.9 (−48 %) | 583.0 → 569.8 (−2.3 %) |
| `writeStatus(latmix1k)` | 1429.7 → 541.7 (−62 %) | 1434.7 → 541.8 (−62 %) | 926.1 → 555.1 (−40 %) | 913.2 → 897.2 (−1.8 %) |
| `writeStatus(fr1k)` | 1397.8 → 324.5 (−77 %) | 1394.6 → 291.7 (−79 %) | 930.5 → 312.7 (−66 %) | 936.2 → 925.9 (−1.1 %) |
| `writeStatus(latdense1k)` | 1479.8 → 1503.4 (+1.6 %) | 1534.8 → 1588.8 (+3.5 %) | 764.1 → 1437.1 (+88 %) | 869.6 → 872.8 (+0.4 %) |
| `writeStatus(two1k)` | 2710.0 → 204.2 (−93 %) | 2637.6 → 212.6 (−92 %) | 1216.4 → 204.9 (−83 %) | 1367.5 → 1305.5 (−4.5 %) |
| `writeStatus(cyr1k)` | 2958.2 → 826.5 (−72 %) | 2862.3 → 1050.0 (−63 %) | 1507.3 → 852.7 (−43 %) | 1411.0 → 1343.8 (−4.8 %) |
| `writeStatus(cjk1k)` | 3377.3 → 774.9 (−77 %) | 3375.5 → 811.2 (−76 %) | 1760.1 → 777.2 (−56 %) | 1497.4 → 1501.7 (+0.3 %) |
| `writeStatus(emoji1k)` | 2719.4 → 571.1 (−79 %) | 2701.0 → 587.8 (−78 %) | 1412.2 → 574.3 (−59 %) | 1332.9 → 1344.7 (+0.9 %) |
| `writeStatus(prose1k)` | 3006.7 → 1655.1 (−45 %) | 3008.2 → 2201.0 (−27 %) | 1783.8 → 1609.6 (−9.8 %) | 1868.7 → 1843.6 (−1.3 %) |
| `writeStatus(u8_1k)` | 44.81 → 44.24 (−1.3 %) | 38.67 → 38.26 (−1.1 %) | 47.65 → 46.07 (−3.3 %) | 56.77 → 48.37 (−15 %) |
| `getRemoteAddress` | 391.3 → 337.0 (−14 %) | 392.9 → 331.5 (−16 %) | 396.5 → 323.7 (−18 %) | 347.8 → 315.2 (−9.4 %) |
| `cork(f)` | 104.7 → 98.54 (−5.9 %) | 98.20 → 93.04 (−5.3 %) | 118.4 → 112.9 (−4.6 %) | 122.1 → 112.1 (−8.2 %) |

End to end, a JSON response (`JSON.stringify` per request of 8 records with French, German, Portuguese,
Russian, Chinese, Danish and Greek text, a two-byte string):

| | Node 26 gcc | Node 26 clang | Node 24 gcc | Node 22 gcc |
|---|---|---|---|---|
| json-pipelined, req/s | 137.9k → 186.2k (+35 %) | 142.1k → 190.8k (+34 %) | 116.1k → 124.4k (+7.1 %) | 121.7k → 124.8k (+2.6 %) |
| json-pipelined, server CPU ns/req | 7173 → 5335 (−26 %) | 6992 → 5206 (−26 %) | 8600 → 8024 (−6.7 %) | 8260 → 8014 (−3.0 %) |
| json-pipelined, instructions/req | 46034 → 27616 (−40 %) | 45462 → 27550 (−39 %) | 48977 → 43858 (−11 %) | 49248 → 48706 (−1.1 %) |

Node 22 has no encoder: its gains are Kept 2, 3 and `cork`. **Known cost, Node 24 only: dense Latin-1.**
V8 13's `WriteUtf8` writes a one-byte string at about 0.8 ns per character whatever it contains; the
encoder is faster when accented characters are sparse (`fr1k` −66 %, `latmix1k` −40 %) and slower when
they are dense: `latdense1k` +88 % (764 → 1437 ns), break-even near 15 % non-ASCII characters. On Node 26
V8's path is slow for every non-ASCII string and the encoder never loses (`latdense1k` +1.6 % / +3.5 %,
inside the spread).

