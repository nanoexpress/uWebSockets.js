# cpp-query-params — query-string lookup (`uWebSockets/src/QueryParser.h`)

Area: `getDecodedQueryValue` (what `HttpRequest::getQuery(key)`, the addon's `req.getQuery(key)` and the
`DeclarativeResponse.writeQueryValue` opcode call) and the `HttpRequest` URL/parameter accessors.

## Summary

| pass | kind | result | headline (micro, ns per request, base → new) |
| --- | --- | --- | --- |
| 1 | SIMD block scan for statement starts | kept | 30-pair query, absent key 337 → 117 (−65%) |
| 2 | decode only when needed + hex table (branch/pass elimination) | kept | 300-byte value 621 → 83 (−87%); 3 keys on a 3-pair query 110 → 66 |
| 3 | no libc calls on the scan path (inline word compare) | kept | vs pass 2: p30_absent −23%, p10_last −31%; cumulative end-to-end C++ server +8.9% req/s, −15.4% CPU/request |
| 4 | `getParameter(name)`: linear scan of small maps | kept | 2 route parameters 21.4 → 12.8 ns/lookup (−40%); end-to-end within noise |
| 5 | caching of statement positions | dropped | slower than the direct scan (+29…+69%) |

Final state vs base (pass-3 table): every scenario is faster, −24% (escaped values) to −84% (long values / long queries).

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, AVX2/BMI2), 2.3 GHz base / 3.8 GHz turbo, shared machine, Linux 6.12,
  g++ 14.2, Node 26.15.
- Every timing ran on two reserved physical cores (`taskset -c` pinned server and client), base and new
  interleaved in the same run.
- **Micro-benchmark**: standalone C++, `g++ -O3 -march=x86-64-v3 -std=c++20` (same `-march` as the release
  addon). The base function is the untouched `QueryParser.h` copied into `namespace uWSbase`; the new one is
  the header of this change. Each sample = 4000 "requests": copy the raw query into a buffer (it is decoded in
  place, so every request starts from a fresh buffer, as on the wire), then look up the scenario's keys; the
  results are summed into a sink (no dead-code elimination). 151 interleaved rounds (base, new, base, new…)
  after one warm-up round; ns per request, median and min–max (the max values are scheduler preemptions on
  the shared machine; the medians are stable run to run).

  ```cpp
  for (int r = -1; r < rounds; r++) for (int f = 0; f < 2; f++) {       // f: 0 = base, 1 = new
      auto t0 = steady_clock::now();
      for (int i = 0; i < 4000; i++) {
          memcpy(buf, q.data(), q.size()); asm volatile("" :: "r"(buf) : "memory");
          for (auto &k : keys) { auto v = fns[f](k, {buf, q.size()}); sink += v.length() + (uintptr_t) v.data(); }
      }
      if (r >= 0) res[f].push_back(duration<double, std::nano>(steady_clock::now() - t0).count() / 4000);
  }
  ```

  Scenarios (`q10` = `?param0=value0&…&param9=value333`, `q30` = 30 pairs `utm_source0=v0&utm_medium1=v1234567&…&q29=v35802443`):

  | scenario | query | keys looked up |
  | --- | --- | --- |
  | tiny2_hit | `?id=42&lang=en` | lang |
  | short3_hit | `?page=2&limit=20&sort=name` | limit |
  | short3_all3 | same | page, limit, sort |
  | p10_last / p10_3keys / p10_absent | q10 (151 B) | param9 / param2, param5, param8 / missing |
  | p30_last / p30_absent / p30_prefixhit | q30 (446 B) | q29 / token / utm_source20 (prefix `utm_source0` exists) |
  | enc_hit | `?q=hello%20world+foo%2Fbar&lang=en` | q, lang |

- **End-to-end**: Node with the base addon and the new one (release builds), server pinned
  to one core, a pipelined epoll load generator on the other (32 connections × 16 pipelined requests, 1 s
  warm-up, 3 s measured), fresh server process per sample, 11 interleaved rounds. Request:
  `GET /q?utm_source=newsletter&utm_medium=email&utm_campaign=winter_sale&id=12345&session=abcdef0123456789&lang=en&page=3&sort=price_desc&filter=color%3Ared&ref=home`.
  Two servers:
  - `decl`: `app.get('/q', new uWS.DeclarativeResponse().writeQueryValue('utm_source').writeQueryValue('page').writeQueryValue('sort').writeQueryValue('missing').end(''))` — the whole request stays in C++.
  - `js`: `app.get('/q', (res, req) => { const a = req.getQuery('utm_source'), b = req.getQuery('page'), c = req.getQuery('sort'), d = req.getQuery('missing'); res.end(...) })`.

  User CPU ns/request = server `utime` delta (from `/proc/<pid>/stat`) / responses.
