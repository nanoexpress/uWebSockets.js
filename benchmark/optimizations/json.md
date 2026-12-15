# uWS.json: JSON where the bytes are

`uWS.json` has three functions for JSON that arrives as bytes (a request body) or as a string. (`uWS.json` itself
is the body parser `express.json()` of the Express layer; the three are properties of that function.)

- `json.validate(input)`: whether `JSON.parse` would take the text, without making its value.
- `json.compile(schema)`: a validator of JSON texts against a JSON Schema (a subset of draft 2020-12). It gives the
  verdict and the first error that Ajv gives with `ownProperties: true`.
- `json.get(input, pointer | pointers)`: the values at JSON Pointers (RFC 6901). The rest of the text is validated,
  but no JavaScript value is made of it.

Under Node.js the three are in the addon (`src/Json.h`), built on stage 1 of
[simdjson](https://github.com/simdjson/simdjson) 5.4.1. Under Bun, which does not load the addon, `src/json.js`
has the same functions in JavaScript on top of `JSON.parse`, with the same results. There is no serializer: no
candidate measured faster than `JSON.stringify` and fast-json-stringify on realistic objects (see
[Serializer](#serializer-measured-not-shipped)). Typings and short docs are in `docs/index.d.ts`. The example is
`examples/JsonSchema.mjs`.

## In short

Node.js 26.15.0, medians, from the tables in [All numbers](#all-numbers), where Node.js 24 and 22 are too.

| | wins | loses | use it when |
|---|---|---|---|
| `validate(buf)` vs `JSON.parse(buf.toString())` | 1.5–10.2× in every workload | — | only the verdict is needed: the body is dropped, forwarded or stored as it came |
| `validate(string)` vs `JSON.parse(string)` | 1.3–8.5× in every workload | — | the same, for a string; the string is written out as UTF-8 first, so the gain is smaller for non-ASCII text |
| `compile(schema)(buf)` vs Ajv on `JSON.parse(buf.toString())` | 1.2–5.3× in every workload | — | the verdict is all you need, or most requests are refused before anything is parsed |
| `compile(schema)(buf)` then `JSON.parse` vs Ajv on `JSON.parse` | flat/100kB only (1.2×) | every other workload, taking 1.0–1.8 times as long | — : when you need the value anyway, parse it and validate it with Ajv |
| `get(buf, pointers)` vs `JSON.parse` and reading the values | 1.3–4.6× from 1 kB of text | below 1 kB, `get` is `JSON.parse` plus 0.15–0.36 µs: up to 1.4 times as long | a few values out of a larger body |
| end to end, a uWS server that validates JSON POSTs | `compile` alone: 1.80–2.05× the requests per second of `JSON.parse` + Ajv | `compile` then `JSON.parse`: 0.81–0.83× | the same as for `compile` |

Node.js 24.23.0 and 22.23.5 give the same picture. `validate(buf)` is 1.6–10.6× and 2.1–10.8× as fast, and
`validate(string)` 1.0–9.2× and 1.2–8.3× (1.0× on Node.js 24 is unicode/10MB, 74.52 ms against 77.39 ms). `compile`
is 1.3–6.3× and 1.7–6.2× as fast as Ajv. `get` from 1 kB is 1.2–5.4× and 1.3–6.5× as fast; below 1 kB it is
`JSON.parse` plus 0.13–0.37 µs and 0.12–0.50 µs (up to 1.5 and 1.4 times as long). `compile` then `JSON.parse` wins
flat/100kB on both (1.2× and 1.3×), and flat/2kB on Node.js 22 (1.9×: Ajv takes 37.91 µs there, 19.45 µs on Node.js
24); elsewhere it takes up to 1.8 and 1.6 times as long. End to end, `/json` serves 1.68–2.16× (24) and 1.61–2.09×
(22) the requests of `/parse-ajv`, and `/json-parse` 0.82–0.87× and 0.80–0.89×.

Under Bun the functions are JavaScript on `JSON.parse`, there for the same results on both engines, not for speed:
`validate` and `get` cost about what `JSON.parse` costs (0.8–1.2 times as long), and the validator of `compile`, which
interprets the schema, takes 1.1–2.7 times as long as Ajv's generated code in most workloads (tables in
[All numbers](#all-numbers)). End to end on Bun, `/json` serves 0.65–0.93× the requests of `/parse-ajv`. On Bun,
use Ajv on `JSON.parse` where the speed of validation matters.

## How it works

### Reading the input

An `ArrayBuffer`, or a view of one (`Buffer`, `Uint8Array`, `DataView`), is read where it is: no copy, no string.
A `SharedArrayBuffer`, or a view of one, is copied first, because another thread may write to it during the
validation. A string is written out as UTF-8 into a buffer kept by the thread (`String::WriteUtf8V2`), with a lone
surrogate written as U+FFFD, as `JSON.parse` reads it. Anything else throws a `TypeError`. Bytes that are not
UTF-8 are not JSON: `JSON.parse(buf.toString())` would read them as U+FFFD, and `uWS.json` refuses them.

### Stage 1 of simdjson

simdjson parses in two stages. Stage 1 runs SIMD over the bytes in blocks of 64. It finds every structural
character (`{ } [ ] : ,`) and the start of every string, number and literal outside strings. It checks the UTF-8,
and the control characters inside strings. Its output is an array of offsets, one per token. The kernel is chosen
for the processor at run time: on x64 the Haswell kernel (AVX2) or the fallback, on arm64 the NEON kernel (see
[Build](#build)). The addon uses stage 1 only, through `create_dom_parser_implementation`, with `_unpadded`: simdjson
reads the input where it is, never past its end. There is no padded copy, so a 10 MB body is not copied. Each thread keeps
its parser and the buffers around it, and gives back what a text larger than 1 MB took.

Stage 2 of simdjson (its DOM and On-Demand parsers) is not used. It refuses texts that `JSON.parse` takes: integers
past 64 bits, numbers out of the range of a double (to `JSON.parse`, `1e400` is `Infinity`), escaped lone surrogates
(`"\ud800"`), and nesting deeper than its limit. `uWS.json` has to take exactly what `JSON.parse` takes.

### The grammar of JSON.parse

`grammar()` in `src/Json.h` walks the tokens of stage 1 once, without recursion, so any depth is checked. For
every string it checks the escapes, as `JSON.parse` takes them: an escaped lone surrogate is valid. Literals must be
exactly `true`, `false` and `null`. Numbers are checked against `-?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?`,
which is also `JSON.parse`'s rule. The walk keeps the structure stage 1 left out: for every opening bracket, the
index of the token that closes it, so that any value can be passed over in one step. For every number it records
its JSON Schema type, when the characters tell it. Up to 15 characters without an exponent, the characters tell
whether the value is a whole number and that it is finite. Otherwise the number is read with simdjson's
`from_chars` when a schema asks.

`validate` is stage 1 plus this walk. It is fast because the bytes are never decoded into a string, and no object,
array, string or number is allocated on the JavaScript heap. For `JSON.parse(buf.toString())`, the bytes are first
decoded into a string, and then every value becomes a JavaScript value. Those two steps are most of its time. The
gain is largest on texts with many small values and many keys (Node.js 26, flat: 10.2× at 10 MB). It is smallest on
texts that are mostly numbers (1.5–2.5×), where checking each number is a large share of the work.

### compile

`compile(schema)` takes the schema as JSON (`JSON.stringify` of the argument) and reads it with the same machinery
into a tree of nodes, one node per subschema. The validator it returns validates the text where its bytes are:
stage 1, the grammar, then a walk of the tokens against the tree. No value of the text is made:

- Type checks are table lookups. A number's type was recorded by the grammar.
- A number is read (`from_chars`) only when a node has number keywords. A string is decoded only when its length
  counts (`minLength`/`maxLength`, in code points, as Ajv counts them) or when it is compared (`enum`, `const`,
  `propertyNames`, a key that has escapes).
- Object members are matched to `properties` by name: a linear scan, or a hash table past 8 properties. A key that
  repeats counts by its last value, as in `JSON.parse`. Duplicates are found by hashing the keys that are not
  properties; they are sorted only if a key repeats.
- `$ref` is resolved at compile time into a pointer to its node, so a recursive schema costs nothing at run time.
- The first failure stops the walk. While validating, a failure is recorded only as its position, keyword and
  name. The error object (Ajv's `instancePath`, `schemaPath`, `keyword`, `params`, `message`) is built only when the
  validator returns false. A text that passes costs no error object, so the rejection reason costs nothing on the
  accepting path. The error is set on `validate.errors`, as with Ajv; the property is written only when it changes.

The subset: `type`, `enum`, `const`; `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`;
`minLength`, `maxLength`; `items`, `prefixItems`, `minItems`, `maxItems`; `properties`, `required`,
`additionalProperties`, `propertyNames`, `minProperties`, `maxProperties`; `allOf`, `anyOf`, `oneOf`, `not`,
`if`/`then`/`else`; `$ref` to `#...` in the same schema (`$defs`, `definitions`); `$schema` of 2020-12 and `$id` at
the root; annotations. Any other keyword throws an `Error` at compile time, never a wrong verdict later. Among
them: `pattern`, `format`, `patternProperties`, `uniqueItems`, `contains`, `dependentRequired`, `dependentSchemas`,
`unevaluatedProperties`, `unevaluatedItems`, and `$ref` to another document. A `$ref` that loops without a value in
between, and a property named `__proto__`, also throw at compile time (see [Findings](#findings)). Two limits apply,
the same under Bun. Values validated inside one another may nest 1024 deep (`keyword: "maxDepth"`). A validation may
take 1,000,000 steps plus 64 per byte of the text (`keyword: "maxSteps"`), which ends a schema that would take
exponential time, such as nested `anyOf`s. A step is a value validated, a member or an item passed, or 64 characters
of a string or bytes of a key, so that no step takes longer with the text. The same holds for what a sender can
choose: keys made to share a hash are sorted instead of probed, a long string is compared with an `enum` or `const`
only when its length could match, and a chain of `$ref` longer than the depth limit throws at compile time.

Where it pays: on Node.js 26 the verdict alone is 1.2–5.3× faster than `JSON.parse` followed by Ajv's compiled
validator (1.3–6.3× on 24, 1.7–6.2× on 22). In most workloads `JSON.parse` is the larger part of that time (compare
the validate and compile tables), so the gain is what `validate` gains, less the walk against the schema. The
smallest gain is on texts of numbers (1.2×). Where it does not pay: when the value is needed after the validation,
the validator and then `JSON.parse` take 1.0–1.8 times as long as `JSON.parse` and Ajv, as `JSON.parse` does again
what the validator did. The exceptions are objects of many members, where Ajv is slow: flat/100kB (1.2–1.3× faster on
every Node.js) and flat/2kB on Node.js 22 (1.9×). The validator pays only when it saves the `JSON.parse`. That
happens when the verdict is all a route needs, as with a proxy that forwards valid bodies, a queue that stores them
as they came, or a webhook that checks the shape and drops the rest. It also happens when most requests are refused,
such as abusive or malformed traffic. The end-to-end table shows the same.

### get

`get(input, pointers)` reads the pointers first (an array's getters may run JavaScript), then the text: stage 1
and the grammar, so the whole text is validated. Then it follows each pointer through the tokens, passing over
every value it does not enter in one step. A value it finds is made directly when it is a literal, a number
(`from_chars`) or a string without escapes (`String::NewFromUtf8`). An object, an array or a string with escapes
is made by `JSON.parse` of its own text. A value found twice is made once. An object's member is an own member:
`"/toString"` finds nothing in `{}`. A key that repeats counts by its last value.

Below 1 kB of text, `json.get` does not call the addon. The call and the making of the values cost more than they
save there, in particular when the values found are objects (array and unicode at 500 B). It takes `JSON.parse`,
then follows the pointers in JavaScript, with the same results. On Node.js 26 that path costs `JSON.parse` plus
0.15–0.36 µs, up to 1.4 times the time of reading the values by hand with own-member checks (`get` rows, column
"vs own"); on Node.js 24 and 22, 0.13–0.37 µs and 0.12–0.50 µs. The time goes to the strict UTF-8 check, the cached
tokens of each pointer, the own-member checks and the call itself. Below 1 kB, then, `get` is a convenience, slower
than hand-written code by that much. From 1 kB (1024 bytes) on, the addon path wins: on Node.js 26, 1.3×
(unicode/1kB) to 4.6× (flat/100kB). The workloads named 1kB that are shorter than 1024 bytes (flat, numbers,
strings) take the JavaScript path. The threshold is set where the addon path wins in every workload measured. The
addon path would win some workloads from 500 B on (flat, nested, numbers, strings). It would lose those that point
to objects (array, unicode), so the threshold stays at 1 kB.

### Bun: src/json.js

Bun does not load the addon. `src/json.js` has the same three functions there:

- `validate` is `JSON.parse` in a `try`.
- `get` is `JSON.parse` and the pointers followed in JavaScript.
- `compile` builds the same tree of nodes in JavaScript and walks the value `JSON.parse` made, with the same
  limits. It gives the same verdicts and errors.

Bytes are read as strict UTF-8, as the addon reads them: `toString()`, and then, only if the text has a U+FFFD,
`isUtf8()` on the bytes. `tests/json.js` runs this file against the addon under Node, on every case, to keep the
two the same. They exist so that code written for `uWS.json` runs on both engines, not for speed. `validate` and
`get` cost about what `JSON.parse` costs, plus their own checks (on Bun 1.4.5, 0.8–1.2 times as long). The validator of `compile` interprets the schema over the
value, where Ajv generates code for it: on Bun 1.4.5 it is slower than Ajv in 16 of the 18 workloads, taking 1.1–2.7
times as long, and 6.5 times on nested/2kB, whose timings on Bun spread from 45.44 to 110.26 µs.

## Serializer: measured, not shipped

The candidates were `JSON.stringify`, fast-json-stringify 8.0.0 (the reference, `fjs(schema)`) and a serializer
generated from the schema in the same way (`benchmark/json-serializer.js`). They were measured on the same six
shapes and three sizes, on Node.js 26, 24, 22 and Bun. A native serializer was neither built nor measured. Native
code reads each property through the V8 API, one call per property, without the inline caches that
`JSON.stringify` and generated JavaScript use. `JSON.stringify` already spends 33.7 ns per value on the array of
records at 100 kB (234.37 µs for 533 records, 6,949 values), so there was no room for a native serializer to win
clearly. That is a judgement, not a measurement.

What the numbers say (tables in [All numbers](#all-numbers), with min–max):

- On Node.js 26 (V8 14.6), `JSON.stringify` is the fastest or within 4% of the fastest in 16 of the 18 workloads.
  fast-json-stringify is slower than `JSON.stringify` in 17 of 18: by 6–19% in most, 56% on flat/100kB, and
  3.0× and 7.8× on nested/2kB and nested/100kB (3.58 ms against 459.72 µs). It is 2.9× faster on flat/2kB, an
  object of 100 keys, where `JSON.stringify` takes 11.91 µs and fast-json-stringify 4.06 µs.
- On Node.js 24 and 22 (V8 13.6 and 12.4), `JSON.stringify` takes 1.6–2.6 times as long as on Node.js 26 on small
  objects (flat/100B: 494 ns on 24, 479 ns on 22, 203 ns on 26). There fast-json-stringify wins the small objects
  (flat/100B: 170 ns on both) and the small array of numbers (numbers/100B: 258 ns against 936 ns on 24).
- On Bun, `JSON.stringify` wins everything but the arrays of numbers at 100 B and 2 kB.
- The generated candidate wins the small arrays of numbers. At 100 B it wins on every engine (Node.js 26: 327 ns
  against 496 ns). At 2 kB it wins on Node.js 24, 22 and Bun (Node.js 24: 8.47 µs against 16.32 µs). It loses them
  at 100 kB on every engine (Node.js 26: 1.10 ms against 479.32 µs). It also loses strings (2–4×), arrays of
  records and non-ASCII text on every engine.

None of them wins clearly on realistic objects (records with strings, numbers and nested objects) on all the
engines the addon supports. Each wins one shape on one engine and loses another. So nothing ships. The candidate
stays in `benchmark/json-serializer.js` for the numbers to be reproduced (see [Reproduce](#reproduce)).

## End to end

`benchmark/json-e2e.js` starts a uWS server in a child process pinned to one core. It loads the server from a
second core: 8 keep-alive connections, 16 pipelined requests each, the same valid body (an array of records, as the
array shape) on every request. Four routes answer `200 ok`, and are loaded in turns, 5 rounds of 2 s each:

- `/parse`: `JSON.parse(Buffer.from(body))`, no validation. This is the floor for a route that needs the value.
- `/parse-ajv`: `JSON.parse`, then Ajv's compiled validator.
- `/json-parse`: the `uWS.json` validator on the body, then `JSON.parse`.
- `/json`: the `uWS.json` validator only.

The server was 99–100% busy in every round, so the requests per second are the server's. Node.js 26.15.0, median
(min–max) of 5 rounds:

| body | /parse | /parse-ajv | /json-parse | /json | /json vs /parse-ajv |
|---|--:|--:|--:|--:|--:|
| 100B (183 B) | 141.4k/s (140.1k–144.2k) | 128.1k/s (127.0k–128.7k) | 104.8k/s (101.7k–108.4k) | 230.6k/s (223.9k–231.0k) | 1.80× |
| 1kB (1101 B) | 69.1k/s (69.0k–69.2k) | 56.3k/s (54.9k–56.7k) | 46.9k/s (45.1k–47.0k) | 110.3k/s (109.6k–111.1k) | 1.96× |
| 16kB (16097 B) | 7.6k/s (7.3k–7.6k) | 5.7k/s (5.7k–5.7k) | 4.6k/s (4.6k–4.6k) | 11.7k/s (11.7k–11.7k) | 2.05× |

The server's cpu time per request, in the same rounds: 4.31 µs for `/json` against 7.78 µs for `/parse-ajv` at
100 B, 9.02 µs against 17.69 µs at 1 kB, 85.56 µs against 174.83 µs at 16 kB.

The function-level gains carry through. A route that needs only the verdict serves 1.8–2.1× the requests (Node.js 24:
1.68–2.16×, 22: 1.61–2.09×). A route that needs the value is served best by `JSON.parse` and Ajv. On Bun, which runs
the JavaScript functions, `/json` serves 0.65–0.93× the requests of `/parse-ajv`. All engines:
[All numbers](#all-numbers).

## Findings

- **Node.js exports a simdjson of its own.** Node.js links simdjson and exports its symbols. With default
  visibility, the addon's references to simdjson's C++ symbols bound to Node's copy, which is another version. The
  first sign was a crash at exit on Node.js 22. UBSan then reported an invalid vptr. The addon's simdjson is now
  hidden: `-fvisibility=hidden` for `simdjson.cpp`, and `#pragma GCC visibility push(hidden)` around the
  `#include "simdjson.h"` and `src/Json.h`.
- **A keyed load in V8 can cost the length of the array.** `json.get` below 1 kB read an item with `value[index]`
  in a function that had seen arrays of many kinds. On Node.js 26 that load then took time in proportion to the
  length of an array of doubles: numbers/1kB took 5.88 µs against 4.33 µs for `JSON.parse` with own checks. Reading
  through `Array.prototype.at` (kept at load, called with `.call`) brought it to 4.44 µs.
- **Typing numbers once.** The validator first typed every number when the schema asked (integer or not, finite or
  not) by scanning its characters again. The grammar already scans them, so it now leaves the type in the slot of
  the closing-bracket table that numbers do not use. numbers/2kB went from 10.53 µs to 6.41 µs (Ajv on
  `JSON.parse`: 8.76 µs), and numbers/100kB from 595 µs to 381 µs (Ajv: 500 µs), in one run on Node.js 26 at the
  time; the final tables have 6.77 µs and 396.34 µs. `validate` alone stays within 4%.
- **Where Ajv 8.20.0 differs from its own spec, and what `uWS.json` does.**
  - `required: [""]` is not enforced by Ajv: its generated code assigns the missing name, `""`, inside the
    condition. `uWS.json` enforces it. The tests skip the comparison with Ajv for such schemas.
  - `properties: { "__proto__": ... }` is filtered out by Ajv. `uWS.json` refuses it at compile time rather than
    differ.
  - Ajv's deep equality (`enum`, `const`) calls a `toString` of the value, which a member of that name replaces, and
    it throws. The tests catch Ajv's throw.
  - Ajv's `strict: false` also turns `strictNumbers` off, so `Infinity` would pass `type: "number"`. The tests and
    the benchmark use `{ ownProperties: true, strictTypes: false, strictTuples: false }`, which keeps
    `strictNumbers`.
  - Where several members of an object fail, the addon reports the first in the text, and Ajv and `src/json.js`
    the first in their own order of keys (integer-like keys first). The verdicts are the same. The tests compare
    the errors only for texts without integer-like keys.

## Build

- simdjson 5.4.1 is pinned by commit (`e1aec421bdbb6c0c177ba2c7c8ebb353faa11f5b`). `build.c` fetches
  `singleheader/simdjson.h` and `simdjson.cpp` of that commit into `targets/` with curl, as it does with the Node.js
  headers. Nothing is vendored.
- Kernels: `-DSIMDJSON_IMPLEMENTATION_ICELAKE=0 -DSIMDJSON_IMPLEMENTATION_WESTMERE=0`. On x64 that leaves Haswell
  (AVX2, chosen at run time) and the fallback. The build keeps `-march=x86-64-v3`, which has no PCLMUL. simdjson
  enables PCLMUL for its Haswell kernel only, through its own target attributes. The fallback stays for processors
  without it. On arm64 the NEON kernel is the only one.
- `simdjson.cpp` is compiled once into `simdjson.o` with hidden visibility, and linked into each `.node`.
- `.node` size on linux x64 in bytes, built with the flags of `build.c` (`-flto -O3`, `-s`), by gcc 14.2 and by
  clang 18.1 (zig c++ over the libstdc++ of gcc 14, linked statically):

  | ABI | gcc before | gcc after | | clang before | clang after | |
  |---|--:|--:|--:|--:|--:|--:|
  | 127 (Node.js 22) | 7,349,576 | 7,776,456 | +426,880 (+5.8%) | 7,476,072 | 7,837,712 | +361,640 (+4.8%) |
  | 137 (Node.js 24) | 7,353,704 | 7,780,584 | +426,880 (+5.8%) | 7,477,320 | 7,839,088 | +361,768 (+4.8%) |
  | 147 (Node.js 26) | 7,361,896 | 7,788,744 | +426,848 (+5.8%) | 7,487,144 | 7,848,848 | +361,704 (+4.8%) |

- The cost to a program that does not use `uWS.json`: `require` of `dist/index.js` in a fresh process takes 6.36 ms
  (5.50–7.63) against 4.97 ms (3.43–5.33) before, and the resident memory after it is 46.0 MB against 45.4 MB
  (Node.js 26, clang builds, 21 processes each, interleaved). Loading the `.node` alone does not change (3.42 ms
  against 3.87 ms, inside the spread). The time is `src/json.js` (26.6 KB, 0.8 ms of it to compile), whose
  JavaScript `compile` only Bun runs.

- arm64 was cross-compiled with zig (`aarch64-linux-gnu`): `simdjson.cpp` (35 `arm64::` symbols, no fallback) and
  `src/Json.h` in a test addon. Neither was run, and the whole `addon.cpp` was not cross-compiled.

## Tests

`tests/json.js` needs nothing installed, and runs on Node.js 22, 24, 26 and Bun:

- edge-case tables for each function: every input form (string, `Buffer`, a `Uint8Array` at an offset,
  `ArrayBuffer`, `DataView`, `SharedArrayBuffer`), invalid UTF-8, lone surrogates, detached and resizable buffers,
  the pointers of RFC 6901, every keyword and the errors of the subset, deep and exponential schemas;
- a seeded random set (texts, mutations of them, pointers, schemas) checked against `JSON.parse`, and under Node.js
  against `src/json.js`;
- with Ajv (`JSON_TEST_MODULES=<a node_modules>`), every random schema's verdict compared with Ajv's
  (`ownProperties: true`). Without Ajv it says it skipped.

Results: 16,166 checks pass on Node.js 22.23.5, 24.23.0 and 26.15.0, and 7,018 on Bun 1.4.5 (6,496 without Ajv),
with `SEED=1 CASES=3000`. On Node.js they pass with the addon built by gcc 14.2 and by clang 18.1 (zig c++ over the
libstdc++ of gcc 14, as clang++-18 builds the release), and `src/Json.h` compiles without a warning under
`-Wall -Wextra` with both. The typings pass `tsc --strict` (TypeScript 5.9.3), with a file that uses them. The
native code also ran under ASan and UBSan: `src/Json.h` built alone into an addon with
`-fsanitize=address,undefined`, and `JSON_ADDON=<it> SEED=1..5 CASES=30000`. That is 148,207 to 149,038 checks per
seed, with 0 reports from the sanitizers and 0 failures.

## Reproduce

The numbers here were measured on an Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz, 3.8 GHz turbo), Linux 6.12. The
benchmark ran on two reserved physical cores (the process measured on one, the load of the end-to-end benchmark on
the other), with nothing else on them. The engines were Node.js 22.23.5, 24.23.0 and 26.15.0, and Bun 1.4.5. The
references were Ajv 8.20.0 and fast-json-stringify 8.0.0, installed outside the tree
(`npm install --ignore-scripts ajv@8.20.0 fast-json-stringify@8.0.0` in a directory of their own).

```bash
# the function level: one group per call, 9 rounds, the candidates interleaved
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js validate 100B,2kB,100kB,10MB
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js compile 100B,2kB,100kB
JSON_BENCH_MODULES=/path/to/node_modules NATIVE_GET=dist/uws_linux_x64_147.node \
  taskset -c 6 node benchmark/json.js get 100B,500B,1kB,2kB,100kB
JSON_BENCH_MODULES=/path/to/node_modules SERIALIZER=benchmark/json-serializer.js SERIALIZER_NAME=generated \
  taskset -c 6 node benchmark/json.js stringify 100B,2kB,100kB
bun benchmark/json.js validate 100B,2kB      # the same under Bun (no NATIVE_GET)

# end to end: the server pinned to one core (BENCH_SERVER_CPU), the load to another
BENCH_SERVER_CPU=6 JSON_BENCH_MODULES=/path/to/node_modules taskset -c 7 node benchmark/json-e2e.js 100B,1kB,16kB 2 5

# the cost of the require, in fresh processes: run it in this tree and in one without uWS.json, in turns
for i in $(seq 21); do
  taskset -c 6 node -e "const t = process.hrtime.bigint(); require('./dist/index.js');
    console.log(Number(process.hrtime.bigint() - t) / 1e6, process.memoryUsage().rss)"
done

# tests
JSON_TEST_MODULES=/path/to/node_modules node tests/json.js
```

The ASan and UBSan run used `src/Json.h` alone, in an addon of one file, `json-asan.cpp`:

```cpp
#include <v8.h>
#include <node.h>
#include "Json.h"
extern "C" NODE_MODULE_EXPORT void NODE_MODULE_INITIALIZER(v8::Local<v8::Object> exports, v8::Local<v8::Value> module, v8::Local<v8::Context> context) {
    v8::Isolate *isolate = v8::Isolate::GetCurrent();
    exports->Set(context, v8::String::NewFromUtf8Literal(isolate, "json"), Json::init(isolate)).Check();
}
```

```bash
F="-fsanitize=address,undefined -fno-omit-frame-pointer -g -O1 -march=x86-64-v3 -std=c++20 -fPIC -DSIMDJSON_IMPLEMENTATION_ICELAKE=0 -DSIMDJSON_IMPLEMENTATION_WESTMERE=0"
g++ $F -fvisibility=hidden -fvisibility-inlines-hidden -I targets -c targets/simdjson.cpp -o simdjson-asan.o
g++ $F -shared -I targets/node-v26.0.0/include/node -I targets -I src json-asan.cpp simdjson-asan.o -o json-asan.node
for seed in 1 2 3 4 5; do
  LD_PRELOAD=$(gcc -print-file-name=libasan.so):$(gcc -print-file-name=libubsan.so) ASAN_OPTIONS=detect_leaks=0 \
    JSON_ADDON=$PWD/json-asan.node JSON_TEST_MODULES=/path/to/node_modules SEED=$seed CASES=30000 node tests/json.js
done
```

## All numbers

Medians of 9 rounds per call, after 2 rounds of warm-up. The ratio columns divide the reference by `uWS.json`:
`2.0×` is twice as fast, `1/1.5` is 1.5 times as slow. For get, "vs own" compares with `JSON.parse` and reading the
two values with own-member checks, which is what `get` guarantees. "addon get" is the addon's `get` called directly,
without the 1 kB threshold. The end-to-end cells are requests per second and the server's cpu time per request.

### validate, node 26.15.0, 9 rounds

| workload | bytes | JSON.parse(buf.toString()) | json.validate(buf) | | JSON.parse(string) | json.validate(string) | |
|---|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 862 ns (856 ns–878 ns) | 250 ns (249 ns–489 ns) | 3.4× | 666 ns (657 ns–939 ns) | 330 ns (329 ns–514 ns) | 2.0× |
| nested/100B | 60 | 779 ns (776 ns–801 ns) | 207 ns (206 ns–338 ns) | 3.8× | 621 ns (618 ns–626 ns) | 348 ns (347 ns–351 ns) | 1.8× |
| array/100B | 183 | 1.76 µs (1.75 µs–1.77 µs) | 415 ns (413 ns–457 ns) | 4.2× | 1.58 µs (1.56 µs–1.62 µs) | 513 ns (510 ns–517 ns) | 3.1× |
| numbers/100B | 103 | 766 ns (764 ns–768 ns) | 307 ns (307 ns–308 ns) | 2.5× | 604 ns (601 ns–608 ns) | 376 ns (367 ns–383 ns) | 1.6× |
| strings/100B | 88 | 462 ns (461 ns–468 ns) | 157 ns (156 ns–157 ns) | 2.9× | 319 ns (316 ns–322 ns) | 241 ns (241 ns–242 ns) | 1.3× |
| unicode/100B | 231 | 2.10 µs (2.09 µs–2.12 µs) | 459 ns (457 ns–469 ns) | 4.6× | 1.64 µs (1.62 µs–1.65 µs) | 1.13 µs (1.13 µs–1.13 µs) | 1.5× |
| flat/2kB | 1671 | 9.71 µs (9.63 µs–9.77 µs) | 3.36 µs (3.34 µs–3.37 µs) | 2.9× | 9.17 µs (9.15 µs–9.25 µs) | 3.56 µs (3.54 µs–3.57 µs) | 2.6× |
| nested/2kB | 2455 | 23.03 µs (22.88 µs–23.36 µs) | 5.38 µs (5.37 µs–5.42 µs) | 4.3× | 22.39 µs (22.31 µs–22.70 µs) | 5.62 µs (5.61 µs–5.64 µs) | 4.0× |
| array/2kB | 2023 | 15.29 µs (15.17 µs–16.34 µs) | 3.72 µs (3.70 µs–3.73 µs) | 4.1× | 14.61 µs (14.50 µs–14.74 µs) | 3.94 µs (3.92 µs–3.97 µs) | 3.7× |
| numbers/2kB | 2000 | 8.24 µs (8.18 µs–8.32 µs) | 5.06 µs (5.02 µs–5.39 µs) | 1.6× | 7.83 µs (7.79 µs–7.95 µs) | 5.27 µs (5.26 µs–5.30 µs) | 1.5× |
| strings/2kB | 2016 | 4.85 µs (4.81 µs–5.68 µs) | 1.77 µs (1.77 µs–1.79 µs) | 2.7× | 4.52 µs (4.46 µs–4.92 µs) | 1.95 µs (1.95 µs–1.97 µs) | 2.3× |
| unicode/2kB | 2407 | 17.95 µs (17.85 µs–19.29 µs) | 4.13 µs (4.12 µs–4.19 µs) | 4.3× | 15.08 µs (15.05 µs–15.20 µs) | 10.11 µs (10.04 µs–10.76 µs) | 1.5× |
| flat/100kB | 92993 | 1.29 ms (1.28 ms–1.31 ms) | 156.23 µs (155.93 µs–157.35 µs) | 8.3× | 1.29 ms (1.27 ms–1.31 ms) | 169.05 µs (168.79 µs–180.55 µs) | 7.6× |
| nested/100kB | 163665 | 1.54 ms (1.54 ms–1.64 ms) | 367.51 µs (366.29 µs–370.08 µs) | 4.2× | 1.52 ms (1.50 ms–1.62 ms) | 393.19 µs (392.39 µs–421.30 µs) | 3.9× |
| array/100kB | 100022 | 771.32 µs (766.84 µs–1.42 ms) | 197.35 µs (196.26 µs–322.60 µs) | 3.9× | 754.47 µs (735.34 µs–1.41 ms) | 212.27 µs (211.25 µs–317.18 µs) | 3.6× |
| numbers/100kB | 100002 | 484.58 µs (476.81 µs–523.19 µs) | 309.80 µs (309.08 µs–310.29 µs) | 1.6× | 471.01 µs (466.24 µs–550.39 µs) | 324.22 µs (323.76 µs–406.67 µs) | 1.5× |
| strings/100kB | 100025 | 287.92 µs (284.79 µs–342.78 µs) | 138.51 µs (138.25 µs–141.52 µs) | 2.1× | 274.14 µs (272.93 µs–370.99 µs) | 151.08 µs (150.39 µs–177.78 µs) | 1.8× |
| unicode/100kB | 119304 | 920.88 µs (905.86 µs–1.02 ms) | 228.73 µs (228.26 µs–235.87 µs) | 4.0× | 768.70 µs (755.30 µs–816.18 µs) | 582.76 µs (581.35 µs–586.06 µs) | 1.3× |
| flat/10MB | 10299236 | 185.58 ms (170.62 ms–357.35 ms) | 18.13 ms (18.07 ms–18.32 ms) | 10.2× | 177.60 ms (165.86 ms–191.86 ms) | 20.87 ms (20.58 ms–21.13 ms) | 8.5× |
| nested/10MB | 10478098 | 118.72 ms (116.73 ms–138.61 ms) | 26.13 ms (23.67 ms–28.80 ms) | 4.5× | 116.15 ms (96.12 ms–117.36 ms) | 29.02 ms (26.52 ms–30.72 ms) | 4.0× |
| array/10MB | 10000045 | 74.73 ms (73.33 ms–148.43 ms) | 21.53 ms (21.22 ms–24.44 ms) | 3.5× | 71.98 ms (71.59 ms–73.28 ms) | 23.97 ms (23.80 ms–26.89 ms) | 3.0× |
| numbers/10MB | 9999999 | 50.23 ms (48.83 ms–82.27 ms) | 33.10 ms (32.98 ms–48.36 ms) | 1.5× | 48.25 ms (47.35 ms–77.73 ms) | 35.95 ms (35.44 ms–38.02 ms) | 1.3× |
| strings/10MB | 10000002 | 32.26 ms (28.94 ms–87.27 ms) | 15.64 ms (14.59 ms–16.80 ms) | 2.1× | 27.85 ms (27.72 ms–31.43 ms) | 18.26 ms (17.15 ms–20.17 ms) | 1.5× |
| unicode/10MB | 11900841 | 98.04 ms (96.38 ms–173.28 ms) | 24.16 ms (24.01 ms–36.05 ms) | 4.1× | 84.70 ms (73.73 ms–85.54 ms) | 60.24 ms (59.68 ms–61.10 ms) | 1.4× |

### validate, node 24.23.0, 9 rounds

| workload | bytes | JSON.parse(buf.toString()) | json.validate(buf) | | JSON.parse(string) | json.validate(string) | |
|---|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 802 ns (795 ns–1.10 µs) | 256 ns (254 ns–530 ns) | 3.1× | 648 ns (643 ns–938 ns) | 330 ns (328 ns–565 ns) | 2.0× |
| nested/100B | 60 | 707 ns (706 ns–715 ns) | 213 ns (212 ns–347 ns) | 3.3× | 573 ns (572 ns–652 ns) | 279 ns (278 ns–307 ns) | 2.1× |
| array/100B | 183 | 1.76 µs (1.74 µs–1.76 µs) | 415 ns (415 ns–416 ns) | 4.2× | 1.57 µs (1.57 µs–1.93 µs) | 527 ns (526 ns–561 ns) | 3.0× |
| numbers/100B | 103 | 713 ns (709 ns–716 ns) | 310 ns (309 ns–380 ns) | 2.3× | 565 ns (563 ns–569 ns) | 396 ns (396 ns–399 ns) | 1.4× |
| strings/100B | 88 | 469 ns (466 ns–601 ns) | 167 ns (167 ns–186 ns) | 2.8× | 327 ns (326 ns–337 ns) | 240 ns (239 ns–243 ns) | 1.4× |
| unicode/100B | 231 | 2.09 µs (2.09 µs–2.62 µs) | 465 ns (464 ns–465 ns) | 4.5× | 1.59 µs (1.58 µs–1.60 µs) | 1.25 µs (1.24 µs–1.26 µs) | 1.3× |
| flat/2kB | 1671 | 9.51 µs (9.44 µs–10.42 µs) | 3.36 µs (3.34 µs–3.70 µs) | 2.8× | 8.99 µs (8.98 µs–10.97 µs) | 3.99 µs (3.98 µs–4.28 µs) | 2.3× |
| nested/2kB | 2455 | 23.29 µs (23.16 µs–28.59 µs) | 5.39 µs (5.37 µs–5.45 µs) | 4.3× | 22.69 µs (22.64 µs–24.56 µs) | 6.29 µs (6.27 µs–6.31 µs) | 3.6× |
| array/2kB | 2023 | 16.03 µs (15.88 µs–19.81 µs) | 3.79 µs (3.77 µs–3.83 µs) | 4.2× | 15.55 µs (15.40 µs–16.03 µs) | 4.58 µs (4.56 µs–4.59 µs) | 3.4× |
| numbers/2kB | 2000 | 8.54 µs (8.43 µs–10.32 µs) | 4.98 µs (4.94 µs–5.00 µs) | 1.7× | 8.10 µs (8.06 µs–8.18 µs) | 5.71 µs (5.70 µs–5.88 µs) | 1.4× |
| strings/2kB | 2016 | 5.02 µs (4.96 µs–5.10 µs) | 1.78 µs (1.77 µs–2.19 µs) | 2.8× | 4.60 µs (4.59 µs–4.62 µs) | 2.50 µs (2.49 µs–2.64 µs) | 1.8× |
| unicode/2kB | 2407 | 18.39 µs (18.07 µs–18.57 µs) | 4.18 µs (4.16 µs–5.83 µs) | 4.4× | 15.34 µs (15.13 µs–27.35 µs) | 12.76 µs (12.71 µs–20.20 µs) | 1.2× |
| flat/100kB | 92993 | 1.50 ms (1.50 ms–1.53 ms) | 156.67 µs (156.20 µs–185.49 µs) | 9.6× | 1.49 ms (1.47 ms–1.51 ms) | 196.64 µs (196.28 µs–199.08 µs) | 7.6× |
| nested/100kB | 163665 | 1.70 ms (1.64 ms–1.87 ms) | 367.19 µs (366.80 µs–433.72 µs) | 4.6× | 1.55 ms (1.52 ms–1.69 ms) | 438.48 µs (437.43 µs–445.28 µs) | 3.5× |
| array/100kB | 100022 | 799.85 µs (794.80 µs–985.02 µs) | 196.77 µs (196.27 µs–197.58 µs) | 4.1× | 781.93 µs (769.23 µs–799.84 µs) | 240.09 µs (239.40 µs–243.27 µs) | 3.3× |
| numbers/100kB | 100002 | 495.87 µs (493.65 µs–582.62 µs) | 309.79 µs (309.29 µs–310.41 µs) | 1.6× | 480.84 µs (477.01 µs–498.60 µs) | 353.31 µs (352.43 µs–357.67 µs) | 1.4× |
| strings/100kB | 100025 | 288.59 µs (286.25 µs–318.87 µs) | 138.96 µs (138.46 µs–154.06 µs) | 2.1× | 273.28 µs (272.87 µs–320.04 µs) | 180.42 µs (180.05 µs–187.34 µs) | 1.5× |
| unicode/100kB | 119304 | 1.06 ms (1.05 ms–1.09 ms) | 228.27 µs (228.00 µs–273.48 µs) | 4.6× | 783.62 µs (781.21 µs–832.50 µs) | 726.92 µs (725.19 µs–755.01 µs) | 1.1× |
| flat/10MB | 10299236 | 202.81 ms (191.99 ms–396.47 ms) | 19.13 ms (18.09 ms–23.14 ms) | 10.6× | 216.34 ms (188.90 ms–254.36 ms) | 23.44 ms (23.07 ms–27.24 ms) | 9.2× |
| nested/10MB | 10478098 | 108.94 ms (98.34 ms–189.23 ms) | 26.53 ms (24.15 ms–26.70 ms) | 4.1× | 98.23 ms (97.05 ms–123.05 ms) | 31.72 ms (31.59 ms–33.99 ms) | 3.1× |
| array/10MB | 10000045 | 77.51 ms (76.71 ms–157.78 ms) | 20.78 ms (19.59 ms–25.28 ms) | 3.7× | 77.87 ms (75.83 ms–125.44 ms) | 25.67 ms (24.56 ms–32.57 ms) | 3.0× |
| numbers/10MB | 9999999 | 52.25 ms (50.69 ms–100.37 ms) | 32.05 ms (31.09 ms–35.91 ms) | 1.6× | 49.55 ms (49.28 ms–49.91 ms) | 36.92 ms (36.23 ms–38.55 ms) | 1.3× |
| strings/10MB | 10000002 | 30.06 ms (28.78 ms–84.24 ms) | 15.00 ms (14.53 ms–18.62 ms) | 2.0× | 30.90 ms (28.02 ms–35.21 ms) | 20.24 ms (19.55 ms–22.31 ms) | 1.5× |
| unicode/10MB | 11900841 | 105.01 ms (88.26 ms–179.41 ms) | 24.31 ms (22.63 ms–24.49 ms) | 4.3× | 77.39 ms (76.27 ms–103.16 ms) | 74.52 ms (72.73 ms–77.92 ms) | 1.0× |

### validate, node 22.23.5, 9 rounds

| workload | bytes | JSON.parse(buf.toString()) | json.validate(buf) | | JSON.parse(string) | json.validate(string) | |
|---|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 840 ns (831 ns–865 ns) | 260 ns (260 ns–458 ns) | 3.2× | 674 ns (670 ns–712 ns) | 377 ns (376 ns–644 ns) | 1.8× |
| nested/100B | 60 | 806 ns (797 ns–823 ns) | 218 ns (217 ns–327 ns) | 3.7× | 646 ns (630 ns–768 ns) | 332 ns (331 ns–334 ns) | 1.9× |
| array/100B | 183 | 1.88 µs (1.86 µs–1.91 µs) | 428 ns (426 ns–445 ns) | 4.4× | 1.67 µs (1.65 µs–1.69 µs) | 600 ns (592 ns–614 ns) | 2.8× |
| numbers/100B | 103 | 963 ns (946 ns–991 ns) | 320 ns (320 ns–321 ns) | 3.0× | 775 ns (769 ns–785 ns) | 440 ns (440 ns–441 ns) | 1.8× |
| strings/100B | 88 | 494 ns (491 ns–500 ns) | 169 ns (169 ns–180 ns) | 2.9× | 356 ns (355 ns–357 ns) | 287 ns (287 ns–289 ns) | 1.2× |
| unicode/100B | 231 | 2.73 µs (2.70 µs–2.76 µs) | 470 ns (468 ns–471 ns) | 5.8× | 1.61 µs (1.59 µs–1.61 µs) | 1.01 µs (989 ns–1.04 µs) | 1.6× |
| flat/2kB | 1671 | 9.56 µs (9.48 µs–9.60 µs) | 3.37 µs (3.36 µs–3.39 µs) | 2.8× | 9.02 µs (8.92 µs–9.25 µs) | 3.93 µs (3.92 µs–5.05 µs) | 2.3× |
| nested/2kB | 2455 | 23.86 µs (23.77 µs–27.48 µs) | 5.39 µs (5.37 µs–6.97 µs) | 4.4× | 23.13 µs (23.00 µs–23.26 µs) | 6.27 µs (6.24 µs–6.29 µs) | 3.7× |
| array/2kB | 2023 | 16.50 µs (16.26 µs–20.22 µs) | 3.75 µs (3.74 µs–4.18 µs) | 4.4× | 15.76 µs (15.59 µs–18.73 µs) | 4.39 µs (4.39 µs–4.42 µs) | 3.6× |
| numbers/2kB | 2000 | 11.50 µs (11.45 µs–12.99 µs) | 5.00 µs (4.95 µs–5.14 µs) | 2.3× | 10.83 µs (10.78 µs–10.89 µs) | 5.68 µs (5.64 µs–5.71 µs) | 1.9× |
| strings/2kB | 2016 | 5.30 µs (5.18 µs–5.34 µs) | 1.76 µs (1.76 µs–1.76 µs) | 3.0× | 4.77 µs (4.68 µs–5.13 µs) | 2.45 µs (2.45 µs–2.47 µs) | 1.9× |
| unicode/2kB | 2407 | 25.78 µs (25.68 µs–27.56 µs) | 4.11 µs (4.08 µs–4.13 µs) | 6.3× | 15.01 µs (14.95 µs–15.60 µs) | 10.18 µs (10.07 µs–13.23 µs) | 1.5× |
| flat/100kB | 92993 | 1.51 ms (1.48 ms–1.52 ms) | 154.95 µs (154.81 µs–155.18 µs) | 9.7× | 1.52 ms (1.48 ms–1.53 ms) | 185.28 µs (184.67 µs–186.11 µs) | 8.2× |
| nested/100kB | 163665 | 1.70 ms (1.67 ms–1.85 ms) | 367.08 µs (365.37 µs–370.30 µs) | 4.6× | 1.57 ms (1.53 ms–1.66 ms) | 421.97 µs (420.91 µs–427.61 µs) | 3.7× |
| array/100kB | 100022 | 796.76 µs (787.46 µs–815.24 µs) | 197.19 µs (196.84 µs–197.75 µs) | 4.0× | 774.72 µs (762.89 µs–778.32 µs) | 229.69 µs (228.89 µs–230.15 µs) | 3.4× |
| numbers/100kB | 100002 | 706.87 µs (702.51 µs–767.26 µs) | 309.42 µs (308.58 µs–323.72 µs) | 2.3× | 688.94 µs (676.37 µs–723.94 µs) | 342.55 µs (341.83 µs–357.39 µs) | 2.0× |
| strings/100kB | 100025 | 296.20 µs (295.29 µs–356.52 µs) | 138.63 µs (138.53 µs–138.90 µs) | 2.1× | 280.58 µs (278.27 µs–283.08 µs) | 170.50 µs (170.09 µs–171.16 µs) | 1.6× |
| unicode/100kB | 119304 | 1.50 ms (1.50 ms–1.61 ms) | 227.42 µs (226.90 µs–309.42 µs) | 6.6× | 800.23 µs (763.64 µs–1.01 ms) | 641.74 µs (621.42 µs–712.81 µs) | 1.2× |
| flat/10MB | 10299236 | 194.22 ms (184.02 ms–204.04 ms) | 17.93 ms (17.88 ms–17.99 ms) | 10.8× | 188.89 ms (184.41 ms–211.77 ms) | 22.64 ms (22.41 ms–22.89 ms) | 8.3× |
| nested/10MB | 10478098 | 138.09 ms (135.75 ms–150.07 ms) | 25.68 ms (25.62 ms–27.22 ms) | 5.4× | 134.13 ms (131.87 ms–250.71 ms) | 30.42 ms (30.24 ms–42.99 ms) | 4.4× |
| array/10MB | 10000045 | 79.89 ms (78.36 ms–82.00 ms) | 21.27 ms (21.17 ms–21.51 ms) | 3.8× | 75.17 ms (75.07 ms–75.31 ms) | 25.49 ms (25.31 ms–25.80 ms) | 2.9× |
| numbers/10MB | 9999999 | 92.25 ms (91.56 ms–92.54 ms) | 32.91 ms (32.86 ms–32.97 ms) | 2.8× | 67.33 ms (66.56 ms–67.76 ms) | 37.51 ms (37.09 ms–37.69 ms) | 1.8× |
| strings/10MB | 10000002 | 34.21 ms (33.60 ms–38.02 ms) | 15.68 ms (15.64 ms–16.59 ms) | 2.2× | 30.67 ms (30.19 ms–33.51 ms) | 20.00 ms (19.90 ms–29.47 ms) | 1.5× |
| unicode/10MB | 11900841 | 177.29 ms (166.51 ms–281.04 ms) | 24.18 ms (24.04 ms–35.84 ms) | 7.3× | 112.47 ms (103.55 ms–115.67 ms) | 62.80 ms (62.42 ms–63.78 ms) | 1.8× |

### validate, bun 1.4.5, 9 rounds

| workload | bytes | JSON.parse(buf.toString()) | json.validate(buf) | | JSON.parse(string) | json.validate(string) | |
|---|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 333 ns (324 ns–341 ns) | 351 ns (349 ns–364 ns) | 1/1.1 | 221 ns (220 ns–223 ns) | 228 ns (224 ns–233 ns) | 1/1.0 |
| nested/100B | 60 | 311 ns (306 ns–315 ns) | 328 ns (325 ns–332 ns) | 1/1.1 | 213 ns (210 ns–217 ns) | 233 ns (221 ns–237 ns) | 1/1.1 |
| array/100B | 183 | 659 ns (653 ns–668 ns) | 683 ns (672 ns–700 ns) | 1/1.0 | 536 ns (533 ns–546 ns) | 546 ns (534 ns–552 ns) | 1/1.0 |
| numbers/100B | 103 | 590 ns (581 ns–667 ns) | 615 ns (605 ns–643 ns) | 1/1.0 | 474 ns (468 ns–511 ns) | 485 ns (481 ns–490 ns) | 1/1.0 |
| strings/100B | 88 | 292 ns (291 ns–297 ns) | 305 ns (302 ns–311 ns) | 1/1.0 | 195 ns (193 ns–199 ns) | 191 ns (190 ns–195 ns) | 1.0× |
| unicode/100B | 231 | 1.11 µs (1.08 µs–1.24 µs) | 1.16 µs (1.13 µs–1.25 µs) | 1/1.0 | 594 ns (586 ns–602 ns) | 688 ns (683 ns–712 ns) | 1/1.2 |
| flat/2kB | 1671 | 3.56 µs (3.49 µs–4.31 µs) | 3.58 µs (3.50 µs–3.66 µs) | 1/1.0 | 3.26 µs (3.21 µs–3.34 µs) | 3.26 µs (3.21 µs–3.61 µs) | 1.0× |
| nested/2kB | 2455 | 6.52 µs (6.42 µs–7.49 µs) | 6.52 µs (6.42 µs–7.01 µs) | 1.0× | 6.00 µs (5.92 µs–6.06 µs) | 6.01 µs (5.97 µs–6.18 µs) | 1/1.0 |
| array/2kB | 2023 | 5.74 µs (5.70 µs–5.82 µs) | 5.81 µs (5.68 µs–6.01 µs) | 1/1.0 | 5.27 µs (5.25 µs–5.34 µs) | 5.27 µs (5.20 µs–5.33 µs) | 1.0× |
| numbers/2kB | 2000 | 7.56 µs (7.48 µs–7.75 µs) | 7.53 µs (7.46 µs–7.63 µs) | 1.0× | 7.15 µs (7.08 µs–7.20 µs) | 7.13 µs (7.07 µs–7.21 µs) | 1.0× |
| strings/2kB | 2016 | 4.43 µs (4.38 µs–4.51 µs) | 4.00 µs (3.92 µs–4.52 µs) | 1.1× | 3.95 µs (3.86 µs–4.45 µs) | 3.49 µs (3.46 µs–3.64 µs) | 1.1× |
| unicode/2kB | 2407 | 8.36 µs (8.31 µs–8.42 µs) | 8.62 µs (8.56 µs–9.86 µs) | 1/1.0 | 5.54 µs (5.42 µs–5.72 µs) | 5.82 µs (5.80 µs–5.92 µs) | 1/1.1 |
| flat/100kB | 92993 | 1.22 ms (1.12 ms–1.27 ms) | 1.19 ms (1.13 ms–1.26 ms) | 1.0× | 1.16 ms (1.13 ms–1.21 ms) | 1.18 ms (1.15 ms–1.40 ms) | 1/1.0 |
| nested/100kB | 163665 | 533.43 µs (512.71 µs–573.45 µs) | 530.21 µs (513.03 µs–584.88 µs) | 1.0× | 495.35 µs (490.73 µs–552.94 µs) | 497.24 µs (488.42 µs–502.93 µs) | 1/1.0 |
| array/100kB | 100022 | 569.50 µs (517.22 µs–636.92 µs) | 551.99 µs (522.64 µs–609.69 µs) | 1.0× | 544.85 µs (521.85 µs–587.90 µs) | 558.18 µs (542.79 µs–579.75 µs) | 1/1.0 |
| numbers/100kB | 100002 | 507.10 µs (500.08 µs–567.77 µs) | 508.61 µs (504.70 µs–540.62 µs) | 1/1.0 | 489.01 µs (485.97 µs–490.55 µs) | 486.37 µs (481.51 µs–489.69 µs) | 1.0× |
| strings/100kB | 100025 | 363.86 µs (350.43 µs–423.84 µs) | 354.80 µs (342.15 µs–389.96 µs) | 1.0× | 357.03 µs (337.16 µs–371.34 µs) | 349.88 µs (330.95 µs–363.48 µs) | 1.0× |
| unicode/100kB | 119304 | 641.78 µs (619.59 µs–695.99 µs) | 648.97 µs (624.16 µs–748.52 µs) | 1/1.0 | 492.76 µs (471.00 µs–509.60 µs) | 512.83 µs (484.77 µs–534.58 µs) | 1/1.0 |
| flat/10MB | 10299236 | 204.04 ms (187.02 ms–237.14 ms) | 199.12 ms (186.33 ms–210.21 ms) | 1.0× | 186.51 ms (178.64 ms–222.67 ms) | 185.07 ms (176.02 ms–188.56 ms) | 1.0× |
| nested/10MB | 10478098 | 36.30 ms (32.54 ms–45.66 ms) | 32.79 ms (32.05 ms–60.47 ms) | 1.1× | 32.47 ms (30.91 ms–64.05 ms) | 36.76 ms (30.82 ms–68.55 ms) | 1/1.1 |
| array/10MB | 10000045 | 61.24 ms (54.05 ms–68.89 ms) | 59.22 ms (56.91 ms–99.38 ms) | 1.0× | 53.46 ms (52.20 ms–69.72 ms) | 52.17 ms (51.42 ms–79.90 ms) | 1.0× |
| numbers/10MB | 9999999 | 60.12 ms (58.23 ms–72.22 ms) | 58.23 ms (50.71 ms–61.52 ms) | 1.0× | 51.61 ms (48.80 ms–53.59 ms) | 51.54 ms (48.43 ms–51.83 ms) | 1.0× |
| strings/10MB | 10000002 | 43.07 ms (36.89 ms–79.03 ms) | 39.18 ms (35.19 ms–45.60 ms) | 1.1× | 34.30 ms (31.59 ms–37.39 ms) | 34.21 ms (31.85 ms–43.30 ms) | 1.0× |
| unicode/10MB | 11900841 | 76.16 ms (64.87 ms–112.08 ms) | 76.72 ms (67.46 ms–78.28 ms) | 1/1.0 | 52.10 ms (51.27 ms–66.90 ms) | 54.16 ms (53.37 ms–61.91 ms) | 1/1.0 |

### compile, node 26.15.0, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 1.00 µs (1000 ns–1.32 µs) | 508 ns (507 ns–854 ns) | 2.0× | 1.46 µs (1.44 µs–1.83 µs) | 1/1.5 |
| nested/100B | 60 | 943 ns (921 ns–1.03 µs) | 482 ns (479 ns–794 ns) | 2.0× | 1.38 µs (1.34 µs–1.53 µs) | 1/1.5 |
| array/100B | 183 | 2.30 µs (2.27 µs–2.36 µs) | 1.01 µs (1.01 µs–1.11 µs) | 2.3× | 3.01 µs (2.99 µs–4.65 µs) | 1/1.3 |
| numbers/100B | 103 | 804 ns (802 ns–831 ns) | 452 ns (451 ns–626 ns) | 1.8× | 1.36 µs (1.36 µs–1.61 µs) | 1/1.7 |
| strings/100B | 88 | 487 ns (485 ns–495 ns) | 241 ns (241 ns–249 ns) | 2.0× | 810 ns (808 ns–822 ns) | 1/1.7 |
| unicode/100B | 231 | 2.80 µs (2.79 µs–2.82 µs) | 1.09 µs (1.09 µs–1.09 µs) | 2.6× | 3.72 µs (3.69 µs–3.74 µs) | 1/1.3 |
| flat/2kB | 1671 | 19.91 µs (19.56 µs–27.52 µs) | 9.69 µs (9.61 µs–10.48 µs) | 2.1× | 20.08 µs (19.75 µs–28.65 µs) | 1/1.0 |
| nested/2kB | 2455 | 31.21 µs (30.93 µs–31.64 µs) | 15.42 µs (15.37 µs–15.70 µs) | 2.0× | 39.10 µs (38.92 µs–39.41 µs) | 1/1.3 |
| array/2kB | 2023 | 20.51 µs (20.35 µs–20.80 µs) | 9.56 µs (9.53 µs–9.87 µs) | 2.1× | 25.08 µs (24.99 µs–25.37 µs) | 1/1.2 |
| numbers/2kB | 2000 | 8.42 µs (8.38 µs–8.56 µs) | 6.77 µs (6.75 µs–6.80 µs) | 1.2× | 15.35 µs (15.23 µs–15.52 µs) | 1/1.8 |
| strings/2kB | 2016 | 4.95 µs (4.93 µs–5.36 µs) | 2.49 µs (2.48 µs–2.68 µs) | 2.0× | 7.60 µs (7.55 µs–7.78 µs) | 1/1.5 |
| unicode/2kB | 2407 | 27.16 µs (23.25 µs–54.30 µs) | 10.04 µs (9.99 µs–16.75 µs) | 2.7× | 29.02 µs (28.73 µs–29.75 µs) | 1/1.1 |
| flat/100kB | 92993 | 1.99 ms (1.98 ms–2.00 ms) | 373.47 µs (372.76 µs–375.03 µs) | 5.3× | 1.71 ms (1.70 ms–1.78 ms) | 1.2× |
| nested/100kB | 163665 | 2.31 ms (2.04 ms–4.81 ms) | 1.05 ms (1.04 ms–1.39 ms) | 2.2× | 2.59 ms (2.59 ms–2.64 ms) | 1/1.1 |
| array/100kB | 100022 | 1.01 ms (1.01 ms–1.03 ms) | 482.67 µs (481.42 µs–484.52 µs) | 2.1× | 1.24 ms (1.24 ms–1.28 ms) | 1/1.2 |
| numbers/100kB | 100002 | 492.04 µs (488.50 µs–496.43 µs) | 396.34 µs (395.56 µs–397.30 µs) | 1.2× | 887.86 µs (880.41 µs–903.09 µs) | 1/1.8 |
| strings/100kB | 100025 | 289.13 µs (288.07 µs–294.37 µs) | 170.03 µs (169.73 µs–171.63 µs) | 1.7× | 468.68 µs (467.05 µs–488.11 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.36 ms (1.24 ms–2.70 ms) | 531.34 µs (530.02 µs–533.05 µs) | 2.6× | 1.47 ms (1.45 ms–1.71 ms) | 1/1.1 |

### compile, node 24.23.0, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 1.01 µs (998 ns–1.05 µs) | 527 ns (522 ns–872 ns) | 1.9× | 1.37 µs (1.36 µs–2.08 µs) | 1/1.4 |
| nested/100B | 60 | 937 ns (922 ns–1.03 µs) | 498 ns (496 ns–853 ns) | 1.9× | 1.34 µs (1.30 µs–2.22 µs) | 1/1.4 |
| array/100B | 183 | 2.35 µs (2.33 µs–2.40 µs) | 1.05 µs (1.05 µs–1.10 µs) | 2.2× | 2.96 µs (2.94 µs–2.97 µs) | 1/1.3 |
| numbers/100B | 103 | 743 ns (738 ns–771 ns) | 451 ns (449 ns–460 ns) | 1.6× | 1.29 µs (1.29 µs–1.30 µs) | 1/1.7 |
| strings/100B | 88 | 494 ns (486 ns–600 ns) | 240 ns (239 ns–245 ns) | 2.1× | 787 ns (778 ns–825 ns) | 1/1.6 |
| unicode/100B | 231 | 2.70 µs (2.68 µs–2.75 µs) | 1.10 µs (1.10 µs–1.11 µs) | 2.5× | 3.54 µs (3.51 µs–3.56 µs) | 1/1.3 |
| flat/2kB | 1671 | 19.45 µs (19.17 µs–20.04 µs) | 9.68 µs (9.66 µs–9.73 µs) | 2.0× | 20.05 µs (19.72 µs–24.58 µs) | 1/1.0 |
| nested/2kB | 2455 | 32.54 µs (31.87 µs–34.81 µs) | 15.81 µs (15.77 µs–16.89 µs) | 2.1× | 39.91 µs (39.53 µs–48.59 µs) | 1/1.2 |
| array/2kB | 2023 | 21.41 µs (21.18 µs–21.53 µs) | 9.69 µs (9.67 µs–9.87 µs) | 2.2× | 26.05 µs (25.93 µs–26.58 µs) | 1/1.2 |
| numbers/2kB | 2000 | 8.62 µs (8.47 µs–8.78 µs) | 6.76 µs (6.75 µs–6.90 µs) | 1.3× | 15.80 µs (15.69 µs–15.95 µs) | 1/1.8 |
| strings/2kB | 2016 | 5.05 µs (5.01 µs–5.98 µs) | 2.50 µs (2.49 µs–2.65 µs) | 2.0× | 7.67 µs (7.61 µs–8.61 µs) | 1/1.5 |
| unicode/2kB | 2407 | 26.63 µs (25.80 µs–81.02 µs) | 10.26 µs (10.22 µs–14.32 µs) | 2.6× | 29.49 µs (29.33 µs–30.25 µs) | 1/1.1 |
| flat/100kB | 92993 | 2.37 ms (2.31 ms–2.49 ms) | 374.89 µs (373.51 µs–387.64 µs) | 6.3× | 1.91 ms (1.90 ms–1.96 ms) | 1.2× |
| nested/100kB | 163665 | 2.47 ms (2.21 ms–5.43 ms) | 1.07 ms (1.06 ms–1.16 ms) | 2.3× | 2.76 ms (2.74 ms–2.84 ms) | 1/1.1 |
| array/100kB | 100022 | 1.20 ms (1.17 ms–1.22 ms) | 497.04 µs (486.61 µs–590.00 µs) | 2.4× | 1.33 ms (1.29 ms–1.36 ms) | 1/1.1 |
| numbers/100kB | 100002 | 507.25 µs (504.74 µs–901.94 µs) | 396.61 µs (395.22 µs–398.94 µs) | 1.3× | 897.63 µs (894.38 µs–917.15 µs) | 1/1.8 |
| strings/100kB | 100025 | 300.18 µs (293.74 µs–337.91 µs) | 170.86 µs (170.15 µs–174.69 µs) | 1.8× | 474.91 µs (471.50 µs–495.64 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.67 ms (1.32 ms–3.64 ms) | 524.49 µs (521.99 µs–950.24 µs) | 3.2× | 1.60 ms (1.59 ms–3.13 ms) | 1.0× |

### compile, node 22.23.5, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 1.03 µs (1.02 µs–1.54 µs) | 514 ns (513 ns–545 ns) | 2.0× | 1.45 µs (1.43 µs–1.67 µs) | 1/1.4 |
| nested/100B | 60 | 1.02 µs (964 ns–1.81 µs) | 508 ns (505 ns–827 ns) | 2.0× | 1.43 µs (1.39 µs–1.46 µs) | 1/1.4 |
| array/100B | 183 | 2.38 µs (2.31 µs–2.48 µs) | 1.04 µs (1.04 µs–1.06 µs) | 2.3× | 3.01 µs (2.96 µs–3.10 µs) | 1/1.3 |
| numbers/100B | 103 | 983 ns (972 ns–993 ns) | 452 ns (452 ns–702 ns) | 2.2× | 1.57 µs (1.56 µs–1.83 µs) | 1/1.6 |
| strings/100B | 88 | 520 ns (513 ns–545 ns) | 239 ns (239 ns–241 ns) | 2.2× | 762 ns (755 ns–785 ns) | 1/1.5 |
| unicode/100B | 231 | 3.22 µs (3.16 µs–3.90 µs) | 1.09 µs (1.09 µs–1.38 µs) | 3.0× | 3.98 µs (3.96 µs–4.07 µs) | 1/1.2 |
| flat/2kB | 1671 | 37.91 µs (37.32 µs–42.30 µs) | 9.63 µs (9.61 µs–9.83 µs) | 3.9× | 19.72 µs (19.55 µs–20.00 µs) | 1.9× |
| nested/2kB | 2455 | 34.07 µs (33.70 µs–34.69 µs) | 16.07 µs (15.99 µs–16.14 µs) | 2.1× | 40.22 µs (40.17 µs–40.26 µs) | 1/1.2 |
| array/2kB | 2023 | 21.85 µs (21.14 µs–22.75 µs) | 9.81 µs (9.79 µs–9.87 µs) | 2.2× | 26.87 µs (26.50 µs–27.17 µs) | 1/1.2 |
| numbers/2kB | 2000 | 11.69 µs (11.54 µs–21.93 µs) | 6.77 µs (6.74 µs–11.06 µs) | 1.7× | 18.58 µs (18.36 µs–21.77 µs) | 1/1.6 |
| strings/2kB | 2016 | 5.39 µs (5.32 µs–5.46 µs) | 2.49 µs (2.48 µs–2.61 µs) | 2.2× | 7.99 µs (7.88 µs–8.31 µs) | 1/1.5 |
| unicode/2kB | 2407 | 30.92 µs (30.79 µs–31.94 µs) | 10.24 µs (10.23 µs–10.28 µs) | 3.0× | 36.50 µs (36.15 µs–36.66 µs) | 1/1.2 |
| flat/100kB | 92993 | 2.32 ms (2.17 ms–2.40 ms) | 374.57 µs (374.29 µs–375.18 µs) | 6.2× | 1.84 ms (1.84 ms–1.86 ms) | 1.3× |
| nested/100kB | 163665 | 2.42 ms (2.20 ms–2.49 ms) | 1.11 ms (1.10 ms–1.11 ms) | 2.2× | 2.80 ms (2.79 ms–2.87 ms) | 1/1.2 |
| array/100kB | 100022 | 1.08 ms (1.04 ms–1.12 ms) | 495.63 µs (495.10 µs–497.16 µs) | 2.2× | 1.33 ms (1.30 ms–1.35 ms) | 1/1.2 |
| numbers/100kB | 100002 | 731.07 µs (729.41 µs–740.50 µs) | 395.15 µs (394.65 µs–396.37 µs) | 1.9× | 1.10 ms (1.09 ms–1.10 ms) | 1/1.5 |
| strings/100kB | 100025 | 304.94 µs (297.77 µs–308.70 µs) | 170.25 µs (170.08 µs–175.13 µs) | 1.8× | 481.40 µs (478.61 µs–532.52 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.88 ms (1.75 ms–2.10 ms) | 533.16 µs (532.14 µs–534.16 µs) | 3.5× | 2.17 ms (2.04 ms–2.47 ms) | 1/1.2 |

### compile, bun 1.4.5, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 587 ns (413 ns–776 ns) | 732 ns (670 ns–861 ns) | 1/1.2 | 1.07 µs (1.00 µs–3.28 µs) | 1/1.8 |
| nested/100B | 60 | 587 ns (424 ns–2.61 µs) | 1.05 µs (856 ns–3.65 µs) | 1/1.8 | 1.38 µs (1.18 µs–2.93 µs) | 1/2.4 |
| array/100B | 183 | 17.64 µs (3.78 µs–298.64 µs) | 2.15 µs (2.08 µs–2.52 µs) | 8.2× | 2.90 µs (2.77 µs–6.36 µs) | 6.1× |
| numbers/100B | 103 | 624 ns (599 ns–642 ns) | 956 ns (941 ns–977 ns) | 1/1.5 | 1.52 µs (1.50 µs–1.65 µs) | 1/2.4 |
| strings/100B | 88 | 319 ns (304 ns–329 ns) | 453 ns (441 ns–469 ns) | 1/1.4 | 739 ns (718 ns–785 ns) | 1/2.3 |
| unicode/100B | 231 | 1.93 µs (1.36 µs–4.87 µs) | 2.51 µs (2.36 µs–5.87 µs) | 1/1.3 | 3.61 µs (3.46 µs–8.94 µs) | 1/1.9 |
| flat/2kB | 1671 | 7.26 µs (7.03 µs–8.72 µs) | 10.54 µs (10.38 µs–10.95 µs) | 1/1.5 | 14.38 µs (14.23 µs–18.48 µs) | 1/2.0 |
| nested/2kB | 2455 | 15.28 µs (14.78 µs–81.40 µs) | 100.07 µs (45.44 µs–110.26 µs) | 1/6.5 | 50.20 µs (44.48 µs–143.40 µs) | 1/3.3 |
| array/2kB | 2023 | 10.20 µs (9.89 µs–28.48 µs) | 18.25 µs (17.72 µs–44.38 µs) | 1/1.8 | 24.18 µs (22.91 µs–63.23 µs) | 1/2.4 |
| numbers/2kB | 2000 | 7.94 µs (7.84 µs–11.67 µs) | 11.82 µs (11.58 µs–23.69 µs) | 1/1.5 | 19.33 µs (19.22 µs–20.75 µs) | 1/2.4 |
| strings/2kB | 2016 | 4.11 µs (4.03 µs–4.61 µs) | 5.49 µs (5.42 µs–5.86 µs) | 1/1.3 | 9.53 µs (9.46 µs–10.37 µs) | 1/2.3 |
| unicode/2kB | 2407 | 14.92 µs (13.10 µs–31.60 µs) | 25.02 µs (21.40 µs–57.22 µs) | 1/1.7 | 53.56 µs (30.20 µs–83.47 µs) | 1/3.6 |
| flat/100kB | 92993 | 1.96 ms (1.88 ms–3.06 ms) | 1.90 ms (1.87 ms–2.84 ms) | 1.0× | 3.24 ms (3.02 ms–3.36 ms) | 1/1.7 |
| nested/100kB | 163665 | 1.25 ms (823.63 µs–2.21 ms) | 3.36 ms (3.29 ms–7.96 ms) | 1/2.7 | 4.17 ms (3.81 ms–9.29 ms) | 1/3.3 |
| array/100kB | 100022 | 811.15 µs (751.34 µs–1.03 ms) | 1.21 ms (1.18 ms–1.27 ms) | 1/1.5 | 1.82 ms (1.76 ms–1.90 ms) | 1/2.2 |
| numbers/100kB | 100002 | 516.16 µs (510.68 µs–531.65 µs) | 717.14 µs (709.48 µs–733.01 µs) | 1/1.4 | 1.22 ms (1.21 ms–1.33 ms) | 1/2.4 |
| strings/100kB | 100025 | 384.00 µs (369.42 µs–408.63 µs) | 431.34 µs (413.92 µs–446.28 µs) | 1/1.1 | 818.47 µs (783.37 µs–1.12 ms) | 1/2.1 |
| unicode/100kB | 119304 | 887.70 µs (854.57 µs–966.31 µs) | 1.33 ms (1.22 ms–1.48 ms) | 1/1.5 | 1.98 ms (1.94 ms–2.07 ms) | 1/2.2 |

### get, node 26.15.0, 9 rounds

| workload | bytes | JSON.parse(buf.toString()), 2 values | the same, own values | json.get(buf, [2 pointers]) | vs own | addon get |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 844 ns (834 ns–985 ns) | 869 ns (866 ns–1.55 µs) | 1.06 µs (1.02 µs–1.09 µs) | 1/1.2 | 1.05 µs (1.01 µs–1.56 µs) |
| nested/100B | 60 | 782 ns (774 ns–823 ns) | 819 ns (811 ns–1.30 µs) | 993 ns (991 ns–1.38 µs) | 1/1.2 | 826 ns (807 ns–1.38 µs) |
| array/100B | 183 | 1.75 µs (1.75 µs–1.91 µs) | 1.79 µs (1.79 µs–1.81 µs) | 2.09 µs (2.07 µs–2.12 µs) | 1/1.2 | 2.54 µs (2.52 µs–2.56 µs) |
| numbers/100B | 103 | 815 ns (813 ns–819 ns) | 859 ns (854 ns–860 ns) | 1.12 µs (1.12 µs–1.14 µs) | 1/1.3 | 783 ns (778 ns–853 ns) |
| strings/100B | 88 | 510 ns (504 ns–515 ns) | 552 ns (550 ns–560 ns) | 776 ns (771 ns–783 ns) | 1/1.4 | 704 ns (698 ns–709 ns) |
| unicode/100B | 231 | 2.19 µs (2.18 µs–2.23 µs) | 2.26 µs (2.24 µs–2.30 µs) | 2.56 µs (2.54 µs–2.79 µs) | 1/1.1 | 3.44 µs (3.42 µs–3.53 µs) |
| flat/500B | 415 | 2.65 µs (2.64 µs–2.66 µs) | 2.73 µs (2.71 µs–2.74 µs) | 2.92 µs (2.90 µs–2.96 µs) | 1/1.1 | 2.23 µs (2.21 µs–2.29 µs) |
| nested/500B | 543 | 5.33 µs (5.30 µs–8.87 µs) | 5.37 µs (5.35 µs–5.91 µs) | 5.52 µs (5.50 µs–5.75 µs) | 1/1.0 | 2.61 µs (2.59 µs–2.75 µs) |
| array/500B | 552 | 4.46 µs (4.41 µs–5.11 µs) | 4.47 µs (4.46 µs–4.73 µs) | 4.80 µs (4.76 µs–5.20 µs) | 1/1.1 | 4.85 µs (4.81 µs–4.91 µs) |
| numbers/500B | 507 | 2.31 µs (2.30 µs–2.33 µs) | 2.39 µs (2.38 µs–2.41 µs) | 2.63 µs (2.62 µs–2.65 µs) | 1/1.1 | 1.73 µs (1.72 µs–1.77 µs) |
| strings/500B | 526 | 1.53 µs (1.52 µs–1.55 µs) | 1.61 µs (1.60 µs–1.65 µs) | 1.79 µs (1.77 µs–1.92 µs) | 1/1.1 | 1.29 µs (1.27 µs–1.33 µs) |
| unicode/500B | 654 | 5.49 µs (5.47 µs–5.54 µs) | 5.56 µs (5.53 µs–5.62 µs) | 5.92 µs (5.85 µs–5.94 µs) | 1/1.1 | 6.50 µs (6.48 µs–6.53 µs) |
| flat/1kB | 830 | 5.10 µs (5.06 µs–5.28 µs) | 5.17 µs (5.13 µs–5.37 µs) | 5.47 µs (5.39 µs–5.90 µs) | 1/1.1 | 3.91 µs (3.85 µs–4.04 µs) |
| nested/1kB | 1174 | 11.23 µs (11.20 µs–11.53 µs) | 11.35 µs (11.28 µs–11.97 µs) | 3.99 µs (3.97 µs–4.05 µs) | 2.8× | 3.95 µs (3.91 µs–4.29 µs) |
| array/1kB | 1106 | 8.56 µs (8.51 µs–8.64 µs) | 8.64 µs (8.56 µs–8.93 µs) | 6.00 µs (5.96 µs–7.13 µs) | 1.4× | 5.98 µs (5.94 µs–6.29 µs) |
| numbers/1kB | 1005 | 4.16 µs (4.15 µs–4.24 µs) | 4.25 µs (4.23 µs–4.44 µs) | 4.55 µs (4.50 µs–5.13 µs) | 1/1.1 | 3.02 µs (3.01 µs–3.06 µs) |
| strings/1kB | 1014 | 2.66 µs (2.64 µs–2.73 µs) | 2.75 µs (2.72 µs–3.04 µs) | 2.94 µs (2.92 µs–3.08 µs) | 1/1.1 | 1.52 µs (1.51 µs–1.54 µs) |
| unicode/1kB | 1307 | 10.15 µs (10.13 µs–11.07 µs) | 10.23 µs (10.16 µs–10.25 µs) | 7.70 µs (7.65 µs–7.91 µs) | 1.3× | 7.64 µs (7.60 µs–7.73 µs) |
| flat/2kB | 1671 | 10.16 µs (9.96 µs–11.49 µs) | 10.22 µs (10.03 µs–11.13 µs) | 7.31 µs (7.28 µs–7.99 µs) | 1.4× | 7.29 µs (7.27 µs–7.36 µs) |
| nested/2kB | 2455 | 23.18 µs (23.05 µs–24.12 µs) | 23.38 µs (23.05 µs–24.47 µs) | 6.85 µs (6.79 µs–7.05 µs) | 3.4× | 6.77 µs (6.73 µs–7.41 µs) |
| array/2kB | 2023 | 15.26 µs (15.10 µs–17.74 µs) | 15.42 µs (15.10 µs–16.07 µs) | 7.50 µs (7.40 µs–8.17 µs) | 2.1× | 7.46 µs (7.40 µs–7.84 µs) |
| numbers/2kB | 2000 | 8.32 µs (8.24 µs–8.39 µs) | 8.54 µs (8.35 µs–8.62 µs) | 5.75 µs (5.71 µs–5.84 µs) | 1.5× | 5.72 µs (5.71 µs–6.11 µs) |
| strings/2kB | 2016 | 4.91 µs (4.90 µs–4.95 µs) | 5.04 µs (4.98 µs–5.08 µs) | 2.45 µs (2.43 µs–2.49 µs) | 2.1× | 2.45 µs (2.40 µs–2.47 µs) |
| unicode/2kB | 2407 | 18.45 µs (18.27 µs–20.11 µs) | 18.52 µs (18.30 µs–22.32 µs) | 9.32 µs (9.29 µs–9.33 µs) | 2.0× | 9.25 µs (9.24 µs–9.36 µs) |
| flat/100kB | 92993 | 1.35 ms (1.34 ms–1.46 ms) | 1.36 ms (1.34 ms–1.39 ms) | 295.54 µs (294.29 µs–296.49 µs) | 4.6× | 295.00 µs (294.27 µs–312.67 µs) |
| nested/100kB | 163665 | 1.57 ms (1.54 ms–1.68 ms) | 1.54 ms (1.53 ms–1.61 ms) | 370.17 µs (369.19 µs–371.02 µs) | 4.2× | 369.84 µs (369.29 µs–373.56 µs) |
| array/100kB | 100022 | 783.17 µs (776.70 µs–835.35 µs) | 782.10 µs (770.41 µs–862.11 µs) | 206.91 µs (206.53 µs–214.99 µs) | 3.8× | 207.40 µs (206.38 µs–218.36 µs) |
| numbers/100kB | 100002 | 493.89 µs (492.82 µs–503.73 µs) | 495.16 µs (489.28 µs–501.12 µs) | 320.04 µs (319.54 µs–344.26 µs) | 1.5× | 319.85 µs (319.49 µs–342.81 µs) |
| strings/100kB | 100025 | 292.18 µs (289.55 µs–294.68 µs) | 291.80 µs (290.52 µs–309.42 µs) | 142.79 µs (142.43 µs–144.34 µs) | 2.0× | 142.78 µs (142.23 µs–150.39 µs) |
| unicode/100kB | 119304 | 925.23 µs (908.33 µs–989.47 µs) | 914.66 µs (911.11 µs–953.45 µs) | 243.42 µs (242.77 µs–244.01 µs) | 3.8× | 243.33 µs (242.58 µs–261.78 µs) |

### get, node 24.23.0, 9 rounds

| workload | bytes | JSON.parse(buf.toString()), 2 values | the same, own values | json.get(buf, [2 pointers]) | vs own | addon get |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 831 ns (827 ns–862 ns) | 865 ns (860 ns–1.49 µs) | 1.03 µs (1.02 µs–1.73 µs) | 1/1.2 | 1.13 µs (1.12 µs–1.53 µs) |
| nested/100B | 60 | 769 ns (762 ns–797 ns) | 811 ns (809 ns–1.13 µs) | 942 ns (920 ns–1.69 µs) | 1/1.2 | 938 ns (932 ns–1.26 µs) |
| array/100B | 183 | 1.79 µs (1.79 µs–1.82 µs) | 1.84 µs (1.83 µs–1.86 µs) | 2.19 µs (2.16 µs–2.24 µs) | 1/1.2 | 2.68 µs (2.64 µs–2.71 µs) |
| numbers/100B | 103 | 760 ns (756 ns–771 ns) | 803 ns (798 ns–806 ns) | 1.12 µs (1.08 µs–1.14 µs) | 1/1.4 | 935 ns (925 ns–949 ns) |
| strings/100B | 88 | 510 ns (507 ns–516 ns) | 557 ns (554 ns–631 ns) | 819 ns (818 ns–842 ns) | 1/1.5 | 825 ns (777 ns–845 ns) |
| unicode/100B | 231 | 2.21 µs (2.15 µs–2.45 µs) | 2.25 µs (2.21 µs–2.29 µs) | 2.62 µs (2.58 µs–2.67 µs) | 1/1.2 | 3.88 µs (3.83 µs–4.14 µs) |
| flat/500B | 415 | 2.57 µs (2.56 µs–2.61 µs) | 2.62 µs (2.61 µs–2.96 µs) | 2.78 µs (2.77 µs–2.82 µs) | 1/1.1 | 2.28 µs (2.27 µs–2.83 µs) |
| nested/500B | 543 | 5.41 µs (5.29 µs–6.14 µs) | 5.37 µs (5.33 µs–6.64 µs) | 5.56 µs (5.50 µs–5.71 µs) | 1/1.0 | 2.77 µs (2.74 µs–2.83 µs) |
| array/500B | 552 | 4.68 µs (4.60 µs–4.95 µs) | 4.84 µs (4.67 µs–5.16 µs) | 5.15 µs (5.04 µs–5.33 µs) | 1/1.1 | 5.17 µs (5.00 µs–5.26 µs) |
| numbers/500B | 507 | 2.29 µs (2.27 µs–2.53 µs) | 2.35 µs (2.35 µs–2.44 µs) | 2.71 µs (2.62 µs–2.90 µs) | 1/1.2 | 1.82 µs (1.80 µs–2.02 µs) |
| strings/500B | 526 | 1.51 µs (1.47 µs–1.56 µs) | 1.61 µs (1.57 µs–1.82 µs) | 1.85 µs (1.79 µs–2.01 µs) | 1/1.1 | 1.41 µs (1.34 µs–1.55 µs) |
| unicode/500B | 654 | 5.44 µs (5.40 µs–5.69 µs) | 5.67 µs (5.52 µs–6.87 µs) | 5.98 µs (5.81 µs–6.25 µs) | 1/1.1 | 7.03 µs (7.01 µs–7.73 µs) |
| flat/1kB | 830 | 5.01 µs (4.88 µs–5.68 µs) | 5.04 µs (4.96 µs–5.21 µs) | 5.17 µs (5.11 µs–5.28 µs) | 1/1.0 | 4.02 µs (3.91 µs–4.19 µs) |
| nested/1kB | 1174 | 11.47 µs (11.21 µs–13.63 µs) | 11.44 µs (11.32 µs–14.08 µs) | 4.15 µs (4.01 µs–4.76 µs) | 2.8× | 4.10 µs (4.02 µs–4.61 µs) |
| array/1kB | 1106 | 8.95 µs (8.90 µs–9.13 µs) | 9.03 µs (9.00 µs–9.19 µs) | 6.10 µs (6.08 µs–6.18 µs) | 1.5× | 6.10 µs (6.08 µs–6.12 µs) |
| numbers/1kB | 1005 | 4.22 µs (4.20 µs–4.29 µs) | 4.29 µs (4.27 µs–4.33 µs) | 4.57 µs (4.53 µs–4.59 µs) | 1/1.1 | 3.05 µs (3.04 µs–3.09 µs) |
| strings/1kB | 1014 | 2.66 µs (2.64 µs–2.83 µs) | 2.75 µs (2.74 µs–3.41 µs) | 3.02 µs (2.97 µs–3.63 µs) | 1/1.1 | 1.58 µs (1.57 µs–1.60 µs) |
| unicode/1kB | 1307 | 10.16 µs (10.03 µs–18.27 µs) | 10.28 µs (10.16 µs–19.79 µs) | 8.34 µs (8.32 µs–15.02 µs) | 1.2× | 8.44 µs (8.25 µs–15.27 µs) |
| flat/2kB | 1671 | 9.63 µs (9.51 µs–13.61 µs) | 9.70 µs (9.59 µs–10.59 µs) | 7.38 µs (7.33 µs–8.76 µs) | 1.3× | 7.35 µs (7.31 µs–7.49 µs) |
| nested/2kB | 2455 | 25.22 µs (23.65 µs–39.12 µs) | 24.65 µs (23.73 µs–34.23 µs) | 7.34 µs (6.87 µs–8.81 µs) | 3.4× | 6.98 µs (6.86 µs–9.18 µs) |
| array/2kB | 2023 | 16.44 µs (15.97 µs–17.87 µs) | 16.22 µs (16.09 µs–28.64 µs) | 7.69 µs (7.56 µs–8.05 µs) | 2.1× | 7.81 µs (7.62 µs–8.32 µs) |
| numbers/2kB | 2000 | 8.76 µs (8.63 µs–12.19 µs) | 9.30 µs (8.67 µs–13.96 µs) | 5.88 µs (5.74 µs–10.20 µs) | 1.6× | 5.77 µs (5.74 µs–9.91 µs) |
| strings/2kB | 2016 | 5.08 µs (5.05 µs–5.23 µs) | 5.22 µs (5.15 µs–5.27 µs) | 2.47 µs (2.45 µs–2.48 µs) | 2.1× | 2.47 µs (2.46 µs–2.51 µs) |
| unicode/2kB | 2407 | 18.30 µs (18.20 µs–18.54 µs) | 18.45 µs (18.28 µs–18.55 µs) | 9.92 µs (9.88 µs–9.99 µs) | 1.9× | 9.91 µs (9.87 µs–10.01 µs) |
| flat/100kB | 92993 | 1.57 ms (1.53 ms–2.55 ms) | 1.59 ms (1.57 ms–2.39 ms) | 296.06 µs (294.63 µs–337.04 µs) | 5.4× | 296.96 µs (294.25 µs–307.15 µs) |
| nested/100kB | 163665 | 1.73 ms (1.66 ms–1.79 ms) | 1.68 ms (1.66 ms–1.76 ms) | 372.22 µs (371.55 µs–376.04 µs) | 4.5× | 371.91 µs (370.66 µs–380.99 µs) |
| array/100kB | 100022 | 818.05 µs (814.20 µs–863.19 µs) | 816.39 µs (801.02 µs–893.64 µs) | 206.73 µs (206.34 µs–208.89 µs) | 3.9× | 207.00 µs (206.08 µs–208.73 µs) |
| numbers/100kB | 100002 | 497.88 µs (493.65 µs–498.73 µs) | 498.47 µs (494.05 µs–506.95 µs) | 319.60 µs (318.71 µs–320.02 µs) | 1.6× | 319.67 µs (318.74 µs–338.82 µs) |
| strings/100kB | 100025 | 295.43 µs (290.28 µs–309.48 µs) | 294.44 µs (291.34 µs–308.26 µs) | 143.80 µs (143.05 µs–150.55 µs) | 2.0× | 143.95 µs (143.06 µs–180.22 µs) |
| unicode/100kB | 119304 | 1.06 ms (1.05 ms–1.13 ms) | 1.06 ms (1.05 ms–1.15 ms) | 241.42 µs (240.75 µs–246.92 µs) | 4.4× | 240.90 µs (240.36 µs–241.98 µs) |

### get, node 22.23.5, 9 rounds

| workload | bytes | JSON.parse(buf.toString()), 2 values | the same, own values | json.get(buf, [2 pointers]) | vs own | addon get |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 837 ns (826 ns–880 ns) | 889 ns (865 ns–916 ns) | 1.03 µs (1.03 µs–1.64 µs) | 1/1.2 | 1.12 µs (1.11 µs–1.15 µs) |
| nested/100B | 60 | 859 ns (851 ns–1.07 µs) | 898 ns (878 ns–931 ns) | 1.02 µs (997 ns–1.08 µs) | 1/1.1 | 887 ns (877 ns–919 ns) |
| array/100B | 183 | 1.89 µs (1.89 µs–2.00 µs) | 1.93 µs (1.92 µs–1.95 µs) | 2.33 µs (2.31 µs–3.74 µs) | 1/1.2 | 2.67 µs (2.65 µs–2.68 µs) |
| numbers/100B | 103 | 996 ns (988 ns–1.03 µs) | 1.05 µs (1.05 µs–1.07 µs) | 1.37 µs (1.36 µs–1.39 µs) | 1/1.3 | 841 ns (838 ns–852 ns) |
| strings/100B | 88 | 542 ns (540 ns–550 ns) | 587 ns (585 ns–655 ns) | 843 ns (837 ns–862 ns) | 1/1.4 | 752 ns (746 ns–786 ns) |
| unicode/100B | 231 | 2.74 µs (2.70 µs–2.76 µs) | 2.78 µs (2.75 µs–2.83 µs) | 3.28 µs (3.24 µs–3.32 µs) | 1/1.2 | 3.59 µs (3.59 µs–3.62 µs) |
| flat/500B | 415 | 2.56 µs (2.55 µs–2.56 µs) | 2.62 µs (2.61 µs–2.62 µs) | 2.77 µs (2.76 µs–2.81 µs) | 1/1.1 | 2.36 µs (2.35 µs–2.38 µs) |
| nested/500B | 543 | 5.47 µs (5.45 µs–5.55 µs) | 5.51 µs (5.49 µs–5.56 µs) | 5.85 µs (5.79 µs–5.95 µs) | 1/1.1 | 2.75 µs (2.73 µs–3.08 µs) |
| array/500B | 552 | 4.78 µs (4.74 µs–6.69 µs) | 4.81 µs (4.78 µs–5.28 µs) | 5.30 µs (5.28 µs–5.53 µs) | 1/1.1 | 5.12 µs (5.07 µs–5.14 µs) |
| numbers/500B | 507 | 3.21 µs (3.20 µs–3.22 µs) | 3.31 µs (3.29 µs–3.33 µs) | 3.47 µs (3.46 µs–3.48 µs) | 1/1.0 | 1.80 µs (1.79 µs–2.31 µs) |
| strings/500B | 526 | 1.60 µs (1.59 µs–1.70 µs) | 1.67 µs (1.66 µs–1.85 µs) | 1.92 µs (1.91 µs–2.04 µs) | 1/1.1 | 1.34 µs (1.34 µs–1.35 µs) |
| unicode/500B | 654 | 7.16 µs (7.12 µs–7.34 µs) | 7.20 µs (7.15 µs–7.33 µs) | 7.69 µs (7.65 µs–7.84 µs) | 1/1.1 | 6.87 µs (6.81 µs–6.89 µs) |
| flat/1kB | 830 | 4.89 µs (4.88 µs–5.14 µs) | 4.97 µs (4.95 µs–5.11 µs) | 5.16 µs (5.15 µs–5.22 µs) | 1/1.0 | 3.96 µs (3.94 µs–4.02 µs) |
| nested/1kB | 1174 | 11.60 µs (11.55 µs–11.96 µs) | 11.70 µs (11.62 µs–11.76 µs) | 4.09 µs (4.03 µs–4.41 µs) | 2.9× | 4.06 µs (4.05 µs–4.14 µs) |
| array/1kB | 1106 | 9.12 µs (9.01 µs–10.94 µs) | 9.22 µs (9.07 µs–9.36 µs) | 6.19 µs (6.17 µs–6.22 µs) | 1.5× | 6.19 µs (6.17 µs–6.22 µs) |
| numbers/1kB | 1005 | 5.94 µs (5.91 µs–6.01 µs) | 6.05 µs (6.01 µs–6.08 µs) | 6.25 µs (6.22 µs–6.33 µs) | 1/1.0 | 3.03 µs (3.02 µs–3.05 µs) |
| strings/1kB | 1014 | 2.85 µs (2.82 µs–2.87 µs) | 2.90 µs (2.90 µs–2.94 µs) | 3.16 µs (3.15 µs–3.22 µs) | 1/1.1 | 1.60 µs (1.58 µs–1.61 µs) |
| unicode/1kB | 1307 | 13.73 µs (13.59 µs–14.70 µs) | 13.84 µs (13.66 µs–14.03 µs) | 8.10 µs (8.03 µs–8.13 µs) | 1.7× | 8.08 µs (8.03 µs–8.14 µs) |
| flat/2kB | 1671 | 9.55 µs (9.47 µs–9.66 µs) | 9.70 µs (9.63 µs–9.78 µs) | 7.40 µs (7.39 µs–7.48 µs) | 1.3× | 7.43 µs (7.38 µs–7.52 µs) |
| nested/2kB | 2455 | 24.37 µs (24.16 µs–24.52 µs) | 24.55 µs (24.29 µs–24.84 µs) | 6.97 µs (6.91 µs–7.02 µs) | 3.5× | 6.96 µs (6.89 µs–7.01 µs) |
| array/2kB | 2023 | 16.50 µs (16.09 µs–20.16 µs) | 16.53 µs (16.21 µs–16.86 µs) | 7.81 µs (7.74 µs–8.55 µs) | 2.1× | 7.87 µs (7.73 µs–9.35 µs) |
| numbers/2kB | 2000 | 11.39 µs (11.33 µs–11.54 µs) | 11.68 µs (11.40 µs–11.79 µs) | 5.72 µs (5.67 µs–5.85 µs) | 2.0× | 5.74 µs (5.71 µs–5.77 µs) |
| strings/2kB | 2016 | 5.31 µs (5.27 µs–6.37 µs) | 5.38 µs (5.35 µs–6.08 µs) | 2.47 µs (2.45 µs–2.73 µs) | 2.2× | 2.48 µs (2.46 µs–2.75 µs) |
| unicode/2kB | 2407 | 25.70 µs (25.62 µs–26.00 µs) | 25.87 µs (25.68 µs–26.44 µs) | 9.68 µs (9.66 µs–10.23 µs) | 2.7× | 9.65 µs (9.61 µs–9.90 µs) |
| flat/100kB | 92993 | 1.49 ms (1.45 ms–1.50 ms) | 1.53 ms (1.45 ms–1.91 ms) | 301.05 µs (294.52 µs–330.57 µs) | 5.1× | 299.05 µs (294.48 µs–321.36 µs) |
| nested/100kB | 163665 | 1.68 ms (1.67 ms–1.87 ms) | 1.72 ms (1.67 ms–1.82 ms) | 372.63 µs (370.71 µs–374.92 µs) | 4.6× | 372.22 µs (370.95 µs–374.25 µs) |
| array/100kB | 100022 | 800.17 µs (785.18 µs–874.96 µs) | 803.10 µs (786.82 µs–865.34 µs) | 209.87 µs (207.76 µs–218.96 µs) | 3.8× | 209.84 µs (206.97 µs–213.64 µs) |
| numbers/100kB | 100002 | 699.85 µs (693.81 µs–723.28 µs) | 698.76 µs (694.66 µs–712.80 µs) | 319.94 µs (319.20 µs–327.59 µs) | 2.2× | 320.58 µs (319.49 µs–332.00 µs) |
| strings/100kB | 100025 | 295.45 µs (294.36 µs–297.26 µs) | 296.67 µs (294.10 µs–303.32 µs) | 142.15 µs (141.82 µs–142.40 µs) | 2.1× | 141.87 µs (141.69 µs–146.87 µs) |
| unicode/100kB | 119304 | 1.54 ms (1.48 ms–1.80 ms) | 1.57 ms (1.49 ms–1.97 ms) | 241.25 µs (239.73 µs–411.39 µs) | 6.5× | 240.93 µs (240.47 µs–268.54 µs) |

### get, bun 1.4.5, 9 rounds

| workload | bytes | JSON.parse(buf.toString()), 2 values | the same, own values | json.get(buf, [2 pointers]) | vs own |
|---|--:|--:|--:|--:|--:|
| flat/100B | 84 | 384 ns (332 ns–875 ns) | 469 ns (356 ns–1.34 µs) | 544 ns (452 ns–1.20 µs) | 1/1.2 |
| nested/100B | 60 | 339 ns (337 ns–342 ns) | 355 ns (348 ns–379 ns) | 436 ns (427 ns–446 ns) | 1/1.2 |
| array/100B | 183 | 759 ns (748 ns–1.28 µs) | 836 ns (826 ns–1.49 µs) | 762 ns (750 ns–776 ns) | 1.1× |
| numbers/100B | 103 | 685 ns (656 ns–823 ns) | 770 ns (753 ns–778 ns) | 677 ns (670 ns–729 ns) | 1.1× |
| strings/100B | 88 | 378 ns (373 ns–380 ns) | 456 ns (447 ns–488 ns) | 373 ns (371 ns–393 ns) | 1.2× |
| unicode/100B | 231 | 1.22 µs (1.21 µs–1.24 µs) | 1.30 µs (1.29 µs–1.36 µs) | 1.27 µs (1.25 µs–1.40 µs) | 1.0× |
| flat/500B | 415 | 1.01 µs (1.00 µs–1.03 µs) | 1.04 µs (1.03 µs–1.04 µs) | 1.14 µs (1.14 µs–2.36 µs) | 1/1.1 |
| nested/500B | 543 | 1.51 µs (1.49 µs–1.67 µs) | 1.51 µs (1.51 µs–1.54 µs) | 1.59 µs (1.58 µs–1.60 µs) | 1/1.1 |
| array/500B | 552 | 1.60 µs (1.59 µs–1.72 µs) | 1.68 µs (1.67 µs–1.76 µs) | 1.62 µs (1.60 µs–1.62 µs) | 1.0× |
| numbers/500B | 507 | 2.04 µs (2.03 µs–2.43 µs) | 2.13 µs (2.12 µs–2.15 µs) | 2.17 µs (2.09 µs–2.19 µs) | 1/1.0 |
| strings/500B | 526 | 1.15 µs (1.13 µs–1.37 µs) | 1.30 µs (1.27 µs–1.54 µs) | 1.15 µs (1.13 µs–1.41 µs) | 1.1× |
| unicode/500B | 654 | 2.64 µs (2.61 µs–2.65 µs) | 2.72 µs (2.70 µs–2.74 µs) | 2.73 µs (2.73 µs–2.76 µs) | 1/1.0 |
| flat/1kB | 830 | 1.78 µs (1.75 µs–2.05 µs) | 1.80 µs (1.79 µs–2.16 µs) | 1.92 µs (1.89 µs–2.56 µs) | 1/1.1 |
| nested/1kB | 1174 | 3.05 µs (3.02 µs–4.33 µs) | 3.09 µs (3.03 µs–5.78 µs) | 3.22 µs (3.17 µs–6.59 µs) | 1/1.0 |
| array/1kB | 1106 | 3.11 µs (3.07 µs–3.64 µs) | 3.19 µs (3.17 µs–3.51 µs) | 3.08 µs (3.04 µs–3.60 µs) | 1.0× |
| numbers/1kB | 1005 | 3.89 µs (3.87 µs–3.93 µs) | 3.97 µs (3.95 µs–4.01 µs) | 3.96 µs (3.90 µs–4.03 µs) | 1.0× |
| strings/1kB | 1014 | 2.25 µs (2.23 µs–2.26 µs) | 2.39 µs (2.37 µs–2.41 µs) | 2.23 µs (2.21 µs–2.28 µs) | 1.1× |
| unicode/1kB | 1307 | 4.78 µs (4.72 µs–4.83 µs) | 4.87 µs (4.79 µs–5.30 µs) | 4.95 µs (4.88 µs–5.13 µs) | 1/1.0 |
| flat/2kB | 1671 | 3.55 µs (3.54 µs–3.61 µs) | 3.71 µs (3.66 µs–4.07 µs) | 3.72 µs (3.70 µs–3.94 µs) | 1/1.0 |
| nested/2kB | 2455 | 6.45 µs (6.42 µs–6.52 µs) | 6.54 µs (6.50 µs–6.57 µs) | 6.69 µs (6.62 µs–6.78 µs) | 1/1.0 |
| array/2kB | 2023 | 5.89 µs (5.85 µs–5.98 µs) | 6.00 µs (5.99 µs–6.08 µs) | 5.90 µs (5.86 µs–5.96 µs) | 1.0× |
| numbers/2kB | 2000 | 7.63 µs (7.60 µs–7.72 µs) | 7.75 µs (7.68 µs–8.27 µs) | 7.78 µs (7.73 µs–7.81 µs) | 1/1.0 |
| strings/2kB | 2016 | 4.13 µs (4.11 µs–4.20 µs) | 4.27 µs (4.24 µs–4.34 µs) | 4.12 µs (4.09 µs–4.17 µs) | 1.0× |
| unicode/2kB | 2407 | 8.59 µs (8.48 µs–8.78 µs) | 8.76 µs (8.66 µs–8.84 µs) | 8.84 µs (8.83 µs–8.86 µs) | 1/1.0 |
| flat/100kB | 92993 | 1.23 ms (1.20 ms–1.41 ms) | 1.22 ms (1.20 ms–1.31 ms) | 1.24 ms (1.21 ms–1.41 ms) | 1/1.0 |
| nested/100kB | 163665 | 543.42 µs (507.68 µs–604.91 µs) | 544.61 µs (521.85 µs–616.84 µs) | 528.88 µs (525.21 µs–549.27 µs) | 1.0× |
| array/100kB | 100022 | 557.99 µs (530.15 µs–634.57 µs) | 550.34 µs (531.42 µs–730.01 µs) | 539.09 µs (523.47 µs–555.35 µs) | 1.0× |
| numbers/100kB | 100002 | 507.93 µs (503.13 µs–580.70 µs) | 506.11 µs (503.48 µs–554.54 µs) | 510.57 µs (508.69 µs–518.29 µs) | 1/1.0 |
| strings/100kB | 100025 | 366.20 µs (362.43 µs–381.60 µs) | 369.44 µs (355.53 µs–410.88 µs) | 373.31 µs (353.60 µs–385.73 µs) | 1/1.0 |
| unicode/100kB | 119304 | 648.43 µs (637.46 µs–672.03 µs) | 655.24 µs (635.53 µs–762.69 µs) | 650.58 µs (642.07 µs–701.01 µs) | 1.0× |

### stringify, node 26.15.0, 9 rounds, median (min–max)

| workload | bytes | JSON.stringify | fast-json-stringify | generated (not shipped) |
|---|--:|--:|--:|--:|
| flat/100B | 84 | 203 ns (199 ns–563 ns) | 215 ns (211 ns–466 ns) | 292 ns (254 ns–416 ns) |
| nested/100B | 60 | 205 ns (204 ns–218 ns) | 235 ns (230 ns–560 ns) | 214 ns (211 ns–360 ns) |
| array/100B | 183 | 472 ns (461 ns–480 ns) | 558 ns (552 ns–594 ns) | 831 ns (819 ns–864 ns) |
| numbers/100B | 103 | 496 ns (488 ns–528 ns) | 563 ns (552 ns–633 ns) | 327 ns (322 ns–348 ns) |
| strings/100B | 88 | 314 ns (295 ns–317 ns) | 343 ns (320 ns–348 ns) | 303 ns (302 ns–305 ns) |
| unicode/100B | 231 | 765 ns (741 ns–798 ns) | 892 ns (871 ns–923 ns) | 803 ns (796 ns–882 ns) |
| flat/2kB | 1671 | 11.91 µs (11.81 µs–23.68 µs) | 4.06 µs (4.00 µs–7.98 µs) | 6.22 µs (6.14 µs–6.47 µs) |
| nested/2kB | 2455 | 6.66 µs (6.57 µs–7.12 µs) | 19.73 µs (19.24 µs–21.91 µs) | 6.51 µs (6.45 µs–6.77 µs) |
| array/2kB | 2023 | 4.43 µs (4.38 µs–4.50 µs) | 5.26 µs (5.24 µs–5.35 µs) | 9.28 µs (9.22 µs–9.45 µs) |
| numbers/2kB | 2000 | 7.76 µs (7.68 µs–8.22 µs) | 8.44 µs (8.33 µs–8.54 µs) | 8.02 µs (7.98 µs–8.09 µs) |
| strings/2kB | 2016 | 2.13 µs (2.10 µs–2.37 µs) | 2.51 µs (2.47 µs–2.55 µs) | 8.31 µs (8.24 µs–9.01 µs) |
| unicode/2kB | 2407 | 5.54 µs (5.33 µs–5.85 µs) | 6.36 µs (6.29 µs–6.57 µs) | 10.17 µs (10.02 µs–14.64 µs) |
| flat/100kB | 92993 | 1.08 ms (1.06 ms–1.10 ms) | 1.68 ms (1.63 ms–1.85 ms) | 1.07 ms (1.06 ms–1.10 ms) |
| nested/100kB | 163665 | 459.72 µs (457.51 µs–488.71 µs) | 3.58 ms (2.59 ms–5.20 ms) | 461.11 µs (456.16 µs–701.26 µs) |
| array/100kB | 100022 | 234.37 µs (231.84 µs–256.87 µs) | 269.59 µs (265.20 µs–321.61 µs) | 537.03 µs (530.81 µs–550.73 µs) |
| numbers/100kB | 100002 | 479.32 µs (476.73 µs–486.83 µs) | 563.34 µs (553.80 µs–644.40 µs) | 1.10 ms (1.05 ms–1.13 ms) |
| strings/100kB | 100025 | 134.73 µs (133.53 µs–136.22 µs) | 154.83 µs (152.74 µs–160.06 µs) | 451.50 µs (444.34 µs–502.58 µs) |
| unicode/100kB | 119304 | 309.14 µs (306.15 µs–1.17 ms) | 361.32 µs (348.54 µs–538.10 µs) | 611.36 µs (565.58 µs–721.09 µs) |

### stringify, node 24.23.0, 9 rounds, median (min–max)

| workload | bytes | JSON.stringify | fast-json-stringify | generated (not shipped) |
|---|--:|--:|--:|--:|
| flat/100B | 84 | 494 ns (489 ns–873 ns) | 170 ns (169 ns–405 ns) | 220 ns (199 ns–702 ns) |
| nested/100B | 60 | 531 ns (529 ns–533 ns) | 197 ns (196 ns–466 ns) | 543 ns (539 ns–933 ns) |
| array/100B | 183 | 1.18 µs (1.17 µs–1.19 µs) | 1.29 µs (1.28 µs–1.29 µs) | 791 ns (783 ns–798 ns) |
| numbers/100B | 103 | 936 ns (931 ns–938 ns) | 258 ns (255 ns–262 ns) | 289 ns (289 ns–292 ns) |
| strings/100B | 88 | 289 ns (289 ns–290 ns) | 322 ns (321 ns–324 ns) | 299 ns (298 ns–301 ns) |
| unicode/100B | 231 | 1.53 µs (1.51 µs–1.54 µs) | 1.64 µs (1.62 µs–1.65 µs) | 1.31 µs (1.30 µs–1.37 µs) |
| flat/2kB | 1671 | 12.07 µs (11.88 µs–23.84 µs) | 4.07 µs (4.02 µs–10.98 µs) | 6.67 µs (6.50 µs–15.95 µs) |
| nested/2kB | 2455 | 13.62 µs (13.48 µs–14.22 µs) | 19.50 µs (18.97 µs–20.94 µs) | 13.58 µs (13.53 µs–14.07 µs) |
| array/2kB | 2023 | 9.68 µs (9.58 µs–9.90 µs) | 10.42 µs (10.33 µs–10.59 µs) | 9.30 µs (9.28 µs–9.35 µs) |
| numbers/2kB | 2000 | 16.32 µs (16.23 µs–16.45 µs) | 16.10 µs (15.93 µs–16.20 µs) | 8.47 µs (8.43 µs–8.65 µs) |
| strings/2kB | 2016 | 4.58 µs (4.55 µs–4.60 µs) | 4.86 µs (4.84 µs–4.91 µs) | 8.58 µs (8.51 µs–8.86 µs) |
| unicode/2kB | 2407 | 11.57 µs (11.44 µs–11.66 µs) | 12.40 µs (12.32 µs–12.50 µs) | 16.48 µs (16.22 µs–17.51 µs) |
| flat/100kB | 92993 | 1.09 ms (1.08 ms–1.10 ms) | 1.22 ms (1.15 ms–1.84 ms) | 1.09 ms (1.08 ms–1.10 ms) |
| nested/100kB | 163665 | 1.05 ms (1.04 ms–1.06 ms) | 3.49 ms (3.13 ms–3.56 ms) | 1.05 ms (1.05 ms–1.06 ms) |
| array/100kB | 100022 | 485.12 µs (478.85 µs–529.32 µs) | 513.11 µs (512.01 µs–626.91 µs) | 553.44 µs (535.79 µs–1.42 ms) |
| numbers/100kB | 100002 | 962.50 µs (958.47 µs–977.35 µs) | 1.02 ms (1.02 ms–1.11 ms) | 1.12 ms (1.03 ms–1.85 ms) |
| strings/100kB | 100025 | 255.93 µs (252.01 µs–263.08 µs) | 274.66 µs (271.04 µs–278.27 µs) | 495.02 µs (471.56 µs–582.52 µs) |
| unicode/100kB | 119304 | 762.54 µs (748.06 µs–769.00 µs) | 797.18 µs (781.17 µs–960.69 µs) | 972.52 µs (949.61 µs–1.21 ms) |

### stringify, node 22.23.5, 9 rounds, median (min–max)

| workload | bytes | JSON.stringify | fast-json-stringify | generated (not shipped) |
|---|--:|--:|--:|--:|
| flat/100B | 84 | 479 ns (474 ns–617 ns) | 170 ns (167 ns–456 ns) | 205 ns (203 ns–404 ns) |
| nested/100B | 60 | 459 ns (456 ns–809 ns) | 216 ns (199 ns–333 ns) | 471 ns (467 ns–558 ns) |
| array/100B | 183 | 976 ns (968 ns–1.00 µs) | 1.09 µs (1.07 µs–1.14 µs) | 879 ns (824 ns–948 ns) |
| numbers/100B | 103 | 1.04 µs (1.04 µs–1.62 µs) | 285 ns (279 ns–325 ns) | 301 ns (298 ns–511 ns) |
| strings/100B | 88 | 301 ns (289 ns–313 ns) | 337 ns (335 ns–340 ns) | 320 ns (311 ns–326 ns) |
| unicode/100B | 231 | 1.21 µs (1.20 µs–1.23 µs) | 1.30 µs (1.29 µs–1.32 µs) | 1.36 µs (1.32 µs–1.40 µs) |
| flat/2kB | 1671 | 11.99 µs (11.75 µs–12.38 µs) | 4.04 µs (3.99 µs–4.12 µs) | 6.65 µs (6.50 µs–6.78 µs) |
| nested/2kB | 2455 | 12.45 µs (12.41 µs–12.49 µs) | 27.12 µs (26.68 µs–28.99 µs) | 12.45 µs (12.38 µs–12.73 µs) |
| array/2kB | 2023 | 8.86 µs (8.80 µs–9.09 µs) | 9.86 µs (9.47 µs–10.13 µs) | 10.07 µs (9.84 µs–10.30 µs) |
| numbers/2kB | 2000 | 17.28 µs (17.06 µs–17.57 µs) | 17.12 µs (16.84 µs–17.62 µs) | 9.05 µs (8.91 µs–9.26 µs) |
| strings/2kB | 2016 | 4.56 µs (4.52 µs–4.62 µs) | 4.94 µs (4.84 µs–4.96 µs) | 9.14 µs (9.05 µs–9.31 µs) |
| unicode/2kB | 2407 | 10.41 µs (10.34 µs–10.49 µs) | 11.34 µs (11.28 µs–11.57 µs) | 17.33 µs (16.66 µs–17.77 µs) |
| flat/100kB | 92993 | 1.10 ms (1.09 ms–1.11 ms) | 1.22 ms (1.20 ms–1.38 ms) | 1.09 ms (1.08 ms–1.13 ms) |
| nested/100kB | 163665 | 1.02 ms (966.59 µs–1.08 ms) | 3.62 ms (3.56 ms–3.78 ms) | 969.67 µs (965.93 µs–977.28 µs) |
| array/100kB | 100022 | 448.05 µs (442.64 µs–476.80 µs) | 485.87 µs (480.99 µs–537.72 µs) | 611.62 µs (586.18 µs–731.50 µs) |
| numbers/100kB | 100002 | 990.87 µs (984.07 µs–1.01 ms) | 1.07 ms (1.05 ms–1.11 ms) | 1.13 ms (1.10 ms–1.16 ms) |
| strings/100kB | 100025 | 235.35 µs (230.87 µs–250.32 µs) | 253.93 µs (252.09 µs–255.00 µs) | 510.64 µs (492.78 µs–538.04 µs) |
| unicode/100kB | 119304 | 696.18 µs (639.75 µs–738.73 µs) | 688.50 µs (674.15 µs–867.72 µs) | 972.73 µs (941.07 µs–981.07 µs) |

### stringify, bun 1.4.5, 9 rounds, median (min–max)

| workload | bytes | JSON.stringify | fast-json-stringify | generated (not shipped) |
|---|--:|--:|--:|--:|
| flat/100B | 84 | 202 ns (197 ns–222 ns) | 231 ns (218 ns–250 ns) | 209 ns (185 ns–525 ns) |
| nested/100B | 60 | 193 ns (191 ns–282 ns) | 315 ns (294 ns–482 ns) | 205 ns (191 ns–223 ns) |
| array/100B | 183 | 448 ns (430 ns–468 ns) | 606 ns (575 ns–661 ns) | 925 ns (671 ns–5.51 µs) |
| numbers/100B | 103 | 642 ns (637 ns–653 ns) | 729 ns (713 ns–754 ns) | 214 ns (209 ns–219 ns) |
| strings/100B | 88 | 143 ns (141 ns–162 ns) | 178 ns (172 ns–213 ns) | 193 ns (186 ns–223 ns) |
| unicode/100B | 231 | 614 ns (607 ns–653 ns) | 719 ns (709 ns–893 ns) | 742 ns (720 ns–5.28 µs) |
| flat/2kB | 1671 | 2.56 µs (2.35 µs–3.76 µs) | 3.58 µs (3.22 µs–6.25 µs) | 6.05 µs (4.01 µs–35.51 µs) |
| nested/2kB | 2455 | 6.90 µs (6.83 µs–7.54 µs) | 41.86 µs (36.51 µs–237.02 µs) | 6.96 µs (6.83 µs–12.27 µs) |
| array/2kB | 2023 | 4.02 µs (3.90 µs–4.78 µs) | 4.75 µs (4.70 µs–5.49 µs) | 6.07 µs (5.75 µs–8.73 µs) |
| numbers/2kB | 2000 | 13.50 µs (13.25 µs–14.28 µs) | 14.08 µs (13.82 µs–14.43 µs) | 5.06 µs (4.87 µs–5.28 µs) |
| strings/2kB | 2016 | 1.65 µs (1.62 µs–1.70 µs) | 2.09 µs (2.02 µs–2.21 µs) | 4.80 µs (4.75 µs–5.62 µs) |
| unicode/2kB | 2407 | 4.92 µs (4.86 µs–5.34 µs) | 5.87 µs (5.57 µs–6.63 µs) | 7.95 µs (7.53 µs–10.31 µs) |
| flat/100kB | 92993 | 232.18 µs (227.11 µs–252.24 µs) | 1.76 ms (1.34 ms–2.09 ms) | 242.61 µs (226.62 µs–455.35 µs) |
| nested/100kB | 163665 | 487.98 µs (484.07 µs–1.25 ms) | 3.54 ms (3.03 ms–9.90 ms) | 508.49 µs (485.29 µs–889.43 µs) |
| array/100kB | 100022 | 217.36 µs (214.04 µs–263.11 µs) | 256.56 µs (245.07 µs–312.05 µs) | 530.08 µs (445.92 µs–935.79 µs) |
| numbers/100kB | 100002 | 787.89 µs (785.44 µs–790.99 µs) | 839.95 µs (834.47 µs–1.08 ms) | 1.03 ms (995.13 µs–1.15 ms) |
| strings/100kB | 100025 | 150.56 µs (141.62 µs–193.18 µs) | 161.80 µs (159.60 µs–181.59 µs) | 335.90 µs (332.55 µs–356.02 µs) |
| unicode/100kB | 119304 | 303.91 µs (285.88 µs–544.44 µs) | 339.42 µs (332.66 µs–619.61 µs) | 593.65 µs (551.28 µs–723.00 µs) |

### e2e, node 26.15.0, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /parse-ajv | /json-parse | /json |
|---|--:|--:|--:|--:|
| 100B (183 B) | 141.4k/s (140.1k–144.2k), 6.95 µs cpu, 100% busy | 128.1k/s (127.0k–128.7k), 7.78 µs cpu, 100% busy | 104.8k/s (101.7k–108.4k), 9.47 µs cpu, 100% busy | 230.6k/s (223.9k–231.0k), 4.31 µs cpu, 99% busy |
| 1kB (1101 B) | 69.1k/s (69.0k–69.2k), 14.46 µs cpu, 100% busy | 56.3k/s (54.9k–56.7k), 17.69 µs cpu, 99% busy | 46.9k/s (45.1k–47.0k), 21.26 µs cpu, 99% busy | 110.3k/s (109.6k–111.1k), 9.02 µs cpu, 99% busy |
| 16kB (16097 B) | 7.6k/s (7.3k–7.6k), 131.16 µs cpu, 100% busy | 5.7k/s (5.7k–5.7k), 174.83 µs cpu, 100% busy | 4.6k/s (4.6k–4.6k), 215.52 µs cpu, 100% busy | 11.7k/s (11.7k–11.7k), 85.56 µs cpu, 100% busy |

### e2e, node 24.23.0, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /parse-ajv | /json-parse | /json |
|---|--:|--:|--:|--:|
| 100B (183 B) | 145.4k/s (134.7k–148.1k), 6.83 µs cpu, 99% busy | 128.1k/s (127.4k–131.8k), 7.77 µs cpu, 100% busy | 111.7k/s (105.0k–114.9k), 8.97 µs cpu, 100% busy | 215.1k/s (208.0k–218.0k), 4.60 µs cpu, 99% busy |
| 1kB (1101 B) | 68.3k/s (67.2k–69.1k), 14.57 µs cpu, 99% busy | 55.4k/s (51.8k–56.4k), 18.02 µs cpu, 100% busy | 46.4k/s (43.4k–47.7k), 21.33 µs cpu, 100% busy | 105.9k/s (99.9k–109.0k), 9.35 µs cpu, 100% busy |
| 16kB (16097 B) | 7.3k/s (7.2k–7.3k), 137.51 µs cpu, 100% busy | 5.5k/s (5.4k–5.5k), 181.42 µs cpu, 100% busy | 4.5k/s (4.5k–4.5k), 221.17 µs cpu, 100% busy | 11.9k/s (11.9k–11.9k), 84.12 µs cpu, 100% busy |

### e2e, node 22.23.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /parse-ajv | /json-parse | /json |
|---|--:|--:|--:|--:|
| 100B (183 B) | 150.2k/s (150.1k–151.9k), 6.62 µs cpu, 100% busy | 131.7k/s (129.8k–131.8k), 7.59 µs cpu, 100% busy | 117.7k/s (116.6k–118.3k), 8.51 µs cpu, 100% busy | 211.6k/s (209.2k–213.1k), 4.73 µs cpu, 100% busy |
| 1kB (1101 B) | 69.7k/s (69.4k–70.3k), 14.30 µs cpu, 100% busy | 56.2k/s (55.5k–56.5k), 17.79 µs cpu, 100% busy | 47.4k/s (46.2k–47.8k), 20.90 µs cpu, 100% busy | 106.6k/s (104.6k–107.0k), 9.38 µs cpu, 100% busy |
| 16kB (16097 B) | 7.4k/s (7.0k–7.4k), 135.96 µs cpu, 100% busy | 5.6k/s (5.6k–5.6k), 179.08 µs cpu, 100% busy | 4.5k/s (4.4k–4.6k), 219.68 µs cpu, 100% busy | 11.7k/s (11.7k–11.7k), 85.58 µs cpu, 100% busy |

### e2e, bun 1.4.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /parse-ajv | /json-parse | /json |
|---|--:|--:|--:|--:|
| 100B (183 B) | 41.5k/s (40.9k–42.1k), 24.11 µs cpu, 100% busy | 38.8k/s (38.5k–39.1k), 25.78 µs cpu, 100% busy | 33.9k/s (33.9k–34.4k), 29.40 µs cpu, 100% busy | 36.0k/s (35.3k–36.7k), 27.93 µs cpu, 100% busy |
| 1kB (1101 B) | 35.0k/s (34.4k–35.2k), 28.55 µs cpu, 100% busy | 31.4k/s (31.0k–32.1k), 31.85 µs cpu, 100% busy | 23.3k/s (23.1k–23.5k), 42.84 µs cpu, 100% busy | 25.9k/s (25.4k–26.4k), 38.45 µs cpu, 100% busy |
| 16kB (16097 B) | 8.8k/s (8.3k–9.1k), 113.43 µs cpu, 100% busy | 7.1k/s (6.8k–7.6k), 140.92 µs cpu, 100% busy | 3.4k/s (3.3k–3.5k), 295.43 µs cpu, 100% busy | 4.6k/s (4.4k–4.7k), 217.39 µs cpu, 100% busy |