- **Correctness**: `runtests all` before any edit (baseline) and after every kept change; plus a differential
  fuzz of base vs new (below).

Test baseline (untouched base) and after every kept change, identical:

```
node: PASS   130 lines   last: All ESM tests passed
bun: PASS   82 lines   last: All engine tests passed
cpp: FAIL (exit 2)   8495 lines   last: make: Leaving directory '…/uWebSockets/tests'
```

(`cpp` already fails the same way on the untouched base.)

### Differential fuzz (base vs new)

Each case builds a query (random bytes from `a b c k & = % + 0 4 1 F f g Z \0 space ? \xff \x80 2 e`, with or
without a leading `?`, up to 400 bytes; or structured `k=v&…` with up to 35 pairs, empty keys and values,
valueless keys, `&&`, duplicate keys, keys that are prefixes/extensions of other keys, malformed and
truncated `%` escapes, embedded NUL), copies it into two exactly-sized heap buffers and runs 1–5 lookups on
the same buffers in sequence (so later lookups see the in-place decoding of earlier ones, including
`%26` turning into a new `&` and inserted NULs). After every lookup it compares: the kind of result
(nullptr / valueless marker / pointer into the buffer and its offset), the length, and the whole buffer
byte for byte.

## Kept optimizations

### 1. Block scan for statement starts (SIMD) instead of one `memchr` per statement

**What changed**: `uWebSockets/src/QueryParser.h`, `getDecodedQueryValue` (split into
`matchQueryStatement` and `decodeQueryValue`; the decoding loop itself is unchanged).

**How it works**: a key can only match a statement that starts at offset 1 (after `?`) or right after an
`&` (at offset ≥ 1, as before) and whose first byte is `key[0]`. The base walked the query statement by
statement: one `find('&')` (a `memchr` call) per statement, plus a `find('=')` on first-byte hits. The new
code checks offset 1, then scans the rest in 32-byte AVX2 blocks (16-byte SSE2 blocks for 17–32-byte queries
or builds without AVX2) computing `cmpeq(data[p], key[0]) & cmpeq(data[p-1], '&')` for 32 positions at once;
only the set bits of the mask are verified (`memcmp` of the key, then the byte after it must be end, `&`
or `=`). The final block overlaps the previous one (loads end exactly at the query end, already-scanned
lanes are masked off), so nothing is read outside the query. Queries under 17 bytes, non-x86 targets
(no `__SSE2__`, e.g. arm64) and builds with `-DUWS_NO_SIMD` (the one switch for all vector code of the combined
tree) jump from `&` to `&` with `memchr`, comparing only statement starts.
A key containing `&` or `=` can never equal a statement key (statements are split on `&`, the key ends at
the first `=`), so such keys return "not found" up front — this keeps the key-centric verification exact.

**Why it is faster**: the base paid a libc `memchr` call (call, setup, alignment handling) for every
statement before the match, i.e. ~10 ns per pair, and lookups of absent keys walked all pairs. The block
scan touches 32 bytes in ~6 instructions with no calls and one predictable loop branch; a 150-byte query is
5 blocks. Candidates are rare (the byte must equal `key[0]` *and* follow an `&`), so the verify path almost
never runs for non-matching statements.

**Micro-benchmark** (ns per request, 151 rounds):

| scenario | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| tiny2_hit | 35.13 [35.06–3043] | 29.76 [29.65–3048] | −15.3% |
| short3_hit | 50.92 [37.27–1065] | 47.40 [29.62–1057] | −6.9% |
| short3_all3 | 142.48 [98.35–2154] | 132.11 [71.87–2158] | −7.3% |
| p10_last | 285.51 [155.40–2300] | 177.26 [92.40–2186] | −37.9% |
| p10_3keys | 550.04 [290.47–2560] | 354.55 [187.53–2356] | −35.5% |
| p10_absent | 118.26 [110.92–3067] | 54.78 [27.33–1331] | −53.7% |
| p30_last | 385.80 [335.39–3393] | 178.49 [97.73–2188] | −53.7% |
| p30_absent | 337.26 [313.51–2343] | 117.37 [73.51–1705] | −65.2% |
| p30_prefixhit | 289.07 [245.95–2335] | 126.30 [105.39–2140] | −56.3% |
| enc_hit | 84.91 [79.25–2129] | 78.78 [74.00–2087] | −7.2% |

**End-to-end** (11 interleaved rounds):

| server | base req/s median [min–max] | new req/s median [min–max] | delta | user CPU ns/req base → new (median) |
| --- | --- | --- | --- | --- |
| decl (C++ only) | 169 811 [151 024–197 881] | 181 412 [163 973–198 750] | +6.8% | 1462 → 1368 (−6.4%; lower in 10 of 11 paired rounds) |
| js (4 × `req.getQuery`) | 85 512 [78 119–89 209] | 87 661 [76 999–91 280] | +2.5% | 4312 → 4206 (−2.5%) |

Both end-to-end deltas are inside the run-to-run min–max spread of this shared machine: the `decl`
median and the paired CPU/request numbers point the same way, the `js` server is within noise (the V8 call
and string creation dominate).

**Correctness**: `runtests all` = baseline. Differential fuzz: 3.0 M lookups under ASan+UBSan for each of the
three code paths (AVX2, SSE2-only via `-U__AVX2__`, scalar/`memchr` via `-U__AVX2__ -U__SSE2__`) and 15 M
lookups at `-O3`: 0 mismatches (≈10% of lookups return a value inside the buffer, the rest absent/valueless/empty).

### 2. Decode only when needed, with a table for the hex digits

**What changed**: `uWebSockets/src/QueryParser.h`, `matchQueryStatement` and `decodeQueryValue`, new
`queryHexTable`.

**How it works**:
- After a key matched, one scan from the value start looks for the first `&`, `%`, `+` or NUL (AVX2:
  32 bytes per step with an overlapping final block, used when ≥ 32 bytes remain in the query; a byte loop
  otherwise). If it reaches `&` or the end first, the value is returned as is: the old decoding loop would
  have copied every byte onto itself (`in[out] = in[i]` with `out == i`), ended with `out == length` and
  written no NUL, so skipping it is byte-identical. Otherwise `find('&')` gives the value end and the old
  decoding loop runs, starting at the first special byte (everything before it decodes to itself).
- The hex digits of an escape go through a 256-entry `constexpr` table built with exactly the old
  expression (`(char) c - '0'`, `> 9` → `& 223`, `- 7`), stored modulo 256. The output byte was
  `(unsigned char) (hex1 * 16 + hex2)`, which only depends on `hex1` and `hex2` modulo 256, so the result is
  the same for every byte pair, including non-hex garbage and the signedness of `char` on the target.

**Why it is faster**: the common value (no escapes) no longer runs a byte-at-a-time loop that loads,
compares twice and stores every byte with a loop-carried reload (the stores alias the loads), and the value
end comes from the same scan instead of a separate `memchr` call. For escaped values the two
data-dependent branches per escape (`> 9` for digit vs letter, mispredicted on mixed input such as
UTF-8 `%E4%BD%A0`) become two table loads.

**Micro-benchmark** (ns per request, 101 interleaved rounds base / new / pass-1 state; the buffer of a
request was written 8 requests earlier, like a `recv()` buffer, so loads do not hit in-flight stores).
Added scenarios: `longval_hit` = `?token=<300 chars>&lang=en&page=2`, keys token, page;
`utf8_enc` = `?q=%E4%BD%A0%E5%A5%BD%20%D0%BC%D0%B8%D1%80+caf%C3%A9&lang=en`, key q.

| scenario | base median [min–max] | pass 1 median | new median [min–max] | new vs base | new vs pass 1 |
| --- | --- | --- | --- | --- | --- |
| tiny2_hit | 49.21 [44.95–4058] | 50.88 | 40.36 [36.37–2054] | −18.0% | −20.7% |
| short3_hit | 37.00 [35.42–1065] | 32.89 | 24.09 [23.55–1046] | −34.9% | −26.8% |
| short3_all3 | 110.35 [98.74–2115] | 83.04 | 66.40 [53.43–1112] | −39.8% | −20.0% |
| p10_last | 175.29 [152.67–1494] | 100.43 | 85.28 [84.56–2065] | −51.3% | −15.1% |
| p10_3keys | 319.43 [280.56–2348] | 197.44 | 166.06 [154.31–2462] | −48.0% | −15.9% |
| p10_absent | 99.87 [99.40–2026] | 28.07 | 28.59 [28.30–1334] | −71.4% | +1.8% (path unchanged, noise) |
| p30_last | 363.29 [325.18–2374] | 100.43 | 96.73 [85.29–1680] | −73.4% | −3.7% |
| p30_absent | 324.03 [309.81–2129] | 82.91 | 82.08 [76.73–1666] | −74.7% | −1.0% (path unchanged) |
| p30_prefixhit | 257.21 [244.09–1730] | 129.09 | 111.26 [101.10–1817] | −56.7% | −13.8% |
| enc_hit | 76.72 [75.33–1723] | 71.73 | 62.52 [60.99–1087] | −18.5% | −12.8% |
| longval_hit | 620.67 [451.48–2588] | 1457.89 | 83.06 [82.37–1913] | −86.6% | −94.3% |
| utf8_enc | 75.15 [73.60–1442] | 68.23 | 62.38 [62.18–2032] | −17.0% | −8.6% |

(`longval_hit` for base and pass 1 is bimodal, 450–1500 ns, in the in-place byte loop over 300 bytes; the
new code does not run that loop for this value.)

**End-to-end** (cumulative passes 1+2 vs base, same request and servers as above; this slot was much
less loaded than the pass-1 one, hence the higher absolute numbers):

| server | rounds | base req/s median [min–max] | new req/s median [min–max] | delta | user CPU ns/req base → new (median) |
| --- | --- | --- | --- | --- | --- |
| decl (C++ only) | 11 | 442 801 [351 845–517 531] | 482 338 [398 805–588 978] | +8.9% | 1513 → 1343 (−11.2%; lower in 10 of 11 paired rounds, req/s higher in 8 of 11) |
| js (4 × `req.getQuery`) | 9 | 283 208 [209 816–327 932] | 309 645 [254 937–368 588] | +9.3% | 2854 → 2673 (−6.3%) |

Both deltas are inside the min–max spread; the paired per-round CPU numbers of `decl` are the most
consistent signal. The `js` delta is larger than the C++ saving can explain (~0.2 µs per request) and
should be read as noise.

**Correctness**: `runtests all` = baseline. Differential fuzz as above: 3.0 M lookups under ASan+UBSan per
code path (AVX2 / SSE2-only / scalar), 15 M at `-O3`, 6 M at `-O3 -funsigned-char` (arm64 `char`
semantics, both sides compiled the same way): 0 mismatches. Exhaustive escape check: `?k=%XYb&z=1` and
`?k=a%XYb&z=1` for all 65 536 byte pairs `XY`, lookups `k`, `z`, `k` in sequence on the same buffer,
comparing result and buffer, signed and unsigned `char`, under ASan+UBSan: 393 216 lookups, 0 mismatches.

### 3. No libc calls on the scan path: inline key compare, key check moved off the per-call path

**What changed**: `uWebSockets/src/QueryParser.h`: new `equalQueryKey` replaces `memcmp` in
`matchQueryStatement`; the "key contains `&` or `=`" check moved from the start of
`getDecodedQueryValue` to the point where a statement compared equal.

**How it works**: `equalQueryKey(a, b, n)` is `!memcmp(a, b, n)` for `n ≥ 1` done with two overlapping
loads of 2, 4 or 8 bytes (8-byte steps for longer keys), all within the `n` bytes of both sides, so it
reads nothing outside the query or the key. The `&`/`=` check now runs only when a statement's bytes
equal the key; since such a key can never match any statement, returning "not found" at that point is
the same answer the up-front check gave.

**Why it is faster**: `memcmp` with a run-time length is always a call into libc; the call sits inside
the inlined scan loops, so the compiler had to keep the loop state in callee-saved registers / on the
stack around it and emit `vzeroupper` before it, which taxed every iteration of the AVX2 scan even when no
candidate was found (the absent-key rows improve although they never compare a key). The overlapping
word compare is branch-free for every key length in one size class (`page`, `limit`, `sort` all take
the 4–7-byte path), whereas a byte loop mispredicted its exit when the key length changed from lookup to
lookup (a byte loop was measured too: +8.6% on short3_all3). Absent keys also stop paying the per-call
loop over the key.

**Micro-benchmark** (ns per request, 101 interleaved rounds, base / new / pass-2 state; an A/A control
run of two identical copies of the pass-2 code showed ≤ 1% difference on the tiny/short/p30/absent rows,
up to ±14% on the p10 hit rows and ±11% on utf8_enc/enc_hit, which are sensitive to code placement):

| scenario | base median [min–max] | pass 2 median [min–max] | new median [min–max] | new vs base | new vs pass 2 |
| --- | --- | --- | --- | --- | --- |
| tiny2_hit | 32.64 [32.55–3746] | 23.74 [23.06–2030] | 22.76 [22.59–1858] | −30.3% | −4.1% |
| short3_hit | 34.53 [34.45–1050] | 23.06 [22.70–2030] | 21.83 [21.34–2027] | −36.8% | −5.3% |
| short3_all3 | 93.05 [91.82–1278] | 52.98 [52.35–2060] | 52.93 [52.17–1068] | −43.1% | −0.1% |
| p10_last | 150.08 [146.07–2158] | 85.77 [83.25–2092] | 58.85 [58.41–1066] | −60.8% | −31.4% |
| p10_3keys | 294.87 [279.18–2367] | 162.95 [154.60–2168] | 113.68 [111.13–2119] | −61.4% | −30.2% |
| p10_absent | 100.09 [99.94–1107] | 28.23 [28.16–1034] | 24.13 [24.01–2030] | −75.9% | −14.5% |
| p30_last | 324.43 [323.54–2330] | 85.51 [84.91–1821] | 75.17 [74.78–1105] | −76.8% | −12.1% |
| p30_absent | 311.23 [308.68–2105] | 76.67 [75.42–1810] | 58.94 [55.70–1845] | −81.1% | −23.1% |
| p30_prefixhit | 243.52 [242.78–1267] | 103.93 [102.75–1132] | 73.00 [72.39–1801] | −70.0% | −29.8% |
| enc_hit | 75.82 [75.48–1176] | 59.11 [58.61–1085] | 56.04 [55.91–1063] | −26.1% | −5.2% (within A/A spread) |
| longval_hit | 471.24 [450.33–2462] | 81.89 [81.48–1100] | 73.54 [72.93–1080] | −84.4% | −10.2% |
| utf8_enc | 73.67 [73.59–2078] | 56.16 [56.09–1066] | 55.74 [55.58–1065] | −24.3% | −0.7% (within A/A spread) |

**End-to-end** (cumulative passes 1–3 vs base, `decl` server, 11 interleaved rounds, a quiet slot):

| server | base req/s median [min–max] | new req/s median [min–max] | delta | user CPU ns/req base → new, median [min–max] |
| --- | --- | --- | --- | --- |
| decl (C++ only) | 268 611 [255 769–278 013] | 292 600 [277 649–310 385] | +8.9% | 1204 [1172–1259] → 1019 [992–1078] (−15.4%) |

Here the CPU-per-request ranges do not overlap and new had more req/s in all 11 paired rounds; the
req/s ranges touch at one end (277 649 vs 278 013).

**Correctness**: `runtests all` = baseline. Differential fuzz extended with keys up to 20 bytes (to cover
the 8-byte loop of `equalQueryKey`): 3.0 M lookups under ASan+UBSan per code path (AVX2 / SSE2-only /
scalar), 15 M at `-O3`, 6 M at `-O3 -funsigned-char`, plus the exhaustive escape check (393 216 lookups,
signed and unsigned `char`): 0 mismatches.

### 4. `getParameter(name)`: linear scan of the route's parameter map for small maps

**What changed**: `uWebSockets/src/HttpParser.h`, `HttpRequest::getParameter(std::string_view name)`.

**How it works**: the route's name → index map (`std::map<std::string, unsigned short, std::less<>>`,
built once per route in `HttpContext::onHttp`, unchanged) is walked in order when it has at most 8 entries,
comparing each name with `==` (length first, then the bytes); larger maps still use `find`. Map keys are
unique, so the first equal key is the one `find` returns; a missing name returns `{nullptr, 0}` as before
and the index still goes through `getParameter(index)` with its bounds check.

**Why it is faster**: `find` with the transparent comparator does a three-way `compare` (a `memcmp` call
plus a length subtraction) at every tree level and once more to confirm, i.e. 2–4 libc calls even when the
name lengths differ. Route parameter names usually differ in length, so the linear scan rejects most
entries with one integer compare and calls `memcmp` once, on the match. At 8 entries both cost the same,
hence the cut-off.

**Micro-benchmark**: the base and new `HttpParser.h` compiled into two translation units (namespace `uWS`
renamed per unit with `-DuWS=…` so the inline members cannot be merged by the linker), a static
`HttpRequest` with `setParameters` / `setParameterOffsets` applied, then `getParameter(name)` through a
`noinline` wrapper for every route name plus one missing name, 20 000 times per sample, 101 interleaved
rounds (ns per lookup):

| route parameters | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| 1 (`id`) | 12.24 [12.22–17.31] | 8.50 [8.49–11.56] | −30.5% |
| 2 (`userId`, `postId`) | 21.39 [21.12–41.12] | 12.82 [12.37–23.78] | −40.1% |
| 4 (`org`, `repo`, `branch`, `path`) | 22.11 [21.71–41.09] | 15.71 [15.49–27.84] | −28.9% |
| 8 | 25.91 [25.31–51.26] | 25.69 [25.45–40.63] | −0.8% |
| 12 (still `find`) | 29.37 [28.80–56.90] | 30.28 [29.21–58.00] | +3.1% (noise; same code plus one `size()` compare) |

**End-to-end**: `app.get('/u/:userId/p/:postId', new uWS.DeclarativeResponse().writeParameterValue('userId').writeParameterValue('postId').writeParameterValue('missing').end(''))`,
`GET /u/12345/p/67890`, 11 interleaved rounds, base vs all four passes:

| server | base req/s median [min–max] | new req/s median [min–max] | delta | user CPU ns/req base → new (median) |
| --- | --- | --- | --- | --- |
| param (decl) | 305 205 [240 735–314 211] | 304 497 [230 312–318 441] | −0.2% | 999 → 957 (−4.2%) |

Within noise: three lookups save ~30 ns of a ~1 µs request, below this machine's run-to-run spread.
The gain is the micro-benchmark one.

**Correctness**: `runtests all` = baseline. Differential check of base vs new `getParameter(name)`:
200 000 random maps of 0–13 names (lengths 0–3 from a 7-letter alphabet, so many collisions, prefixes
and the empty name), random `paramsTop` from −1 to 16 (indices out of range), 5% with no map
(`nullptr`), 6 lookups each including empty and `nullptr` names: 1.2 M lookups, identical pointer and
length, at `-O3` and under ASan+UBSan.

## Tried and rejected

- Pass 1 alternatives (same micro-benchmark, 15 rounds, ns/request, base → candidate):
  - `memchr` per statement but key-centric verify (no `find('=')`), checking the key for `&`/`=` with two
    `memchr` calls on every hit: p30_absent 333 → 273 but short3_hit 48 → 52 and enc_hit 128 → 140 (the
    extra libc calls on the hit path). Replaced by an inline loop over the key.
  - AVX2 with a zero-padded stack copy for the tail: short3_hit 48 → 60, short3_all3 136 → 169 (copy cost
    on every short query). Replaced by the overlapping final block + SSE2/`memchr` for short queries.
  - SSE2-only 16-byte blocks: p30_absent 333 → 151 vs 89 with AVX2; kept SSE2 only for 17–32 bytes.
  - SWAR (8 bytes in a `uint64_t`): no gain over base (p30_absent 329 → 291, p30_last 376 → 432).
- Pass 3 alternatives (101 rounds, vs the pass-2 state):
  - `decodeQueryValue` as a separate `noinline, cold` function (smaller hot code): no gain on hit/absent
    rows (−1%…+2%), enc_hit +14.5%, utf8_enc +15.8%.
  - `matchQueryStatement` `noinline` (one copy instead of four inlined ones): +8…+39% on hit rows.
  - Plain byte loop instead of `memcmp` for the key: −5…−13% on most rows but +3.4…+8.6% on short3_all3
    (loop-exit mispredictions when consecutive keys differ in length); replaced by the word compare.
  - Moving only the `&`/`=` key check (keeping `memcmp`): no consistent change (−9…+15%, inside the A/A spread).
- **Pass 5 (caching / precomputation) — dropped**, no measured win by minute 30:
  - One pass that records every statement start (up to 32, offsets + first bytes, AVX2 `&` mask) on the
    first lookup of a request and answers later lookups by comparing `key[0]` against the 32 recorded first
    bytes in one vector compare. Against the pass-4 code (51 rounds, ns/request): tiny2_hit 23.6 → 39.8
    (+69%), short3_all3 50.8 → 76.9 (+51%), p10_3keys 116 → 149 (+29%), p30_absent 58.6 → 82.4 (+41%).
    Building the list costs more than the direct block scans it is supposed to save, even with 3 lookups on
    a 10-pair query, and it would need a per-request reset hook in the parser. Not implemented in the tree.
  - Byte loop instead of `memchr` for queries under 17 bytes on SSE2 builds (151 rounds, vs pass-4 code):
    tiny2_hit −4.7%, tiny2_absent +0.5%, tiny1_hit −2.4%, short3_hit −1.5% — inside the A/A spread, not kept.

## As combined

The combined C++ tree (`combined-cpp.md` next to this file) has passes 1–4 unchanged, with one addition: the four
vector gates of `QueryParser.h` are `defined(__SSE2__) && !defined(UWS_NO_SIMD)` and `defined(__AVX2__) &&
!defined(UWS_NO_SIMD)`, so the one switch of the combined tree turns this code to the `memchr` path as well.
`getParameter(name)` sits in the hand-merged `HttpParser.h` (with the parser changes of `cpp-http-parser.md`),
unchanged.

**Micro**, this write-up's scenarios rebuilt for the combined tree: base and combined `QueryParser.h`/`HttpParser.h`
in one binary (namespaces renamed), each sample a fresh copy of the query and the lookups of the scenario, 15
interleaved rounds, ns per request (`getParameter` rows: ns per lookup), median [min–max]; gcc 14.2 `-O3
-march=x86-64-v3`, clang 18.1 (`zig c++`) `-O3 -mcpu=x86_64_v3`:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| tiny2_hit | 40.68 [40.43–41.27] | 26.26 [26.19–26.30] | −35.4 % | 34.77 [34.56–35.23] | 26.20 [26.13–26.26] | −24.6 % |
| short3_hit | 35.76 [35.59–36.14] | 21.47 [21.40–24.09] | −40.0 % | 35.85 [35.80–35.87] | 26.37 [26.25–26.53] | −26.4 % |
| short3_all3 | 110.3 [110.1–110.5] | 42.86 [42.27–44.05] | −61.2 % | 99.84 [99.61–100.3] | 64.07 [63.93–66.08] | −35.8 % |
| p10_last | 146.4 [146.1–147.4] | 55.18 [55.04–55.75] | −62.3 % | 144.2 [143.1–144.9] | 95.50 [95.26–97.97] | −33.8 % |
| p10_3keys | 276.3 [273.1–290.3] | 108.0 [107.9–108.4] | −60.9 % | 273.5 [272.6–278.2] | 183.8 [175.5–186.2] | −32.8 % |
| p10_absent | 107.3 [107.1–107.5] | 24.02 [24.01–24.39] | −77.6 % | 110.8 [110.6–110.9] | 27.86 [27.81–28.00] | −74.9 % |
| p30_last | 325.5 [325.0–325.9] | 76.80 [76.09–79.55] | −76.4 % | 334.8 [334.0–335.3] | 108.2 [107.9–108.7] | −67.7 % |
| p30_absent | 309.6 [309.2–311.1] | 54.46 [54.39–55.50] | −82.4 % | 322.9 [322.2–324.2] | 72.63 [72.59–73.66] | −77.5 % |
| p30_prefixhit | 242.6 [242.6–243.3] | 79.69 [79.65–80.72] | −67.2 % | 246.9 [245.8–249.7] | 139.9 [139.5–142.6] | −43.3 % |
| enc_hit | 76.66 [76.52–76.78] | 52.88 [52.79–54.05] | −31.0 % | 79.24 [78.39–79.79] | 70.45 [70.18–72.47] | −11.1 % |
| longval_hit | 422.8 [422.0–428.8] | 44.66 [44.64–45.67] | −89.4 % | 422.6 [421.6–480.8] | 61.02 [60.92–62.65] | −85.6 % |
| utf8_enc | 55.42 [55.33–55.85] | 44.72 [44.65–45.19] | −19.3 % | 56.06 [55.69–56.32] | 49.04 [48.96–49.96] | −12.5 % |
| `getParameter`, 1 name | 14.03 [13.95–20.02] | 7.17 [7.14–12.97] | −48.9 % | 17.67 [17.65–18.01] | 10.38 [10.36–10.74] | −41.3 % |
| `getParameter`, 2 names | 18.27 [18.22–18.68] | 10.39 [10.36–10.65] | −43.1 % | 28.28 [28.22–28.67] | 14.04 [13.58–14.74] | −50.4 % |
| `getParameter`, 4 names | 20.49 [20.45–20.81] | 12.36 [12.32–12.48] | −39.7 % | 34.81 [34.75–34.93] | 15.35 [15.18–17.41] | −55.9 % |
| `getParameter`, 8 names | 23.85 [23.51–24.66] | 20.31 [20.27–22.29] | −14.8 % | 44.89 [44.82–45.10] | 21.12 [21.12–21.24] | −53.0 % |
| `getParameter`, 12 names (`find`) | 26.80 [26.29–26.94] | 27.52 [27.41–32.67] | +2.7 % | 53.85 [53.78–53.95] | 60.92 [60.30–63.51] | +13.1 % |

With `-DUWS_NO_SIMD` (the code arm64 compiles), same benchmark, 15 rounds:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| tiny2_hit | 40.97 [40.53–42.13] | 26.60 [26.50–31.26] | −35.1 % | 32.25 [32.16–32.47] | 25.27 [24.92–25.65] | −21.6 % |
| short3_hit | 43.44 [43.29–48.58] | 26.91 [26.55–31.69] | −38.1 % | 34.37 [33.70–43.71] | 27.64 [27.27–30.66] | −19.6 % |
| short3_all3 | 123.2 [109.9–134.4] | 61.68 [53.31–66.72] | −49.9 % | 94.37 [93.32–136.7] | 75.89 [71.74–115.3] | −19.6 % |
| p10_last | 147.7 [146.7–172.0] | 100.2 [99.70–116.1] | −32.2 % | 141.3 [140.7–147.2] | 113.8 [112.8–123.1] | −19.5 % |
| p10_3keys | 274.9 [272.8–293.6] | 184.0 [183.0–189.2] | −33.1 % | 282.0 [272.2–288.6] | 208.6 [207.7–212.3] | −26.0 % |
| p10_absent | 107.5 [107.2–109.1] | 92.39 [92.01–95.17] | −14.1 % | 108.8 [108.5–109.4] | 85.90 [85.72–86.03] | −21.0 % |
| p30_last | 326.0 [325.2–332.5] | 272.5 [271.9–273.6] | −16.4 % | 336.4 [335.6–346.3] | 270.2 [269.4–271.1] | −19.7 % |
| p30_absent | 309.7 [308.8–316.2] | 264.7 [263.4–266.4] | −14.5 % | 325.6 [324.6–326.6] | 246.9 [246.4–247.9] | −24.2 % |
| p30_prefixhit | 243.1 [242.6–243.9] | 198.8 [198.2–200.8] | −18.2 % | 247.3 [246.4–269.8] | 215.8 [215.1–219.8] | −12.7 % |
| enc_hit | 76.79 [76.63–76.99] | 51.62 [51.44–56.98] | −32.8 % | 75.60 [75.30–78.05] | 66.33 [65.23–68.44] | −12.3 % |
| longval_hit | 422.9 [422.1–424.3] | 203.9 [203.3–205.3] | −51.8 % | 422.7 [421.7–430.0] | 259.7 [258.5–266.9] | −38.6 % |
| utf8_enc | 55.67 [55.57–56.04] | 39.06 [38.94–40.24] | −29.8 % | 55.67 [55.55–60.04] | 44.11 [43.93–45.44] | −20.8 % |
| `getParameter`, 1 name | 13.96 [13.93–21.70] | 7.88 [7.86–10.01] | −43.6 % | 17.69 [17.66–25.22] | 10.75 [10.72–14.80] | −39.2 % |
| `getParameter`, 2 names | 18.27 [18.22–19.89] | 11.07 [10.72–13.33] | −39.4 % | 27.22 [27.15–27.52] | 13.90 [13.60–14.28] | −48.9 % |
| `getParameter`, 4 names | 20.56 [20.45–21.07] | 13.88 [13.71–16.63] | −32.5 % | 34.33 [34.24–35.06] | 15.69 [15.63–15.88] | −54.3 % |
| `getParameter`, 8 names | 23.82 [23.54–44.85] | 23.86 [23.76–25.76] | +0.2 % | 44.86 [44.79–45.28] | 21.39 [21.39–24.63] | −52.3 % |
| `getParameter`, 12 names (`find`) | 26.86 [26.23–27.01] | 27.63 [27.42–28.84] | +2.9 % | 53.94 [53.78–55.51] | 60.43 [59.75–61.50] | +12.0 % |

Everything holds with both compilers, with and without vector code, except one row: a route with more than 8
parameters still uses `find` and pays the added size test: +3 % with gcc and +12…+13 % (7 ns per lookup) with
clang, more than one compare explains (the `find` itself is unchanged; the code clang generates around it was not
investigated). Routes with more than 8 named parameters are rare; with 1–8 the lookup gains 15–56 % (gcc, 8 names,
no vector code: +0.2 %).

An earlier SIMD-free run also rewrote `getDecodedQueryValue`. It uses `memchr` for every statement's end and a
plain loop to the first char to decode, not word-at-a-time code. It was measured against this code without vector
code, the arm64 path, with 15 rounds. It is faster on long queries and long values: with clang, `longval_hit` 155
against 267 ns and `p10_3keys` 197 against 215; with gcc, `p30_last` 236 against 292. It is slower on short queries
and on decoding: with gcc, `tiny2_hit` 32.4 against 26.6 and `utf8_enc` 58.3 against 38.9. The combined tree keeps
this write-up's code, one path with and without vector code. The table is in `combined-cpp.md`.

**End to end**, Node 26 addon, base against the combined tree (all five areas), release builds with each compiler:
`app.get('/api/:org/:repo/items/:id', …)` reading the three parameters by name and `utm_source`, `page`, `sort`
and a missing key with `req.getQuery` in JavaScript, the 10-pair query of "Machine and method", 16 connections × 16
pipelined, 9 interleaved rounds:

| scenario | compiler | req/s base | req/s combined | Δ | server CPU ns/req base | combined | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 3 params + 4 query keys from JS | gcc | 326 655 [291 074–341 061] | 380 526 [320 404–400 144] | +16.5 % | 3 057 [2 931–3 435] | 2 623 [2 491–3 118] | −14.2 % |
|  | clang | 368 406 [359 639–378 108] | 450 499 [420 386–463 469] | +22.3 % | 2 708 [2 639–2 777] | 2 212 [2 157–2 377] | −18.3 % |

**Correctness** — the query and the parameter accessors are part of the combined parser differential (see "As
combined" in `cpp-http-parser.md`): every delivered request traces 0–4 `getQuery(key)` lookups (keys from the query
or random bytes over `a b q & = %`) on random and hostile queries, with the buffer after in-place decoding, and
`getParameter` by name over maps of 0–13 names (both sides of the 8-entry cut) and by index. 1.7 M streams,
1.9 M delivered requests over nine builds (gcc and clang, AVX2, SSE2 only, `UWS_NO_SIMD`, ASan + UBSan, aarch64
under qemu): 0 mismatches.
