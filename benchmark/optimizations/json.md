# uWS.json: JSON where the bytes are

`uWS.json` has four functions for JSON that arrives as bytes (a request body) or as a string. (`uWS.json` itself
is the body parser `express.json()` of the Express layer; the four are properties of that function.)

- `json.parse(input)`: the value of the text, exactly as `JSON.parse` makes it, or its error.
- `json.validate(input)`: whether `JSON.parse` would take the text, without making its value.
- `json.compile(schema)`: a validator of JSON texts against a JSON Schema (draft 2020-12, with `format`, `pattern` and
  what OpenAPI adds). It gives the verdict and the first error that Ajv gives with `ownProperties: true`, or with
  `{ allErrors: true }` all of them. It takes the schemas that Zod, TypeBox and OpenAPI documents have (see
  [What schemas contain](#what-schemas-contain)). The `parse(input)` of the validator gives the value as well, when the
  text is valid.
- `json.get(input, pointer | pointers)`: the values at JSON Pointers (RFC 6901). The rest of the text is validated,
  but no JavaScript value is made of it.

`express.json()` makes `req.body` with the first, and `express.validate({ body: schema })`, which Express does not have,
is a middleware that checks the body in any route by what `express.json()` found out about its text.

Under Node.js the functions are in the addon (`src/Json.h`), built on stage 1 of
[simdjson](https://github.com/simdjson/simdjson) 5.4.1. Under Bun, which does not load the addon, `src/json.js`
has the same functions in JavaScript on top of `JSON.parse`, with the same results. There is no serializer: no
candidate measured faster than `JSON.stringify` and fast-json-stringify on realistic objects (see
[Serializer](#serializer-measured-not-shipped)). Typings and short docs are in `docs/index.d.ts`. The example is
`examples/JsonSchema.mjs`.

## In short

Node.js 26.15.0, medians, from the tables in [All numbers](#all-numbers), where Node.js 24 and 22 are too.

| | wins | loses | use it when |
|---|---|---|---|
| `parse(buf)` vs `JSON.parse(buf.toString())` | 1.1–2.2× in every workload | a few odd texts, such as arrays of nothing but `{}`: up to 1.2 times as long, 0.1–0.2 µs | the value is needed, and the text comes as bytes |
| `parse(string)` vs `JSON.parse(string)` | 1.2–2.0× for objects and arrays of objects, from 64 characters on | other texts: the same, plus 13–40 ns for the call | the value is needed and there is only a string; do not make one of bytes |
| `compile(schema).parse(buf)` vs Ajv on `JSON.parse(buf.toString())` | 1.1–3.5× in every workload but one; 2.5–3.2× on records with formats and patterns, and 2.9–7.2× against Zod 4 | arrays of numbers: up to 1.1 times as long | a text is checked, and its value is used |
| `validate(buf)` vs `JSON.parse(buf.toString())` | 1.5–10.2× in every workload | — | only the verdict is needed: the body is dropped, forwarded or stored as it came |
| `validate(string)` vs `JSON.parse(string)` | 1.3–8.5× in every workload | — | the same, for a string; the string is written out as UTF-8 first, so the gain is smaller for non-ASCII text |
| `compile(schema)(buf)` vs Ajv on `JSON.parse(buf.toString())` | 1.3–5.4× in every workload; 3.0–3.1× on records with formats and patterns, from 2 kB on | — | the verdict is all you need, or most requests are refused before anything is parsed |
| `compile(schema)(buf)` vs Zod 4 on `JSON.parse(buf.toString())` | 2.8–3.6× | — | the same; `compile(z.toJSONSchema(schema))` takes the schema you have |
| `compile(schema)(buf)` then `JSON.parse` vs Ajv on `JSON.parse` | records with formats and patterns (1.8–1.9×; against Zod 1.7×), objects of many members (flat/2kB, flat/100kB: 1.2×) | every other workload, taking 1.1–1.7 times as long | — : the validator's `parse` does both at once |
| `get(buf, pointers)` vs `JSON.parse` and reading the values | 1.3–4.6× from 1 kB of text | below 1 kB, `get` is `JSON.parse` plus 0.15–0.36 µs: up to 1.4 times as long | a few values out of a larger body |
| end to end, a uWS server that validates JSON POSTs | requests per second of `JSON.parse` + Ajv: 1.92–2.07× with `compile` alone, 1.65–1.71× with the validator's `parse`; with formats and patterns 2.61–2.97× and 2.27–2.72×, and 2.60–2.73× and 2.26–2.49× those of Zod 4 | `compile` then `JSON.parse`: 0.80–0.89×; with formats it wins, 1.36–1.75× | the same as for `compile` and its `parse` |
| end to end, an Express route behind `express.json()` | `express.json()` itself: 1.12–1.25× the requests per second it served before. With `express.validate()`: 1.13–1.27× what it served with Ajv, 1.22–1.59× with Zod 4. With formats and patterns 1.18–1.91× the requests of Ajv on the same `req.body`, 1.21–2.17× those of Zod 4 | — (without formats, against Ajv on the `req.body` that is made sooner now: 1.01–1.02× the requests, 1–8% fewer instructions) | a route has a JSON Schema for its body |

Node.js 24.23.0 and 22.23.5 give the same picture. `parse(buf)` is 1.1–2.3× and 1.3–3.1× as fast as
`JSON.parse(buf.toString())`, and the `parse` of a validator 1.1–3.8× and 1.2–3.2× as fast as with Ajv (arrays of
numbers 0.9–1.0× and 1.2–1.4×, records with formats and patterns 2.6–3.3× and 2.8–2.9×). `validate(buf)` is 1.6–10.6×
and 2.1–10.8× as fast, and `validate(string)` 1.0–9.2× and 1.2–8.3× (1.0× on Node.js 24 is unicode/10MB, 74.52 ms
against 77.39 ms). `compile` is 1.4–6.3× and 1.8–6.2× as fast as Ajv, and 3.2–3.3× and 3.2–3.4× on records with formats
and patterns, from 2 kB on. `get` from 1 kB is 1.2–5.4× and 1.3–6.5× as fast; below 1 kB it is `JSON.parse` plus
0.13–0.37 µs and 0.12–0.50 µs (up to 1.5 and 1.4 times as long). `compile` then `JSON.parse` wins flat/2kB and
flat/100kB on both (1.1–1.2×), and records with formats and patterns (1.8–2.0×); elsewhere it takes up to 1.7 and 1.6
times as long. End to end, `/json` serves 1.66–2.17× (24) and 1.78–2.07× (22) the requests of `/parse-ajv`,
`/json-value` 1.46–1.69× (24) and 1.53–1.72× (22), and `/json-parse` 0.81–0.88× (24) and 0.81–0.94× (22).

Under Bun the functions are JavaScript on `JSON.parse`, there for the same results on both engines, not for speed:
`parse`, `validate` and `get` cost about what `JSON.parse` costs (0.8–1.2 times as long), and the validator of
`compile`, which interprets the schema, takes 1.1–2.0 times as long as Ajv's generated code from 2 kB on (tables in
[All numbers](#all-numbers)). End to end on Bun, `/json` serves 0.62–0.95× the requests of `/parse-ajv`. On Bun, use Ajv
on `JSON.parse` where the speed of validation matters.

## How it works

### Reading the input

An `ArrayBuffer`, or a view of one (`Buffer`, `Uint8Array`, `DataView`), is read where it is: no copy, no string.
A `SharedArrayBuffer`, or a view of one, is copied first, because another thread may write to it during the
validation. A string is written out as UTF-8 into a buffer kept by the thread (`String::WriteUtf8V2`), with a lone
surrogate written as U+FFFD, as `JSON.parse` reads it. Anything else throws a `TypeError`. Bytes that are not
UTF-8 are not JSON: `JSON.parse(buf.toString())` would read them as U+FFFD, and `uWS.json` refuses them.

### Stage 1 of simdjson

simdjson parses in two stages. Stage 1 runs SIMD over the bytes in blocks of 64. It finds every structural character (`{
} [ ] : ,`) and the start of every string, number and literal outside strings. It checks the UTF-8, and the control
characters inside strings. Its output is an array of offsets, one per token. The kernel is chosen for the processor at
run time: on x64 the Haswell kernel (AVX2) or the fallback, on arm64 the NEON kernel (see [Build](#build)). The addon
uses stage 1 only, through `create_dom_parser_implementation`, with `_unpadded`: simdjson reads the input where it is,
never past its end. There is no padded copy, so a 10 MB body is not copied. Each thread keeps its parser and the buffers
around it, and gives back what a text larger than 1 MB took.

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

### parse

`json.parse` makes the value in one pass over the tokens of stage 1 (`Builder` in `src/Json.h`). The pass checks the
grammar as it goes and leaves the same structure as `grammar()`, for a schema that is checked after it. It saves what
`JSON.parse(buf.toString())` spends on the string of the whole text, and on finding the hidden class of every object
member by member. It has to make every string and every object by a call through V8's API, which costs more than
`JSON.parse` takes for it inside V8. So it wins by making few calls that do much each:

- **Objects by their shape.** An object whose keys came before, in the same order, is made of its values in one call, by
  a `DictionaryTemplate`, whose hidden class is ready. On Node.js 26 that takes 71 to 182 ns for 2 to 12 members, where
  defining them one by one takes 207 to 1,126 ns. No string is made of a key: its bytes in the text are compared, 8 at a
  time, with those of the key that came next the last time. The shapes are a tree by key, and each place of a text (the
  value of a member, the items of an array) remembers which came there last. A template takes only ASCII names. For
  shapes with other keys an object is kept as an example, which a function of `src/json.js` copies and fills (224 to
  421 ns).
- **Keys that are data**, such as ids, make a shape of every object. So a shape is learned only when it comes a second
  time. An object of unknown keys is defined member by member, which makes hidden classes as `JSON.parse` does; after
  16 such objects in a row at one place, and from 128 members on, it is made a dictionary in one call, which takes a
  third to a fifth of the time of `JSON.parse`. Not sooner: once a dictionary was among the objects that some code
  reads, that code stays slow (8 reads took 73 ns instead of 12.5 ns).
- **Keys that are numbers** (`{"17":...}`) take the API twice as long as `JSON.parse`. Such an object is made by
  `JSON.parse` of its own part of the text. When it is more than half of the text, the whole text is left to
  `JSON.parse`, and so are the next 100 that begin alike, unseen.
- **Arrays of numbers.** The API makes arrays of objects, where each double takes 16 bytes of its own and a pointer.
  So the numbers are read into memory that is shared with JavaScript, and a function of `src/json.js` copies a ready
  array of doubles, or of small integers, of that length and fills it. The array is of the kind `JSON.parse` makes. An
  array of points is made in one call for up to 2,048 numbers, not in one for each point.
- **Strings** of ASCII are made of their bytes. Those with escapes or other characters are decoded here, 8 plain bytes
  at a time, to one byte per character as long as Latin-1 holds them, else to two. A string of up to 8 characters that
  came twice (`"EUR"`, `"active"`) is kept, in one of 256 places.
- **Numbers** are read once: the grammar, the type for a schema and the value in one go.

What a thread keeps is decided by whoever sends the texts, so it has an end. A shape takes from a budget of 4 MB what it
may take of memory, and nothing gives that back, as V8 keeps a part of a template for good. After 40,000 to 60,000
objects of keys never seen before, each five times, the heap was 1.0 to 1.8 MB larger than at the start, the same as
after a quarter of them, and the resident memory had grown by 10 to 22 MB (29 to 180 MB with `JSON.parse`). No code is
generated, so nothing has to be escaped, and it works where code from strings is forbidden.

`JSON.parse` is asked for the rest, and gives its value or its error: texts that are not JSON, nested deeper than 100,
or past 2 MB without eight objects at their beginning (V8 puts what `JSON.parse` makes of a large text where it stays;
what the API makes is moved there later), strings longer than V8 takes, and inputs that are strings, unless they are of
objects (`{` or `[{`) and longer than 64 characters: a string has to be written out as bytes first. `JSON.parse` also
gives every `SyntaxError`, so the message is the engine's own.

Where it pays: for bytes, in every workload of the benchmark on every Node.js (the table below), most for objects that
come again in the same shape, least for arrays of numbers. Where it does not: arrays of nothing but `{}` (0.85 to 0.94
times as fast), small objects whose keys are numbers (0.85 to 0.97 times, 0.1 to 0.3 µs), ids as the keys of small
objects (0.94 to 0.96), and on Node.js 26 texts of 10 MB that are mostly strings (0.93, by 4 ms). All others of the 43
kinds of text tried, from one character to 12 kB, are faster or the same.

How many times as fast as `JSON.parse(buf.toString())`, with 64 texts of each kind in turn (4 of 100 kB), as requests
bring other values each time:

| | 26: 100 B | 26: 2 kB | 26: 100 kB | 24: 100 B | 24: 2 kB | 24: 100 kB | 22: 100 B | 22: 2 kB | 22: 100 kB |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| flat | 1.86× | 2.23× | 1.59× | 2.08× | 2.18× | 1.54× | 1.80× | 2.09× | 1.61× |
| nested | 1.55× | 1.72× | 1.57× | 1.66× | 1.82× | 1.80× | 1.63× | 1.75× | 1.76× |
| array | 1.74× | 1.84× | 1.72× | 1.91× | 1.92× | 1.87× | 1.75× | 1.87× | 1.78× |
| numbers | 1.11× | 1.18× | 1.07× | 1.20× | 1.17× | 1.10× | 1.41× | 1.64× | 1.51× |
| strings | 1.24× | 1.38× | 1.30× | 1.49× | 1.39× | 1.27× | 1.32× | 1.37× | 1.30× |
| unicode | 1.51× | 1.36× | 1.29× | 1.48× | 1.38× | 1.50× | 1.72× | 1.94× | 1.98× |
| login | 1.67× |  |  | 1.97× |  |  | 1.72× |  |  |
| order |  | 1.83× |  |  | 1.91× |  |  | 1.89× |  |
| keyed | 1.77× | 2.23× | 1.76× | 2.03× | 2.31× | 1.89× | 1.91× | 2.31× | 1.80× |
| points | 1.87× | 1.99× | 1.95× | 1.93× | 1.89× | 2.06× | 2.44× | 2.87× | 3.09× |
| vector | 1.44× | 1.48× | 1.31× | 1.48× | 1.32× | 1.23× | 1.98× | 2.86× | 2.78× |

For strings: objects, and arrays of objects, of more than 64 characters 1.2 to 2.0 times as fast as
`JSON.parse(string)` on every Node.js. All other strings go to `JSON.parse`, which costs the call, 13 to 66 ns (up to
0.12 µs for non-ASCII text).

The value is as fast to read: reading every member once takes the same time within 10% in every workload, in both
directions (`read` in [All numbers](#all-numbers)); only array/100kB is read 1.5 times as fast on Node.js 26 and 22. It
keeps the same memory, within 2% for most and 8% more at the most (array/100kB), and less is allocated to make it, as
there is no string of the text (array/2kB: 3,617 bytes against 5,637).

### compile

`compile(schema)` takes the schema as JSON (`JSON.stringify` of the argument) and reads it with the same machinery
into a tree of nodes, one node per subschema. The validator it returns validates the text where its bytes are:
stage 1, the grammar, then a walk of the tokens against the tree. No value of the text is made:

- Type checks are table lookups. A number's type was recorded by the grammar.
- A number is read (`from_chars`) only when a node has number keywords. A string is decoded only when its length
  counts (`minLength`/`maxLength`, in code points, as Ajv counts them), when a `pattern` or a `format` reads it, or
  when it is compared (`enum`, `const`, a key that has escapes). Where a string has no escape, decoding it is nothing:
  it is the bytes in the buffer.
- Object members are matched to `properties` by name: first the property after the one found last, as members mostly
  come in the order of the schema, then a linear scan, or a hash table past 8 properties. A key that repeats counts
  by its last value, as in `JSON.parse`. Duplicates are found by hashing the keys; they are sorted only if a key
  repeats.
- `$ref` is resolved at compile time into a pointer to its node, so a recursive schema costs nothing at run time. A
  place is compiled once, whatever refers to it and however often, and where a definition that is only another `$ref`
  leads to is noted with it, so that a chain of them is followed once. What a `$ref` stands for is found as Ajv finds it:
  it is relative to the nearest `$id` around it (RFC 3986, 5.2), a JSON Pointer is split at each `/` and then decoded,
  so `#/$defs/a%2Fb` is the definition named `a/b`, and `#`, `#/` and an `$id` that ends in `#` have no fragment.
- A node has only the keywords it uses, by the type of value they are about, and the walk asks for each group once:
  a keyword that a schema does not use costs nothing beyond that.
- The first failure stops the walk. While validating, a failure is recorded only as its position, keyword and
  name, and not at all where nobody will see it (a branch of an `anyOf`). The error object (Ajv's `instancePath`,
  `schemaPath`, `keyword`, `params`, `message`) is built only when the validator returns false. The error is set on
  `validate.errors`, as with Ajv; the property is written only when it changes.

Keywords are checked in Ajv's order, as the first error depends on it: those for any type (`$ref`, `const`, `enum`,
`not`, `anyOf`, `oneOf`, `allOf`, `if`), then those for the type of the value. Members are taken in the order in which
JavaScript has them, with array indices first. With `{ allErrors: true }` the same walk goes on after a failure, and
`errors` has the list that Ajv gives with that option, in its order. Without the option `errors` has one, the one that
Ajv stops at: the last of its list, after the errors of the branches of an `anyOf` that led to it. With `allErrors`
at most `maxErrors` errors (1,000 by default, `Infinity` for no limit) are kept: past them the walk goes on as without
the option, for the verdict alone, and the last failure after them (that of the schema the others are in, such as a
`contains`) ends the list. A text of 100,000 bad items so costs 1,000 errors, not some 15,000 and a `maxSteps`.

#### What schemas contain

`tests/json-schemas.js` collects 6,138 schemas as their tools write them: 114 that `z.toJSONSchema()` gives for Zod
schemas (each string format, objects of every kind, unions, records, tuples, recursive ones, template literals), 54 of
TypeBox, the 48 examples of Ajv's documentation, and the component schemas of five OpenAPI documents. This is what they
use of what `compile` refused before, and what it does with it now:

| keyword | schemas | now |
|---|--:|---|
| `x-…` | 3,081 | an annotation |
| `format: "uri"` | 1,008 | checked |
| `nullable` (OpenAPI 3.0) | 977 | beside a `type`, as in Ajv |
| `pattern` | 830 | checked |
| `format: "int64"`, `"int32"` | 713, 340 | checked |
| `format: "date-time"` | 648 | checked |
| `discriminator`, `example` (OpenAPI) | 627, 489 | annotations, as are `externalDocs` and `xml` |
| formats of one document: `unix-time`, `snowflake`, `currency`, `unixtime`, `decimal`, `nonce` | 391, 259, 240, 209, 207, 13 | named in the option `formats` |
| `format: "uri-template"` | 171 | checked |
| `uniqueItems` | 149 | checked |
| `format: "float"`, `"double"`, `"binary"` | 80, 62, 19 | say nothing about a value, as in `ajv-formats` |
| `contains`, `minContains`, `maxContains` | 69, 6, 2 | checked |
| `format: "email"`, `"date"`, `"uuid"` | 42, 31, 21 | checked |
| `dependentSchemas`, `dependentRequired` | 21, 1 | checked |
| `contentEncoding`, `contentMediaType` | 18, 1 | annotations, as in Ajv |
| `patternProperties` | 8 | checked |
| `format: "ipv4"`, `"byte"`, `"ipv6"`, `"hostname"`, `"duration"`, `"time"`, `"regex"`, `"json-pointer"` | 4, 4, 3, 3, 2, 1, 1, 1 | checked |
| `$ref` to the `$id` of a schema in the document | 3 | resolved |
| `unevaluatedProperties`, `unevaluatedItems` | 2, 1 | checked |
| 26 format names of Zod's own (`nanoid`, `e164`, `cidrv4`, `jwt`, `starts_with`, …) | 1–2 each | taken by the `pattern` that Zod puts beside them |
| `additionalItems` (with an array of `items`), `dependencies`, `$dynamicRef`, `optional` | 1 each | refused |

Most used of those it had: `type` 6,127, `$ref` 5,928, `properties` 5,470, `required` 4,610, `enum` 3,317, `items`
2,146, `const` 1,941, `anyOf` 1,877, `maxLength` 1,824, `additionalProperties` 1,723, `oneOf` 1,425. No schema uses
`$anchor`.

| schemas from | all | compiled before | now | now, with the formats of the document named | by Ajv, with them named |
|---|--:|--:|--:|--:|--:|
| Zod 4.6.7 | 114 | 51 | 113 | 114 | 114 |
| TypeBox 0.34.52 | 54 | 23 | 53 | 53 | 53 |
| Ajv's documentation | 48 | 30 | 46 | 46 | 48 |
| Discord, OpenAPI 3.1 | 542 | 81 | 529 | 542 | 542 |
| Figma, OpenAPI 3.1 | 237 | 177 | 237 | 237 | 237 |
| GitHub, OpenAPI 3.1 | 1,004 | 331 | 1,004 | 1,004 | 1,004 |
| OpenAI, OpenAPI 3.1 | 2,601 | 996 | 2,388 | 2,597 | 2,597 |
| Stripe, OpenAPI 3.0 | 1,538 | 0 | 1,007 | 1,171 | 1,171 |
| all | 6,138 | 1,689 | 5,377 | 5,764 | 5,766 |

What is still refused: `nullable` without a `type` beside it (370, of Stripe and OpenAI: it says nothing, and Ajv
refuses it too), an array of `items` (TypeBox's `Type.Tuple`, of draft-07: `prefixItems` since 2020-12), a property of a
schema named `optional` by mistake (OpenAI), and the two that Ajv takes and `compile` does not, `dependencies` (of
draft-07: `dependentRequired` and `dependentSchemas` since) and `$dynamicRef`. Each throws an `Error` that names the
place and the keyword, as does every other unknown keyword: a schema is never half checked. So do a `$ref` to another
document, a `$ref` that loops without a value in between, and a property named `__proto__` (see
[Findings](#findings)).

#### Patterns

The verdict of `pattern` and `patternProperties` is that of `new RegExp(pattern, 'u')`, as in Ajv. Asking the engine
for it is dear from native code: it needs a JavaScript string of each value (24–36 ns), and a call of `RegExp.prototype
.test` through the API costs 142–233 ns more, against 33–91 ns for the same test inside JavaScript. So
`src/JsonPattern.h` decides nearly all patterns on the bytes. Characters, classes, groups, alternatives, repetitions
and anchors are regular in the strict sense: at compile time the pattern becomes a deterministic automaton, a table
with a row per state and a column per kind of character (two characters are of one kind when every class of the pattern
has both or neither). A string is read once, with one lookup per character, whatever the pattern is: there is no
backtracking, so no text can take long. A lookahead at the start (Zod writes lengths so, `^(?=.{1,64}@)`) is a second
automaton.

The engine keeps the rest: a lookaround elsewhere, a backreference, `\b`, `\p{…}`, and a pattern that is too large for a
table: of more than 65,536 cells or 20,000 states, with a repetition of more than 4,096 times, or that takes more than
1,000,000 units of work to make one (a unit is a state looked at; that is 5 to 27 ms). The patterns of one schema may
take 4,000,000 together. Of the 117 patterns in the collected schemas the engine keeps three, all of Zod: `emoji`
(`\p{…}`), `iban` and `duration`; the others take 27,626 units at most, and the costliest format, `uri-reference`,
132,732. Their regular expressions run in a V8 context of the addon's own, so that no code of the
application (a `RegExp.prototype.exec` it replaced) can run in the middle of a validation. That context is made when the
first such pattern is compiled: 1.2 ms, and 160 kB of heap. `src/json.js`, the validator of the Bun adapter and of
Node without the addon, asks the same of the addon's `pattern()` where it is loaded, so on Node a pattern such as
`^([a-z]+)+$` takes one pass there too and no time can be spent backtracking; on Bun it is `RegExp.prototype.test`. A pattern that backtracks can take the engine a time that is
exponential in the length of a string. Nothing bounds that, as nothing does in Ajv.

An automaton is proven equal by volume, not by argument: the 117 collected patterns on 9,234 strings and 59,900
generated ones on 1.5 million strings made for them or near them gave the engine's verdict each time. The one
exception is an error of V8, where the automaton follows ECMAScript: `/[^\/]$/u.test('a😀')` is `false` in V8 12.4 to
14.6, as it looks at the last half of the character only.

#### Formats

`format` gives the verdicts of `ajv-formats` in its default mode. `uri`, `uri-reference`, `uri-template`, `email`,
`hostname`, `ipv4`, `ipv6`, `uuid`, `json-pointer`, `duration` and `byte` are patterns, written from their RFCs with the
limits that `ajv-formats` sets, and compiled to automata like any other (once per thread, when a schema first names
one: 1 ms for `uri`, below 0.1 ms for most). `date`, `time` and `date-time` are read by hand, `int32` and `int64` look
at the number, and `regex` asks the engine. No JavaScript string is made of a value but for `regex`.

A format that is not known throws at compile time, as in Ajv, unless `{ formats: { name: true } }` names it, or the
schema has a `pattern` beside it (or in its `allOf`). That second rule is for Zod, whose schemas name formats of its own
(`"format": "nanoid"`) and give the pattern that decides them.

#### Limits

Two limits apply to a validation, the same under Bun. Values validated inside one another may nest 1024 deep (`keyword:
"maxDepth"`). A validation may take 1,000,000 steps plus 64 per byte of the text (`keyword: "maxSteps"`), which ends a
schema that would take exponential time, such as nested `anyOf`s. A step is a value validated, a member or an item
passed, or 64 looks, so that none takes longer with the text or with the schema. A look is at a character of a string, a
byte of a key or a scalar that is compared. A name that is looked for in an object, or an item that is counted, takes 4
looks, an array or object that is compared 16. With `allErrors` an error takes 64 steps, and 63 of them come back where
nobody will see it, in an `anyOf` that another branch passes. What a sender can choose is bounded by the same steps: keys
made to share a hash are sorted instead of probed, the items that `uniqueItems` compares are found by a hash and each
comparison is counted, and a long string is compared with an `enum` or `const` only when its length could match.

`compile` takes a time and a memory that grow with the schema, and throws an `Error` for what would not:

| what | on every engine |
|---|---|
| more than 1,024 schemas about one value, each in the one before it: by `$ref`, `allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else`, `dependentSchemas` | `schema at #/$defs/a977 is nested too deep` |
| the same, coming back to where it began | `schema at #/$defs/a refers to itself without going into the value` |
| a schema written more than 256 levels deep, from the root or from where a `$ref` leads; a `const` or `enum` of more than 1,024 | `schema at … is nested too deep` |
| places that are referred to and lie in one another, or are many names for one wide definition, so that together they take more than 16 times what the schema has (and 16,000 tokens) | `schema at … is referred to in too many ways` |
| an `$id` that stands for a URI of more than 4,096 bytes, with those around it (read only where there is a `$ref`) | `schema at …/$id stands for a URI of more than 4096 bytes` |
| a pattern that is too large for an automaton (see [Patterns](#patterns)) | no error: the engine decides it |

None of the 6,138 collected schemas comes near one of them: their places that are referred to take once what the schema
has, where 16 times is the limit. A schema nested some thousand levels deep gets the `RangeError` of the engine's own
`JSON.stringify`.

#### Time and memory by size

What grows faster than it is given is found by giving more. 84 families of schemas at 1,000, 4,000 and 16,000
definitions, names or levels, each in a process of its own with a limit of time, on Node.js 26, in ms (Bun at 1,000 and
4,000). "Before" is the first version with all keywords, stopped after 5 s:

| definitions, each one | size at 16,000 | before | now | memory, at most | Bun | verdict |
|---|--:|--:|--:|--:|--:|---|
| `$ref` after `$ref`: each definition only the next | 538 kB | > 5,000, —, — | 5.0, 8.6, 20 | 4.4 MB | 124, 66 | is nested too deep |
| the same with a `title` | 730 kB | > 5,000, —, — | 5.8, 7.5, 24 | 5.1 MB | 180, 136 | is nested too deep |
| the same with a `$comment` | 778 kB | 257, 2,215, > 5,000 | 4.4, 24, 96 | 17 MB | 116, 240 | is nested too deep |
| the same by `$id` | 639 kB | 940, > 5,000, — | 12, 16, 105 | 6.8 MB | 67, 105 | is nested too deep |
| the same through `#/properties/…` | 618 kB | > 5,000, —, — | 5.9, 93, 142 | 19 MB | 143, 425 | is nested too deep |
| through `allOf` | 730 kB | 303, 2,504, > 5,000 | 5.9, 25, 112 | 24 MB | 90, 250 | is nested too deep |
| through `anyOf` | 730 kB | 173, 1,927, > 5,000 | 6.0, 28, 119 | 25 MB | 165, 188 | is nested too deep |
| through `oneOf` | 730 kB | 225, 1,484, > 5,000 | 5.7, 25, 89 | 24 MB | 115, 387 | is nested too deep |
| through `dependentSchemas` | 970 kB | 232, 2,843, > 5,000 | 6.6, 27, 129 | 26 MB | 131, 337 | is nested too deep |
| through `unevaluatedProperties` | 1,018 kB | 68, 2,857, > 5,000 | 5.8, 24, 106 | 24 MB | 101, 268 | is nested too deep |
| two ways each | 1,135 kB | 222, 2,916, > 5,000 | 8.9, 40, 166 | 34 MB | 284, 497 | is nested too deep |
| a cycle of them | 538 kB | > 5,000, —, — | 3.3, 8.2, 24 | 4.2 MB | 164, 132 | is nested too deep |
| a cycle by `$id` | 639 kB | 3,193, > 5,000, — | 4.4, 11, 76 | 5.4 MB | 39, 36 | is nested too deep |
| a cycle through `anyOf` | 730 kB | 204, 2,749, > 5,000 | 6.1, 27, 102 | 25 MB | 144, 432 | is nested too deep |
| a cycle, two ways each | 1,135 kB | 507, 2,068, > 5,000 | 6.2, 37, 178 | 33 MB | 112, 414 | is nested too deep |
| into the value, by `properties` | 874 kB | 97, 1,263, > 5,000 | 5.8, 43, 232 | 23 MB | 223, 445 | taken |
| definitions used once each | 959 kB | 102, 1,972, > 5,000 | 5.1, 29, 364 | 22 MB | 136, 416 | taken |
| a wide definition of many names | 1,460 kB | > 5,000, —, — | 2.3, 54, 64 | 8.6 MB | 31, 118 | is referred to in too many ways |
| 250 levels, each referred to | 615 kB | > 5,000, —, — | 2.8, 9.5, 23 | 4.6 MB | 37, 135 | is referred to in too many ways |
| schemas with an `$id` | 1,620 kB | 41, 545, > 5,000 | 48, 99, 484 | 38 MB | 194, 828 | taken |
| a long path to many schemas | 625 kB | 69, 739, > 5,000 | 3.4, 15, 91 | 7.1 MB | 24, 103 | taken |
| `required` | 133 kB | 52, 456, > 5,000 | 0.8, 1.3, 6.0 | 1.5 MB | 9.4, 19 | taken |
| `dependentRequired` | 298 kB | 28, 831, 3,152 | 2.5, 8.8, 25 | 3.6 MB | 17, 16 | taken |
| `dependentSchemas` | 506 kB | 6.8, 240, > 5,000 | 2.3, 94, 282 | 12 MB | 41, 198 | taken |
| a wide `const` | 218 kB | 16, 127, 3,552 | 2.2, 18, 31 | 3.6 MB | 5.0, 9.9 | taken |
| `patternProperties` | 245 kB | 67, 242, 2,784 | 46, 88, 1,023 | 21 MB | 22, 103 | taken |
| patterns of 4,096 states | 575 kB | > 5,000, —, — | 149, 141, 437 | 20 MB | 22, 93 | taken |

The slowest of the 84 takes 1.0 s at 16,000 (`patternProperties`, which makes an expression of the engine of each name
once the 4,000,000 units are spent), and none more than 39 MB. Single patterns that blow up, such as `^a{16000}$`,
`^((a|b){50}){50}$`, `^((a{4000}){4000}){4000}$`, `^(a|b)*a(a|b){16}$`, `.{0,1000}x.{0,1000}`, a class of 16,000 ranges or
16,000 lookaheads, take 99 ms and 6 MB at most. Before, `((((){4096}){4096}){4096})` did not end. `contains` with
`minContains: 1e9` and `maxContains: 1e15` costs nothing: they are numbers to compare with.

A validation, for a fixed schema, at 10 kB, 100 kB and 1 MB of text: processor time in ms of the first call, on Node.js
26, of the text by the addon and of the value by `src/json.js`, for the first error and for all:

| schema and body | text | text, all errors | value | value, all errors | memory, at most |
|---|--:|--:|--:|--:|--:|
| `items` of a type, all right | 0.2, 2.1, 18 | 0.2, 1.5, 16 | 8.4, 0.8, 7.9 | 0.3, 0.8, 8.0 | 7 MB |
| `items` of a type, all wrong | 0.2, 1.2, 9.8 | 5, 58, 572 | 1.1, 0.1, 1.0 | 19, 138, 891 | 187 MB |
| `uniqueItems`: numbers | 0.3, 2.7, 31 | 0.2, 2.0, 30 | 7.0, 5.9, 80 | 0.4, 3.6, 44 | 13 MB |
| `uniqueItems`: `[i,[i]]` | 0.3, 2.2, 30 | 0.2, 1.8, 21 | 6.2, 21, 105 | 2.4, 20, 108 | 16 MB |
| `uniqueItems`: objects | 0.3, 2.8, 24 | 0.2, 2.2, 24 | 6.6, 25, 179 | 1.2, 17, 107 | 31 MB |
| `contains`, `minContains: 1e9`, all match | 0.4, 1.2, 13 | 0.1, 1.1, 11 | 7.1, 4.3, 5.1 | 0.2, 7.8, 5.1 | 4 MB |
| `contains`, none matches | 0.3, 2.8, 24 | 3, 31, 378 | 15, 31, 107 | 14, 98, 484 | 90 MB |
| `enum` of 1,000 strings, all wrong | 0.3, 0.8, 3.2 | 12, 119, 1,237 | 4.5, 0.6, 0.5 | 35, 251, 869 | 52 MB |
| `patternProperties`, all wrong | 0.3, 1.9, 22 | 2, 22, 193 | 5.1, 18, 99 | 12, 138, 502 | 87 MB |
| 20 `dependentSchemas`, all wrong | 0.2, 1.1, 8.6 | 2, 27, 248 | 1.4, 0.4, 0.9 | 17, 77, 302 | 60 MB |
| `dependentRequired` of 100 names, none there | 0.2, 0.9, 7.6 | 55, 336, 2,067 | 1.3, 0.2, 1.0 | 66, 250, 3,161 | 353 MB |
| `unevaluatedProperties` over 10 `anyOf`, all wrong | 0.9, 8.3, 70 | 2, 14, 130 | 8.8, 33, 280 | 5.9, 52, 366 | 50 MB |
| `unevaluatedProperties` over 10 patterns | 1.6, 16, 175 | 1.7, 16, 171 | 25, 107, 802 | 13, 77, 690 | 42 MB |
| `unevaluatedProperties` over two `$ref` twice, all wrong | 0.2, 1.1, 9.0 | 2, 12, 167 | 1.9, 0.2, 4.0 | 28, 99, 290 | 50 MB |
| `unevaluatedItems`, all wrong | 0.3, 2.0, 17 | 5, 62, 633 | 6.3, 5.7, 28 | 25, 131, 1,051 | 206 MB |
| a tree, by `$ref` | 0.4, 3.8, 29 | 0.3, 2.8, 26 | 7.8, 19, 54 | 11, 25, 58 | 12 MB |
| `anyOf` of 100 objects, the last | 12, 111, 1,111 | 11, 139, 1,361 | 91, 316, 2,261 | 111, 321, 3,128 | 9 MB |
| 1,000 `required`, `{}` only | 0.2, 1.1, 6.7 | 38, 165, 1,437 | 1.3, 0.2, 0.8 | 110, 245, 1,035 | 357 MB |
| 1,000 `properties`, `{}` only | 13, 126, 1,289 | 13, 127, 1,279 | 123, 832, 8,278 | 83, 834, 8,374 | 26 MB |
| one string, a `pattern` | 0.1, 0.6, 3.3 | 0.0, 0.4, 3.4 | 0.6, 3.1, 14 | 0.3, 0.6, 5.6 | 15 MB |
| one string, 14 formats | 0.2, 1.6, 16 | 0.2, 1.5, 16 | 49, 4.5, 35 | 0.6, 2.6, 26 | 15 MB |
| two ways at each of 40 levels, many items: `maxSteps` | 101, 458, 4,095 | 84, 390, 3,428 | 41, 10, 5.7 | 339, 1,254, 10,320 | 16 MB |
| 2^40 ways, many keys: `maxSteps` | 45, 213, — | 46, 196, — | 229, 1,360, — | 224, 1,342, — | 1 MB |
| 2^40 ways, 100 patterns, many keys: `maxSteps` | 501, 2,059, — | 506, 2,086, — | 1,043, 3,879, — | 1,007, 3,848, — | 1 MB |

All 75 families grow with the body, or less. They were measured on Node.js 26 alone; on the other engines the cases of
the test below were. The rows with a wrong body have the column "text, all errors" from after errors were made cheaper
([Findings](#findings)), in full milliseconds. For comparison, Ajv's function takes 589 to 822 ms for the 1,000
`properties` at 100 kB, and 453 to 527 ms for the `anyOf` of 100 objects.

With `allErrors` a body that is wrong everywhere makes an error for each of its values: in the addon about 0.7 to 3 µs
and 300 bytes each, up to 2.1 s and 310 MB per MB of text. Ajv has no bound there either and is faster, as its errors are
literals in code made for the schema. As with Ajv, the option is not for bodies of strangers. A wrong body of 100 kB and
the time until `errors` is there, in ms on Node.js 26 ("before" is the version that made each error member by member):

| schema, errors | Ajv | before | now |
|---|--:|--:|--:|
| `items` of a type, 50,000 | 6.9 | 137 | 35 |
| `required`, 99,999 | 9.1 | 264 | 118 |
| `items` of an `enum` | 30 | 52 | 20 |
| records with several keywords | 2.2 | 34 | 14 |
| `items` of an `anyOf` | 40 | 278 | 95 |
| `items` of a `pattern` | 33 | 54 | 19 |
| one error, without `allErrors`, in µs | 0.39 | 2.89 | 1.81 |

`node tests/json-growth.js` keeps it so: 128 cases, each in a process of its own, at sizes where a square would take ten
seconds and more and the bound is 5 s of processor time and 500 MB. They pass on Node.js 22, 24, 26 and Bun.

#### What can still grow

- **A pattern that the engine decides** can take a time that is exponential in the length of a string, with nothing to
  bound it, as in Ajv. On Node.js these are the few named under [Patterns](#patterns). In `src/json.js` it is every
  pattern: under Bun, and on Node.js for a value that is validated after `req.body` was read or set. `^([a-z]+)+$` on 26
  letters and a digit takes 0.02 ms on the text, and 0.8 s on the value (0.7 s on Bun); `\s+$` on 50,000 spaces and a
  letter 0.2 ms, and 2.4 s (4.1 s). There a pattern has to be one that is safe in a `RegExp`.
- **`format: "regex"`** hands the string to the engine's parser: 25 to 50 ms per MB, linear, but a character costs some
  ten times the look that it is counted as, where a value meets it in many ways.
- **The bound of steps is linear, and wide.** A schema that meets a value in 2^40 ways ends after 0.1 to 0.5 s for a
  body of up to 10 kB, however small, and 0.2 to 2.1 s at 100 kB (`src/json.js`: 0.2 to 2.3 s and 0.8 to 4.0 s). The
  longest are patterns on many keys, where a step is 280 ns instead of 30 to 60. `MIN_STEPS` and `STEPS_PER_BYTE` are
  where to turn it down.
- **The schema is a factor.** A name of `properties` or `required` costs each object of the body about 4 ns in the addon
  and 25 ns in `src/json.js`, also where the object is `{}`; a branch of an `anyOf` costs each item. A schema with more
  than 3,000 such names for the items of an array can give `maxSteps` for thousands of nearly empty objects that are
  valid: with 5,000 names 3,000 times `{}` passes and 10,000 times does not.
- **An `enum` of objects in `src/json.js`** lists the keys of the value once for each constant whose members the value
  all has: 2,000 such constants and an object of 20,000 members take 7.9 s on Node.js 26 and 2.6 s on Bun. The addon
  takes 9 ms. Constants that differ in a member from the value cost nothing (10 ms).
- **The compiler has factors too.** It may read places that are referred to 16 times over before it refuses, and make
  automata for some 60 ms (4,000,000 units) for a schema of a few hundred bytes. And the size of a schema is that of its
  JSON: an object that the application uses in several places of it counts in each, as `JSON.stringify` writes it out.
- **Where a `$ref` leads is compared apart:** the random schemas of all keywords have no `$comment` beside a `$ref`, no
  `$ref` into the middle of another schema (`#/$defs/a/items`) and no `$id`. Those come from a second generator in
  `tests/json.js`, of few keywords, and from a table written by hand, with the first and with all errors, as text and as
  value.

#### Where it pays

On Node.js 26 the verdict alone is 1.3–5.4× faster than `JSON.parse` followed by Ajv's compiled validator (1.4–6.3× on
24, 1.8–6.2× on 22). In most workloads `JSON.parse` is the larger part of that time (compare the validate and compile
tables), so the gain is what `validate` gains, less the walk against the schema. The smallest gain is on texts of
numbers (1.3×).

With formats and patterns the schema is the larger part. The workload `users` is an array of records with an `id`
(`uuid`), an e-mail address, a URL, a date-time, a date, an IPv4 address, a `handle` with a pattern, an `enum`, a
bounded integer and a bounded string. Its JSON Schema is what `z.toJSONSchema()` makes of a Zod schema, and Zod 4
validates with that schema itself. At 2 kB, Node.js 26: Ajv with `ajv-formats` on `JSON.parse` takes 40.44 µs, Zod on
`JSON.parse` 38.86 µs, the validator 13.57 µs, the validator and then `JSON.parse` 23.03 µs, and the validator's
`parse`, which makes the value too, 16.25 µs (on 64 texts in turn).

When the value is needed after the validation, the validator and then `JSON.parse` take 1.1–1.7 times as long as
`JSON.parse` and Ajv in the workloads without formats, as `JSON.parse` does again what the validator did; the
validator's `parse`, below, is for that. The exception is an object of many members, where Ajv is slow (flat/2kB and
flat/100kB, 1.1–1.2× faster on every Node.js). With formats it turns around: `users` from 2 kB on is validated and
parsed 1.8–2.0× faster than by `JSON.parse` and Ajv. `parse` is faster there too: 1.6–1.7× as fast as the validator and
then `JSON.parse`. (Zod also makes a new value; the validators do not.)

So the verdict alone pays where it saves the `JSON.parse`. That is the case when the verdict is all a route needs, as
with a proxy that forwards valid bodies, a queue that stores them as they came, or a webhook that checks the shape and
drops the rest. It is also when most requests are refused, such as abusive or malformed traffic. The end-to-end table
shows the same.

What a keyword costs per value, on Node.js 26, is the difference between validating an array of 1,000 items with it and
without it (`node benchmark/json.js keywords`). Ajv has the values parsed already here, so its column leaves out what
making the value costs:

| keyword | of an item such as | `validate(buf)` | Ajv, on the parsed value |
|---|---|--:|--:|
| `maxLength` | `"da57559f-eb6c-4f0f-a7dc-6ff89ce21942"` | 40 ns | 102 ns |
| `pattern: "^[a-zA-Z0-9_-]+$"` | `"da57559f-eb6c-4f0f-a7dc-6ff89ce21942"` | 129 ns | 93 ns |
| `pattern: "^[\p{L}-]+$"` | `"juliet-hotel"` | 337 ns | 56 ns |
| `format: "uuid"` | `"da57559f-eb6c-4f0f-a7dc-6ff89ce21942"` | 132 ns | 279 ns |
| `format: "email"` | `"charlie.hotel@example.com"` | 104 ns | 130 ns |
| `format: "date-time"` | `"2020-01-17T23:31:56.962Z"` | 55 ns | 831 ns |
| `format: "date"` | `"2016-07-05"` | 29 ns | 267 ns |
| `format: "uri"` | `"https://example.com/bravo?ref=7f5119"` | 136 ns | 359 ns |
| `format: "hostname"` | `"juliet.example.com"` | 110 ns | 184 ns |
| `format: "ipv4"` | `"130.21.46.99"` | 68 ns | 82 ns |
| `uniqueItems` of numbers | `827577024` | 44 ns | 266 ns |
| `uniqueItems` of strings | `"da57559f-eb6c-4f0f-a7dc-6ff89ce21942"` | 44 ns | 93 ns |
| `contains` | `827577024` | 36 ns | 41 ns |
| `patternProperties` | `{"x-a":81,"x-b":64,"c":31}` | 180 ns | 173 ns |
| `dependentRequired` | `{"a":81,"b":64}` | 63 ns | 19 ns |
| `unevaluatedProperties` | `{"a":81,"b":64}` | 427 ns | 16 ns |

A pattern that the engine decides, as the one with `\p{L}`, costs a string and a call from native code for each value.
`dependentRequired` and `unevaluatedProperties` cost more than in Ajv, which generates code for the names it knows; the
latter walks the schema a second time to find what was evaluated. Both are rare (1 and 2 of the 6,138 schemas).

What a call allocates on the JavaScript heap, as V8 counts it on Node.js 26 (`node benchmark/json.js compile-memory`):

| workload | Ajv on `JSON.parse` | Zod on `JSON.parse` | `validate(buf)` | `validate(buf)`, then `JSON.parse` |
|---|--:|--:|--:|--:|
| array/100B | 804 B | — | 3 B | 569 B |
| users/100B | 1,897 B | 3,258 B | 2 B | 792 B |
| array/2kB | 7,600 B | — | 2 B | 5,603 B |
| users/2kB | 14,208 B | 24,468 B | 6 B | 5,772 B |
| array/100kB | 391,535 B | — | 78 B | 276,723 B |
| users/100kB | 654,902 B | 1,085,871 B | 117 B | 262,134 B |

A body that passes makes nothing on the JavaScript heap: the few bytes left are the step of V8's counter, which counts
whole pages of 256 kB. `pattern` and `format` change nothing about that where an automaton decides, which is nearly
always. For the others a string is made of each value that is checked: 72–97 B of garbage per value for `^[\p{L}-]+$`
on strings of 12 to 36 characters, 120 B for `format: "regex"`.

What the new keywords cost a schema that does not use them: nothing in most workloads. The validator of the addon before
them, which had `json.parse` and the `parse` of a validator already, against this one, in turns in one process, 9
rounds, on Node.js 26. The first body passes; the other is refused at its last member or item. The time is given twice,
with the old addon loaded first and with the new one first, as the place in memory has a part in it.

| workload | before | now | time | instructions | refused: before | now | time | instructions |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 559 ns | 494 ns | −11.5%, −11.1% | −12.3% | 3.61 µs | 3.35 µs | −7.2%, −2.0% | −0.5% |
| nested/100B | 512 ns | 514 ns | +0.4%, +0.5% | +0.3% | 3.36 µs | 2.80 µs | −16.8%, −11.5% | −7.9% |
| array/100B | 1.07 µs | 1.05 µs | −1.9%, −2.2% | −3.7% | 4.05 µs | 3.89 µs | −4.1%, −2.1% | +0.5% |
| numbers/100B | 466 ns | 451 ns | −3.2%, −2.2% | +0.7% | 3.45 µs | 3.27 µs | −5.3%, −1.8% | +1.1% |
| strings/100B | 244 ns | 256 ns | +5.0%, +3.6% | +1.9% | 3.19 µs | 2.97 µs | −6.9%, −0.4% | +1.3% |
| unicode/100B | 1.12 µs | 1.10 µs | −2.2%, −3.1% | −1.9% | 4.16 µs | 3.89 µs | −6.6%, −1.9% | +0.5% |
| flat/2kB | 9.83 µs | 6.42 µs | −34.7%, −35.9% | −16.9% | 12.45 µs | 8.71 µs | −30.0%, −27.0% | −12.4% |
| nested/2kB | 16.26 µs | 15.01 µs | −7.7%, −9.2% | −8.5% | 8.63 µs | 8.16 µs | −5.5%, −4.0% | −2.3% |
| array/2kB | 9.93 µs | 9.79 µs | −1.5%, −0.7% | −2.6% | 12.87 µs | 12.51 µs | −2.8%, −2.0% | −2.2% |
| numbers/2kB | 6.15 µs | 6.09 µs | −1.0%, −0.2% | −0.3% | 9.72 µs | 9.28 µs | −4.5%, −1.6% | +0.1% |
| strings/2kB | 2.49 µs | 2.53 µs | +1.6%, +1.0% | +0.2% | 5.58 µs | 5.37 µs | −3.8%, 0.0% | +0.6% |
| unicode/2kB | 10.58 µs | 10.36 µs | −2.1%, −2.5% | −2.7% | 13.26 µs | 12.97 µs | −2.1%, −0.2% | −1.5% |
| flat/100kB | 365.01 µs | 383.95 µs | +5.2%, +5.1% | +2.2% | 1377.20 µs | 1395.96 µs | +1.4%, +0.3% | 0.0% |
| nested/100kB | 1110.36 µs | 1020.49 µs | −8.1%, −7.8% | −8.8% | 389.39 µs | 388.65 µs | −0.2%, −0.1% | −0.1% |
| array/100kB | 495.42 µs | 484.73 µs | −2.2%, −2.2% | −2.9% | 517.28 µs | 503.14 µs | −2.7%, −2.1% | −2.8% |
| numbers/100kB | 383.11 µs | 378.33 µs | −1.2%, −1.6% | −0.4% | 405.51 µs | 402.16 µs | −0.8%, +0.1% | −0.4% |
| strings/100kB | 174.04 µs | 172.93 µs | −0.6%, +9.9% | 0.0% | 189.04 µs | 190.11 µs | +0.6%, −0.1% | 0.0% |
| unicode/100kB | 538.96 µs | 523.65 µs | −2.8%, −3.3% | −2.7% | 554.59 µs | 539.50 µs | −2.7%, −1.4% | −2.7% |

Node.js 24 and 22 give the same picture. Two things were gained on the way: a member is looked for first behind the one
before it (flat/2kB, −35 to −38%), and a failure that nobody will see, in a branch of an `anyOf`, is no longer recorded
(nested, −6 to −9%). Slower are flat/100kB, one object of 5,000 members that `additionalProperties` checks, by 4–5%
here, and strings/100B by 1–5%, 2 to 12 ns, where a call is so short that a few checks show. The +9.9% of strings/100kB
is the other process: the instructions are the same, and in a third one it was −0.9%. flat/100kB takes 13 instructions
more for each member: 3 to see whether its key is an index, as those come first in the order of the errors, and 6 for
the question whether the object has `patternProperties` or a rule about all its names; without both its time changed by
0.1%. Measured again on the code as it is, it is −0.2 to +0.1% on Node.js 26, −2.9 to +3.9% on 24 and 22, by which addon
is loaded first: that is the place in memory, not the work. It was left.

What came with `json.parse` goes through the same code: the value alone, the `parse` of a validator, and a body that
`express.json()` parsed and kept, validated by its number. Node.js 26, 7 rounds, 64 texts in turn (4 of 100 kB), each
with the value made:

| | `json.parse`: before | now | instructions | `parse` of a validator: before | now | instructions | a kept body: before | now | instructions |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 478 ns | 479 ns | 0.0% | 671 ns | 622 ns | +0.6% | 716 ns | 760 ns | +1.1% |
| nested/100B | 497 ns | 496 ns | 0.0% | 710 ns | 701 ns | +2.9% | 766 ns | 824 ns | +2.6% |
| array/100B | 1.12 µs | 1.12 µs | −0.1% | 1.57 µs | 1.53 µs | +0.6% | 1.65 µs | 1.61 µs | +0.2% |
| numbers/100B | 753 ns | 761 ns | 0.0% | 947 ns | 944 ns | +0.4% | 1.09 µs | 1.05 µs | +0.3% |
| strings/100B | 464 ns | 469 ns | 0.0% | 597 ns | 560 ns | +1.2% | 660 ns | 663 ns | +0.7% |
| unicode/100B | 1.54 µs | 1.58 µs | +0.1% | 1.99 µs | 1.96 µs | +1.0% | 2.06 µs | 2.05 µs | +0.6% |
| flat/2kB | 4.58 µs | 4.59 µs | −0.3% | 5.71 µs | 5.79 µs | +0.2% | 5.89 µs | 5.97 µs | +0.2% |
| nested/2kB | 14.48 µs | 14.56 µs | −0.3% | 22.77 µs | 20.57 µs | −11.1% | 23.18 µs | 21.16 µs | −11.0% |
| array/2kB | 9.27 µs | 9.32 µs | −0.1% | 13.33 µs | 13.06 µs | +0.3% | 13.46 µs | 13.50 µs | +0.4% |
| numbers/2kB | 9.01 µs | 9.01 µs | 0.0% | 10.87 µs | 10.98 µs | −0.2% | 11.30 µs | 11.25 µs | −0.6% |
| strings/2kB | 4.85 µs | 4.93 µs | −0.6% | 5.66 µs | 5.62 µs | +0.1% | 5.71 µs | 5.74 µs | +0.2% |
| unicode/2kB | 15.31 µs | 15.47 µs | 0.0% | 19.22 µs | 19.28 µs | +0.4% | 19.64 µs | 19.96 µs | +0.4% |
| flat/100kB | 843.84 µs | 862.09 µs | −0.1% | 1074.79 µs | 1085.63 µs | +0.8% | 1105.51 µs | 1115.60 µs | +0.8% |
| nested/100kB | 1085.19 µs | 1135.07 µs | −0.5% | 1560.37 µs | 1424.48 µs | −11.7% | 1584.56 µs | 1423.03 µs | −11.8% |
| array/100kB | 443.95 µs | 451.64 µs | −0.1% | 607.67 µs | 618.84 µs | +0.4% | 637.79 µs | 650.82 µs | +0.3% |
| numbers/100kB | 446.33 µs | 447.83 µs | 0.0% | 533.31 µs | 536.88 µs | +0.1% | 568.45 µs | 565.73 µs | −0.2% |
| strings/100kB | 203.91 µs | 203.32 µs | +0.1% | 238.50 µs | 236.83 µs | −0.1% | 252.66 µs | 250.79 µs | −0.1% |
| unicode/100kB | 713.54 µs | 710.65 µs | +0.1% | 903.88 µs | 893.96 µs | +0.4% | 927.42 µs | 929.22 µs | −0.1% |

`json.parse` itself reads no schema and is the same. So are `validate` and `get`, in instructions (5 more for each call
of `validate`) and in time, but for flat from 2 kB on, where `validate` takes 1 to 4% longer on each version, whichever
build is loaded first: the same instructions, at another place in the file. With a schema only nested moves: from 2 kB
on it takes 8 to 12% less, for the branches of its `anyOf`, and at 100 B it runs 3% more instructions (+140; −1 to +8%
of the time, from run to run). The same holds on Node.js 24 and 22.

A value that is validated in JavaScript (`src/json.js`: on Bun always, on Node.js once `req.body` was read), without the
making of it, each row in a process of its own, after 0.6 s of it, medians of 3 to 5 processes:

| | Node.js 26: before | now | instructions | 24: before | now | instructions | 22: before | now | instructions | Bun: before | now | instructions |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| flat/100B | 470 ns | 442 ns | −0.5% | 463 ns | 436 ns | −0.8% | 473 ns | 428 ns | −5.4% | 302 ns | 275 ns | −7.7% |
| nested/100B | 569 ns | 638 ns | +12.2% | 556 ns | 649 ns | +13.3% | 563 ns | 640 ns | +10.1% | 503 ns | 553 ns | +6.5% |
| array/100B | 1.35 µs | 1.48 µs | +7.4% | 1.32 µs | 1.39 µs | +3.9% | 1.35 µs | 1.39 µs | +3.4% | 1.24 µs | 1.25 µs | −0.5% |
| numbers/100B | 194 ns | 131 ns | −28.0% | 194 ns | 125 ns | −28.5% | 188 ns | 128 ns | −28.1% | 213 ns | 134 ns | −38.3% |
| strings/100B | 100 ns | 93 ns | −4.6% | 96 ns | 92 ns | −5.7% | 93 ns | 94 ns | −4.0% | 94 ns | 82 ns | −10.5% |
| unicode/100B | 1.35 µs | 1.48 µs | +7.4% | 1.33 µs | 1.43 µs | +8.1% | 1.35 µs | 1.40 µs | +3.4% | 1.24 µs | 1.25 µs | −0.5% |
| flat/2kB | 10.26 µs | 9.64 µs | −0.7% | 10.55 µs | 10.54 µs | 0.0% | 11.47 µs | 10.98 µs | −4.2% | 5.06 µs | 4.43 µs | −11.7% |
| nested/2kB | 25.24 µs | 24.77 µs | −2.3% | 25.09 µs | 25.07 µs | −0.5% | 26.23 µs | 25.33 µs | −3.4% | 25.17 µs | 22.06 µs | −10.4% |
| array/2kB | 14.27 µs | 15.51 µs | +6.3% | 14.12 µs | 14.82 µs | +6.8% | 14.61 µs | 14.63 µs | +2.1% | 13.22 µs | 12.83 µs | −2.2% |
| numbers/2kB | 4.14 µs | 2.60 µs | −40.1% | 4.14 µs | 1.96 µs | −40.6% | 4.15 µs | 2.03 µs | −39.8% | 3.66 µs | 1.30 µs | −56.5% |
| strings/2kB | 1.50 µs | 1.09 µs | −25.0% | 1.51 µs | 1.10 µs | −26.6% | 1.49 µs | 1.13 µs | −23.8% | 1.51 µs | 606 ns | −52.5% |
| unicode/2kB | 14.63 µs | 15.92 µs | +5.4% | 15.08 µs | 15.28 µs | +6.4% | 14.85 µs | 14.99 µs | +1.0% | 13.21 µs | 12.96 µs | −1.9% |
| flat/100kB | 811.50 µs | 789.74 µs | −3.7% | 835.84 µs | 817.46 µs | −3.1% | 868.40 µs | 856.81 µs | −3.2% | 754.72 µs | 704.27 µs | −7.1% |
| nested/100kB | 1682.03 µs | 1652.87 µs | −2.9% | 1697.17 µs | 1690.64 µs | −1.6% | 1752.89 µs | 1683.86 µs | −4.3% | 1694.08 µs | 1459.65 µs | −11.1% |
| array/100kB | 700.58 µs | 747.55 µs | +6.1% | 684.27 µs | 724.38 µs | +6.6% | 699.95 µs | 718.33 µs | +3.3% | 626.93 µs | 619.46 µs | −2.1% |
| numbers/100kB | 207.15 µs | 136.72 µs | −42.6% | 208.01 µs | 136.86 µs | −42.6% | 209.95 µs | 140.36 µs | −40.5% | 230.96 µs | 111.79 µs | −58.0% |
| strings/100kB | 72.83 µs | 51.85 µs | −26.9% | 75.33 µs | 50.91 µs | −28.1% | 73.92 µs | 52.42 µs | −25.3% | 72.02 µs | 27.93 µs | −55.9% |
| unicode/100kB | 712.20 µs | 762.43 µs | +5.4% | 720.96 µs | 742.56 µs | +7.4% | 703.53 µs | 727.63 µs | +2.7% | 647.36 µs | 638.49 µs | −2.1% |

Arrays of numbers and of strings take 24 to 65% less from 2 kB on, as an item that has only a type is passed at once,
and flat and nested up to 14% less. Records (array, unicode) take 1 to 9% longer on Node.js 26 and 24, with 5 to 7% more
instructions, up to 3% longer on 22, and less on Bun: the keywords for each type of value are a function of their own
now, and the failures come in the order of Ajv. At 100 B nested takes 10 to 17% longer, 50 to 93 ns, for four schemas
one around the other (two `$ref` and an `anyOf`) about a single object.

### The parse of a validator

`validator.parse(input)` makes the value first, then checks the schema against the structure that the same pass left.
The text is read once, where validating and `JSON.parse` read it twice and more. The value is returned when the text
is valid, else `undefined`, which no JSON text has for its value, with the reason in `validator.errors`.

The two share what they know of the keys. The `Builder` leaves the number of an object's shape in the structure (at the
colon after the first key, which has no other use for its entry). For each node of a schema and each shape it meets,
which members have to be checked, by which nodes and in which order, is worked out once, when they meet the second time
(`Plan`). From then on no key of such an object is compared again. On Node.js 26 the check of array/2kB went from 5.8 to
3.7 µs; the code Ajv generates takes 5.5 to 6.4 µs for it, on the finished value. A plan is only made when the keys
pass. What fails is found by the general way, or in the order of the general way, so the errors are the same. What a
schema says about a value itself (its type, its limits, `pattern`, `format`, `enum`, what is in an array) is checked
either way: a plan is about names alone. Where a schema says more about the names of an object (`propertyNames`,
`patternProperties`, `dependentRequired`, `dependentSchemas`, `unevaluatedProperties`), that object has no plan and goes
the general way each time, and the objects in it have theirs.

Against `JSON.parse` and Ajv it is 1.1 to 3.8 times as fast in all workloads but arrays of numbers, where it is 0.9 to
1.0 times as fast on Node.js 26 and 24 (1.2 to 1.4 on 22): each item is a call in the check, where Ajv has a loop.
Records with formats and patterns (`users`) are 2.5 to 3.3 times as fast. How many times as fast as
`JSON.parse(buf.toString())` and Ajv's compiled function, the texts in turn as above:

| | 26: 100 B | 26: 2 kB | 26: 100 kB | 24: 100 B | 24: 2 kB | 24: 100 kB | 22: 100 B | 22: 2 kB | 22: 100 kB |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| flat | 2.00× | 3.52× | 2.09× | 1.89× | 3.81× | 2.20× | 1.93× | 3.19× | 1.90× |
| nested | 1.43× | 1.62× | 1.47× | 1.21× | 1.75× | 1.82× | 1.52× | 1.74× | 1.64× |
| array | 1.58× | 1.69× | 1.70× | 1.55× | 1.81× | 1.84× | 1.73× | 1.84× | 1.75× |
| numbers | 0.93× | 0.97× | 0.88× | 0.91× | 0.98× | 0.95× | 1.18× | 1.39× | 1.29× |
| strings | 1.07× | 1.17× | 1.15× | 1.08× | 1.23× | 1.30× | 1.15× | 1.28× | 1.27× |
| unicode | 1.36× | 1.39× | 1.36× | 1.42× | 1.41× | 1.53× | 1.88× | 1.81× | 1.78× |
| login | 1.60× |  |  | 1.67× |  |  | 1.66× |  |  |
| order |  | 1.68× |  |  | 2.05× |  |  | 1.79× |  |
| keyed | 1.75× | 2.25× |  | 1.61× | 2.22× |  | 1.79× | 2.48× |  |
| points | 1.23× | 1.20× |  | 1.06× | 1.13× |  | 1.65× | 1.74× |  |
| users | 2.50× | 3.18× | 2.88× | 2.58× | 2.95× | 3.25× | 2.86× | 2.77× | 2.79× |

Against validating and then `JSON.parse` it is 1.5 to 3.0 times as fast, against `JSON.parse` and Zod 4
(`z.fromJSONSchema(schema).parse`, for `users` the Zod schema itself) 1.3 to 9.3 times, in every workload on every
Node.js.

### express.json() and express.validate()

`express.json()` makes `req.body` by `json.parse` where the body is UTF-8 and there is no `reviver`. All else of the
parser is as it was, and whatever the addon does not make a value of takes the way it took before, which also makes
every error: the string, then `JSON.parse`.

`express.validate({ body: schema })` goes into any route, after `express.json()` for all routes:

```js
app.use(express.json());
app.post('/users', express.validate({ body: userSchema }), handler);
```

It is JavaScript around one call into the addon. The first `express.validate()` of a process switches two things on.
`express.json()` has the addon keep a copy of each body with its structure, under a number, and `req.body` becomes an
accessor on the prototype of the requests, which notes that the value was read or set. The middleware gives the number
back to the addon, which checks the schema against the structure that is there: the text is read once for the verdict
and the value, also when other bodies were parsed in between, as after a middleware that waits for a session. Once
something has read `req.body`, it may have changed the value, so then the value itself is validated, in JavaScript
(`src/json.js`), with the same verdicts. So is a body that another parser or a `reviver` made.

The addon keeps at most 1,024 bodies and 16 MB of them per thread, and none that takes more than 4 MB with its
structure; a body whose place was taken is validated in JavaScript. An application without `express.validate()` keeps
nothing, and has `req.body` as a plain property.

A body that fails goes to `next()` as an error of the kind the body parsers make: `status` 400, `type`
`"entity.validate.failed"`, a message (`body/age must be >= 18`) and the validator's `errors`. A second argument has the
options of `compile`: `express.validate({ body: schema }, { allErrors: true })` gives all errors, with the message of
the first, and `formats` names those of the schema's own. The three ways of a body (the structure the addon kept, the
value in JavaScript, the value under Bun) give the same lists.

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

Bun does not load the addon. `src/json.js` has the same functions there:

- `parse`, and the `parse` of a validator, are `JSON.parse`, and for bytes the same strict UTF-8 as below.
  `express.validate()` validates `req.body`.
- `validate` is `JSON.parse` in a `try`.
- `get` is `JSON.parse` and the pointers followed in JavaScript.
- `compile` builds the same tree of nodes in JavaScript and walks the value `JSON.parse` made, with the same
  limits. It gives the same verdicts and errors. Patterns, and the formats that are patterns, are the engine's
  `RegExp`.

Bytes are read as strict UTF-8, as the addon reads them: `toString()`, and then, only if the text has a U+FFFD,
`isUtf8()` on the bytes. `tests/json.js` runs this file against the addon under Node, on every case, to keep the two the
same. They exist so that code written for `uWS.json` runs on both engines, not for speed. `validate` and `get` cost
about what `JSON.parse` costs, plus their own checks (on Bun 1.4.5, 0.8–1.2 times as long). The validator of `compile`
interprets the schema over the value, where Ajv generates code for it: on Bun 1.4.5 it is slower than Ajv in every
workload, taking 1.1–2.0 times as long from 2 kB on. The `parse` of a validator, with the same walk, is 0.3–0.9 times as
fast as `JSON.parse` and Ajv there.

### Measured and dropped

What making a value costs, in ns on Node.js 26 | 24 | 22, decided most of it:

| | Node.js 26 | 24 | 22 |
|---|--:|--:|--:|
| an object of 2, 4, 7, 12 members, defined one by one (`CreateDataProperty`) | 207, 396, 690, 1126 | 210, 343, 596, 1082 | 364, 677, 1162, 2060 |
| by `Object::New` with names and values | 114, 177, 290, 463 | 121, 185, 283, 464 | 129, 191, 297, 468 |
| by a `DictionaryTemplate` (shipped) | 71, 91, 125, 182 | 65, 81, 110, 169 | 68, 88, 120, 207 |
| by a JavaScript function generated for the shape | 70, 72, 77, 85 | 74, 74, 77, 85 | 69, 72, 76, 85 |
| a string of 5 bytes; the same internalized | 26; 34 | 24; 35 | 22; 37 |
| a number that is no small integer; a small integer | 18; 4 | 15; 4 | 16; 4 |
| an array of 2, 4, 12 values | 51, 53, 66 | 61, 64, 80 | 60, 64, 79 |

- **A function generated for each shape** (`(a, b) => ({ "id": a, "name": b })`) instead of a template: whole texts 3
  to 8% faster, up to 20% with wide objects. But it compiles the keys a stranger sends, fails where code from strings
  is forbidden, is slow until V8 has optimized it, and needs a limit of its own on what is compiled.
- **The value put together in JavaScript**, from a list of its parts that the addon made: 160 to 195 ns for a record of
  three objects and ten values, where the API took about 200. Nothing is left of that after the list is made.
- **Two passes**, the grammar first and the value after it: array/2kB 13.0 µs instead of 10.4 µs in one.
- **Numbers of an array by other ways**: `JSON.parse` of the array's own text takes about 200 ns and 14 for each
  integer, 55 (72 on Node.js 22) for each fraction; `Array::New` 80 ns, and 6 and 17, but keeps 16 bytes for a double
  instead of 8; in JavaScript `Array.from` takes 36 for each number and `push` 6. Filling a copy of a ready array
  takes 137 ns, and 2.
- **A reader of numbers without branches**, 16 digits at a time: 6 to 9 ns instead of 8 to 19 for numbers of one kind,
  but 1 to 2% for a usual body, for 45 lines more.
- **V8's decoder for strings with UTF-8** (`String::NewFromUtf8`) instead of the one here: unicode/2kB 21.9 µs instead
  of 16.9 (Node.js 26), 22.5 instead of 16.8 (24), 22.3 instead of 17.2 (22).
- **`v8::JSON::Parse` in the addon for what is left to `JSON.parse`**: 50 to 70 ns less below 100 bytes, nothing from
  16 kB on, and a second way to every error.
- **Every object whose keys are numbers by `JSON.parse` of its own text**: 0.79 to 0.91 times as fast as `JSON.parse` of
  the whole where such an object is most of the text, so then the whole text goes there.
- **Keeping the text of `req.body` in JavaScript for `express.validate()`**: a reference to the `Buffer` in each request
  cost about 1,000 instructions per request. Keeping only the structure of the last text lost to Ajv as soon as another
  middleware waited in between (2 kB: 218,000 instructions per request against 173,000 with Ajv; 149,000 against 169,000
  with the bodies kept).
- **`req.body` as an accessor on each request**: about 290 ns for `Object.defineProperty`, on the prototype 8 ns.
- **`express.json({ schema })`**: one schema for all routes, where each route has its own.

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
array shape) on every request. Six routes answer `200 ok`, and are loaded in turns, 5 rounds of 2 s each:

- `/parse`: `JSON.parse(Buffer.from(body))`, no validation.
- `/value`: `json.parse(body)`, no validation.
- `/parse-ajv`: `JSON.parse`, then Ajv's compiled validator.
- `/json-parse`: the `uWS.json` validator on the body, then `JSON.parse`.
- `/json-value`: the `parse` of the `uWS.json` validator.
- `/json`: the `uWS.json` validator only.

The server was 98–100% busy in every round, so the requests per second are the server's. Node.js 26.15.0, median
(min–max) of 5 rounds:

| body | /parse | /value | /parse-ajv | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 141.8k/s (137.1k–143.0k) | 227.9k/s (224.3k–228.4k) | 123.2k/s (117.0k–125.8k) | 109.2k/s (107.3k–109.8k) | 204.1k/s (197.3k–207.9k) | 236.9k/s (236.8k–238.5k) |
| 1kB (1101 B) | 68.1k/s (66.1k–68.3k) | 112.5k/s (110.2k–115.4k) | 55.3k/s (55.0k–55.6k) | 45.3k/s (44.4k–46.1k) | 91.2k/s (86.3k–91.7k) | 111.8k/s (110.9k–113.2k) |
| 16kB (16097 B) | 7.3k/s (7.2k–7.4k) | 13.2k/s (12.8k–13.2k) | 5.6k/s (5.3k–5.6k) | 4.5k/s (4.4k–4.6k) | 9.6k/s (9.4k–9.6k) | 11.6k/s (11.5k–11.7k) |

The function-level gains carry through. A route that needs only the verdict serves 1.92–2.07× (Node.js 24: 1.66–2.17×,
22: 1.78–2.07×) the requests of `JSON.parse` and Ajv, one that needs the value as well 1.65–1.71× (Node.js 24:
1.46–1.69×, 22: 1.53–1.72×). Without a schema, `json.parse` serves 1.61–1.81× (Node.js 24: 1.46–1.77×, 22: 1.41–1.76×)
the requests of `JSON.parse`. On Bun, which runs the JavaScript functions, `/json` serves 0.62–0.95× the requests of
`/parse-ajv`. All engines: [All numbers](#all-numbers).

With formats and patterns in the schema (`SHAPE=users`, the records of `users` at the function level, and one more
route, `/parse-zod`: `JSON.parse`, then `safeParse` of the Zod schema that the JSON Schema was made of) the verdict
alone serves 2.6–3.0× the requests of Ajv and 2.6–2.7× those of Zod, and the validator's `parse` 2.3–2.7× and 2.3–2.5×;
the validator and then `JSON.parse` serves 1.4–1.7× those of either. Node.js 26.15.0:

| body | /parse | /value | /parse-ajv | /parse-zod | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|--:|
| 100B (284 B) | 156.1k/s (151.2k–160.8k) | 233.8k/s (188.5k–236.0k) | 69.2k/s (61.3k–70.8k) | 69.5k/s (49.2k–72.0k) | 94.3k/s (66.9k–101.1k) | 157.0k/s (129.1k–159.5k) | 180.4k/s (173.2k–182.7k) |
| 1kB (1117 B) | 99.7k/s (94.1k–102.3k) | 145.3k/s (128.9k–150.6k) | 32.6k/s (31.5k–33.0k) | 33.4k/s (32.3k–33.6k) | 51.0k/s (31.0k–51.5k) | 78.3k/s (76.3k–81.3k) | 91.2k/s (89.6k–93.3k) |
| 16kB (16281 B) | 13.6k/s (13.4k–13.8k) | 21.8k/s (21.4k–21.9k) | 3.2k/s (3.2k–3.2k) | 3.5k/s (3.4k–3.5k) | 5.6k/s (5.6k–5.7k) | 8.7k/s (8.5k–8.8k) | 9.5k/s (9.0k–9.6k) |

The benchmark without formats again, with the addon from before the new keywords and with this one: Node.js 26, two runs
each in turns, 3 rounds of 2 s:

| body | /json before | now | cpu per request before | now | /json-value before | now | cpu per request before | now |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 224.9k/s, 231.0k/s | 223.3k/s, 234.0k/s | 4.40 µs, 4.33 µs | 4.41 µs, 4.25 µs | 182.1k/s, 204.8k/s | 193.1k/s, 191.9k/s | 5.35 µs, 4.86 µs | 5.15 µs, 5.16 µs |
| 1kB (1101 B) | 91.1k/s, 110.3k/s | 110.5k/s, 114.8k/s | 9.99 µs, 9.02 µs | 9.00 µs, 8.67 µs | 71.8k/s, 92.9k/s | 87.9k/s, 89.8k/s | 12.61 µs, 10.77 µs | 11.37 µs, 11.08 µs |
| 16kB (16097 B) | 11.4k/s, 11.6k/s | 11.6k/s, 11.9k/s | 87.97 µs, 86.45 µs | 86.21 µs, 84.35 µs | 8.8k/s, 9.8k/s | 9.4k/s, 9.6k/s | 113.64 µs, 101.95 µs | 105.93 µs, 104.60 µs |

The two builds differ less than two runs of one do.

### Express

`benchmark/json-express.js` runs an application with `app.use(express.json())` and a route that checks the body in one
of four ways and answers with two members of it, 50 connections, one request at a time on each. Every way is a server
of its own, as one `express.validate()` changes `express.json()` for the whole process. The base is the package as it
was before `json.parse`. Requests per second and instructions per request (user and kernel), medians of 5 starts of
two seconds, Node.js 26.15.0 (the other versions in [All numbers](#all-numbers)):

| | 183 B | instructions | 1106 B | instructions | 16065 B | instructions |
|---|--:|--:|--:|--:|--:|--:|
| no check | 23,944 (22,584–25,561) | 48,857 | 22,140 (20,093–22,184) | 80,026 | 4,924 (4,520–5,022) | 986,307 |
| no check, base | 21,416 (18,191–22,251) | 55,081 | 18,088 (17,983–18,923) | 107,126 | 3,949 (3,473–3,962) | 1,216,936 |
| `express.validate()` | 22,653 (21,003–22,823) | 53,916 | 18,875 (18,226–19,170) | 100,549 | 4,181 (4,125–4,275) | 1,194,270 |
| Ajv on `req.body` | 22,418 (21,382–23,219) | 54,621 | 18,626 (17,895–19,496) | 109,805 | 4,107 (3,979–4,194) | 1,270,945 |
| Ajv, base | 20,097 (19,117–20,770) | 60,564 | 16,011 (14,953–16,432) | 143,077 | 3,281 (3,043–3,348) | 1,595,827 |
| Zod 4 on `req.body` | 20,845 (20,418–21,852) | 58,180 | 16,402 (16,297–16,572) | 133,126 | 3,119 (3,077–3,208) | 1,569,656 |
| Zod 4, base | 18,632 (17,452–19,876) | 66,839 | 14,063 (13,027–14,422) | 162,939 | 2,628 (2,600–2,718) | 1,876,266 |

What the two changed, from one way to another of the table:

- `express.json()` itself: 1.12–1.25× the requests with 11–25% fewer instructions (Node.js 24: 1.02–1.65× the requests
  with 10–42% fewer instructions; Node.js 22: 1.09–1.52× the requests with 10–40% fewer instructions).
- A route that had Ajv and has `express.validate()` now: 1.13–1.27× the requests with 11–30% fewer instructions
  (Node.js 24: 1.09–1.35× the requests with 10–30% fewer instructions; Node.js 22: 1.06–1.54× the requests with 10–39%
  fewer instructions).
- One that had Zod 4: 1.22–1.59× the requests with 19–38% fewer instructions (Node.js 24: 1.15–1.66× the requests with
  15–42% fewer instructions; Node.js 22: 1.14–1.86× the requests with 14–50% fewer instructions).
- `express.validate()` against Ajv on the same `req.body`, which `express.json()` now makes sooner for both:
  1.01–1.02× the requests with 1–8% fewer instructions (Node.js 24: 0.97–1.07× the requests with 1–9% fewer
  instructions; Node.js 22: 1.00–1.10× the requests with 0–14% fewer instructions). The more there is to check, the
  more the structure saves.

With formats and patterns in the schema (`SHAPE=users`), where the check is most of the work, `express.validate()`
serves 1.18–1.91× the requests of Ajv on the same `req.body`, with 21–51% fewer instructions, and 1.21–2.17× those of
Zod 4, with 23–51% fewer (Node.js 24: 1.22–1.99× and 1.26–2.24×; Node.js 22: 1.20–2.14× and 1.16–2.79×). Node.js
26.15.0, 5 starts of two seconds:

| | 284 B | instructions | 1120 B | instructions | 16278 B | instructions |
|---|--:|--:|--:|--:|--:|--:|
| no check | 23,149 (21,475–23,893) | 48,136 | 21,680 (20,728–22,375) | 64,747 | 10,090 (9,809–10,593) | 382,266 |
| `express.validate()` | 20,581 (19,485–20,730) | 58,335 | 17,502 (17,371–18,272) | 99,044 | 5,469 (5,454–5,538) | 880,119 |
| Ajv on `req.body` | 17,432 (16,921–17,587) | 74,259 | 13,031 (12,271–13,484) | 179,263 | 2,857 (2,831–2,898) | 1,803,368 |
| Zod 4 on `req.body` | 16,951 (15,836–17,170) | 75,576 | 12,110 (11,952–12,369) | 181,134 | 2,520 (2,302–2,543) | 1,781,796 |

The keywords changed nothing for a schema without them: with the addon from before them and with this one, in turns,
`express.json()`, `express.validate()` and Ajv take the same instructions per request within 0.5% on every Node.js, and
serve the same requests within the spread. (Other changes have made bodies of 16 kB cheaper since the first table:
without a check it is 7,458 (7,240–7,621) requests per second now.)

With a middleware in between that answers later (`setImmediate`), a body of 2 kB takes 148,971 instructions per request
with `express.validate()` and 169,358 with Ajv on `req.body`: the structure is kept until it is asked for.

The scenario `post-json` of `benchmark/express/` (a body of 200 bytes, no validation, the same load), base and now
taking turns, 9 starts each:

| `post-json` | base | now | instructions, base | now |
|---|--:|--:|--:|--:|
| Node.js 26 | 18,087 (17,415–19,024) | 19,762 (17,066–20,523) | 70,537 | 65,236 |
| Node.js 24 | 19,457 (17,940–20,188) | 20,227 (18,824–21,413) | 58,926 | 54,159 |
| Node.js 22 | 20,403 (18,784–20,750) | 21,104 (19,469–22,380) | 55,736 | 51,474 |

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
- **Typing numbers once.** The validator first typed every number when the schema asked (integer or not, finite or not)
  by scanning its characters again. The grammar already scans them, so it now leaves the type in the slot of the
  closing-bracket table that numbers do not use. numbers/2kB went from 10.53 µs to 6.41 µs (Ajv on `JSON.parse`: 8.76
  µs), and numbers/100kB from 595 µs to 381 µs (Ajv: 500 µs), in one run on Node.js 26 at the time; the final tables
  have 6.21 µs and 385.12 µs. `validate` alone stays within 4%.
- **What `JSON.parse` makes, and what the addon has to make to be the same to the code that reads it.** Values of 1 to 9
  characters of one-byte text are internalized, longer ones are not. Objects of up to 127 members have the hidden class
  of a literal, from 128 on they are dictionaries. Arrays are packed, of small integers, doubles or anything. The memory
  of a value made by `json.parse` is the same within 8% because it follows these.
- **One object in dictionary mode makes a reader slow for good.** Eight reads of members at one place took 73 ns instead
  of 12.5 ns after one such object had passed, also for all later objects. So `json.parse` makes one only where the keys
  are data, or where `JSON.parse` does.
- **An object per request can keep the body of every request alive.** `express.validate()` first kept the value, the
  number and the length of a body in an object on the request. On Node.js 22 V8 allocated these among the old objects
  after a while (allocation sites whose objects survive), where each kept its value alive until the next full
  collection, long after its request: with bodies of 16 kB, 14 of 16 MB survived every collection of the young
  generation, which took 17 ms instead of 0.7. The three are on the request itself now: 5,588 requests per second
  instead of 3,963. On Node.js 24 and 26 most of the young generation survives with bodies of that size in any
  application of the Express layer, also with `JSON.parse` and before this work (40 ms for each collection on Node.js
  24); with `--no-maglev` it does not. That cause is not in what makes the value, and is open.
- **`Array::New` has no doubles.** It makes an array of pointers, so each number that is no small integer is an object
  of its own: 16 bytes more, and slower to read. V8's API has no way to make an array of doubles; copying one in
  JavaScript has.
- **A level of nesting takes about 450 bytes of the stack** in the pass that makes the value, and a worker thread may
  have as little as 192 kB left. Hence the limit of 100 levels, past which `JSON.parse`, which does not recurse, is
  asked.
- **A key of digits is an index.** V8 keeps such members apart from the named ones. Setting 12 of them takes 2.2 to
  3.5 µs by any way of the API, 1.4 µs in `JSON.parse`.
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
  - `contains` beside `prefixItems`: where only the first error is asked for, an array too short to reach the first
    prefix item that says something passes any `contains`. An empty array in an array of arrays passes `contains` if the
    array before it did.
  - `unevaluatedProperties` and `unevaluatedItems`: beside a `dependentSchemas`, a `then` or an `else` that does not
    apply, what `properties` or `allOf` evaluated can be forgotten; what an `anyOf` inside a branch that failed had
    evaluated counts; the names of `Object.prototype` count as evaluated; and inside an array or a dictionary what one
    item evaluated counts for the next, as the variable that holds it is not reset: `{ items: { anyOf: [{ properties: {
    k: { type: "number" }, e: {} } }, { required: ["e"] }], unevaluatedProperties: false } }` refuses
    `[{"k":"x","e":1}]` and takes `[null,{"k":"x","e":1}]`. `uWS.json` refuses both.
  - `patternProperties` beside an `anyOf` can give a validator that throws a `TypeError` (`Cannot set properties of
    undefined`), as it notes what was evaluated in a variable that is not set. And it can go on after a key that failed
    and then give the error of a later pattern alone; the verdict is the same. Both come with the notes that Ajv's class
    for 2020-12 keeps for the two keywords above; the tests turn them off for the schemas that have neither.
  - `uniqueItems` with items of type `string` does not see that `"__proto__"` comes twice.

  In each of these `uWS.json` gives the verdict of the specification. The tests leave them out of the comparison.
- **Where `compile` refuses what Ajv takes.** Besides the keywords above, all definitions are checked when the schema is
  compiled, also those that nothing refers to: one with a `$ref` to nothing is an error here, and for Ajv only once it is
  used. So is a `$ref` that goes round without a value in between, at which Ajv's function exhausts the stack when it is
  called. The other way round Ajv refuses a schema that has one URI twice, where here only a `$ref` to it is an error, and
  it does not find an `$id` in `dependentSchemas` or `prefixItems`.
- **What made room for the new keywords.** With the first version of them the old workloads took up to 15% longer
  (nested). Three things took that back and more. The step that most values need, a type and nothing else, is a function
  of its own, apart from the one that checks keywords. A schema that is asked only whether it passes (a branch of an
  `anyOf`, `not`, `if`) runs without recording failures, and leaves an object at the first member that cannot be there.
  And the keywords of objects that few schemas have are behind one flag, set when the schema is compiled. The walk in
  JavaScript got two of its own: a member or an item that needs no more than a type, and has it, is passed before the
  path to it is noted, and what looks a key up in `patternProperties` is apart, so that other objects make no closure.
- **A chain of `$ref` took the cube of its length to compile.** Each definition that is only another `$ref` was followed
  to its end again, with a search through the list of those passed and through the members of `$defs` at each step: 10
  ms for 100, 0.45 s for 400, 5.9 s for 800. At that rate 2,000 take minutes, where the compiler before the keywords
  refused them in 70 ms, and 20,000 days: a probe was stopped after 3 hours. Nothing ended it, as the limit of 1,024
  counted what was left after the chain had been taken out. The limit counts each `$ref` now, the chain is followed
  once, and members are found by an index. The other places that grew with a square were found by the families
  [above](#time-and-memory-by-size): names that were searched in a list (`required`, `$id`, `const`), a definition
  compiled again for each path to it, a pattern whose repetitions of nothing were unrolled.
- **Work that no step counts.** `maxSteps` bounds what is counted, and not all was: the items of an array counted again
  for its `maxItems` each time a schema came by (3.6 s for 10 kB in a schema with two ways at each level, now 0.1 s),
  the constants of an `enum`, the names of `properties`, the keys of a value against each pattern.
- **A `$comment` beside a `$ref` changes Ajv's errors.** A definition of only another `$ref` is followed by Ajv, one that
  has a `$comment` too becomes a function of its own, and then an `if` around it has the last word in place of what
  failed inside. The first version took both for the same, and 7 of the 28 schemas now in the tests had another first
  error than Ajv gives.
- **Two limits that refused what is valid.** The hash by which `uniqueItems` finds equal items was 0 for each item like
  `[i,[i]]`, so that all of them were compared: 10 kB gave `maxSteps`. And with `allErrors` the errors that an `anyOf`
  drops kept their 64 steps: so did a list of valid unions of 100 objects of 10 kB.
- **An error per byte must be cheap.** Each error of an `enum` had a copy of all its values: 97 MB and 1.1 s for a wrong
  body of 10 kB. The errors of one validation share them now, as Ajv's share the schema's own. What is the same in each
  error of a node (the path in the schema, the keyword, the message) is made once for a validation, and the object by a
  template instead of member by member: 2 to 4 times as fast.
- **Names that are keywords.** The search for each `$id` left out what is under `default`, `const`, `enum` and `examples`,
  as that is data, and did so for a property or a definition of such a name too, whose `$id` was then not seen: a `$ref`
  below it was looked up in the schema around it, and gave the other verdict. It knows now which objects have names for
  keys. Ajv has a like fault left: a JSON Pointer that goes through a name such as `enum` or `properties` takes no note
  of the `$id` there.
- **A `$ref` has a base.** A relative one was compared with each `$id` as it is written. Where two resources have a
  schema `b` each it has to be the one of its own, and where its own has none it is an error, not the other's.
- **A product in an innocent place.** `unevaluatedProperties` beside `dependentSchemas` looked through the members of the
  object once for each name, where the sum was counted: 4,000 names and 100,000 members took 8.5 s, and 1,000 names met in
  2^6 ways 14.8 s on 25,000 members, without `maxSteps`. The names that are there are found once now: 0.19 s for the
  latter.
- **The length of a text that is gone.** A value that a handler put into `req.body` has no text, and the steps it may take
  came from `Content-Length`: none in chunks, too few for a body that was compressed, so a valid array of 1.5 million
  numbers ended at `maxSteps`. It is validated with the least allowance first, and only where that is used up again with
  the one for the length of its JSON.
- **A plan must know each keyword that looks at names.** A plan passes over the keys of an object, so a keyword about
  them that it does not know would be left out without a word. `makePlan()` refuses an object with one, and the random
  comparison gives each schema texts whose objects have the same keys three times and more, so that plans are made and
  used: with keys that are new each time it had hardly met one.
- **The regular expressions that `ajv-formats` uses are not those of the RFCs.** `email` takes no quoted local part,
  `hostname` takes a name that ends in a dot and one of digits only, `time` needs a time zone and takes the second 60
  only where it is the last one of the day in UTC, `date-time` takes a space for the `T`. The formats here are written
  from the RFCs, then compared with `ajv-formats` string by string until no difference was left.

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

  | ABI | gcc before `uWS.json` | gcc after | | clang before | clang after | |
  |---|--:|--:|--:|--:|--:|--:|
  | 127 (Node.js 22) | 7,349,576 | 7,776,456 | +426,880 (+5.8%) | 7,476,072 | 7,837,712 | +361,640 (+4.8%) |
  | 137 (Node.js 24) | 7,353,704 | 7,780,584 | +426,880 (+5.8%) | 7,477,320 | 7,839,088 | +361,768 (+4.8%) |
  | 147 (Node.js 26) | 7,361,896 | 7,788,744 | +426,848 (+5.8%) | 7,487,144 | 7,848,848 | +361,704 (+4.8%) |

  Making values and keeping bodies (`json.parse`, the validator's `parse`, `express.validate()`) came later and added
  36,960 to 41,024 bytes by gcc (+0.5%): 8,112,856, 8,125,176 and 8,129,176 bytes. The keywords, formats and patterns of
  `compile` (`src/JsonPattern.h` and most of what `src/Json.h` grew by) came after them, with other changes of the addon
  in between, and added 155,712, 155,712 and 159,840 bytes (+1.9%), to 8,379,320, 8,383,448 and 8,399,768 bytes, and
  8,496,112, 8,499,312 and 8,512,720 by clang.

- The cost to a program that does not use `uWS.json`: `require` of `dist/index.js` in a fresh process takes 6.36 ms
  (5.50–7.63) against 4.97 ms (3.43–5.33) before, and the resident memory after it is 46.0 MB against 45.4 MB (Node.js
  26, clang builds, 21 processes each, interleaved). Loading the `.node` alone does not change (3.42 ms against 3.87 ms,
  inside the spread). The time is `src/json.js` (26.6 KB then, 0.8 ms of it to compile), whose JavaScript `compile` only
  Bun ran. Now that it knows the formats and the other keywords the file has 68 KB, and 34 KB without them, which makes
  no difference: 5.70 ms (4.51–7.42) and 47.6 MB, against 6.02 ms (4.61–8.56) and 47.8 MB with the file and the addon
  from before them (gcc builds, 25 processes each, in turns).

- arm64 was cross-compiled with zig (`aarch64-linux-gnu`): `simdjson.cpp` (35 `arm64::` symbols, no fallback) and
  `src/Json.h` in a test addon, again with the keywords, for the headers of the three versions. Neither was run, and the
  whole `addon.cpp` was not cross-compiled.

## Tests

`tests/json.js` needs nothing installed, and runs on Node.js 22, 24, 26 and Bun:

- edge-case tables for each function: every input form (string, `Buffer`, a `Uint8Array` at an offset,
  `ArrayBuffer`, `DataView`, `SharedArrayBuffer`), invalid UTF-8, lone surrogates, detached and resizable buffers,
  the pointers of RFC 6901, every keyword with the first and with all errors, what `compile` refuses and its message,
  deep schemas and values, schemas that would take exponential time;
- a seeded random set (texts, mutations of them, pointers, schemas) checked against `JSON.parse`, and under Node.js
  against `src/json.js`; generated patterns on strings made for them, against `new RegExp(pattern, 'u')`;
- `json.parse` against `JSON.parse`: a table of 300 texts (repeated keys, `"__proto__"`, keys that are indexes, `-0`,
  numbers past the range and the precision of a double, lone surrogates, every escape at each place of the 8 bytes
  that are looked at together, 99 to 5,000 levels), four times over and in every input form, and PARSES random texts,
  a sixth of them broken, in memory of their own length. Compared are the value, member by member with the order of
  the keys, the prototypes, the attributes and the sign of 0, or the name and the message of the error;
- the three ways that make or check a value besides the verdict, the `parse` of a validator, a text kept for
  `express.validate()` and a value checked in JavaScript, against the validator and `JSON.parse`: for every random
  validator, with the first and with all errors, then with the same keys and other values; and the limits of the texts
  that are kept, numbers given back twice, another text read in between;
- with Ajv and ajv-formats (`JSON_TEST_MODULES=<a node_modules>`): strings near the edges of each format; the verdict,
  the first error and all errors for `PAIRS` (default 20,000) pairs of a random schema, of all keywords, and a value
  made for it, which often breaks it in a place or two, by the validator and by those three ways, three times each so
  that a plan is made and used; and the same for the schemas of `tests/json-schemas.js` with values made for them.
  Without Ajv it says it skipped;
- with Ajv also where a `$ref` leads: `LINKS` (default 1,000) random schemas of few keywords with an `$id` here and there
  and names that are keywords elsewhere, whose `$ref` go by JSON Pointer or URI. What both take is compared, and what
  only `compile` refuses has to be a definition that Ajv refuses as well once something refers to it;
- what compiling and validating take as schemas and bodies grow: `tests/json-growth.js`, 128 cases in processes of their
  own (see [Time and memory by size](#time-and-memory-by-size)).

Results: 140,590 checks pass on Node.js 22.23.5, 24.23.0 and 26.15.0 each, and 112,243 on Bun 1.4.5, with the defaults
(`SEED=1 CASES=3000 PARSES=20000`) and without Ajv. The suites of the addon pass on the four, as do
`tests/express/security.js` (79 cases on each Node.js, 73 on Bun), `tests/express/validate.js` and, on Node.js 26, the
1,261 tests of Express that `tests/express/run.js` runs.

With Ajv, the collected schemas and `PAIRS=20000` it is 687,849 checks on each Node.js, which pass with the addon built by
clang 18.1 (zig c++ over the libstdc++ of gcc 14, as clang++-18 builds the release). `src/Json.h` compiles without a
warning under `-Wall -Wextra` with gcc 14.2 and with clang.

Pairs of a random schema and a value, each compared in verdict, first error and all errors, by the validator and by the
three other ways:

| | pairs | schemas | valid | errors compared | differences |
|---|--:|--:|--:|--:|--:|
| Node.js 22.23.5 | 120,113 | 6,237 | 83,248 | 84,887 | 0 |
| Node.js 24.23.0 | 120,113 | 6,237 | 83,248 | 84,887 | 0 |
| Node.js 26.15.0 | 120,113 | 6,237 | 83,248 | 84,887 | 0 |
| Bun 1.4.5 | 120,153 | 6,259 | 83,931 | 84,382 | 0 |
| Node.js 26.15.0, ASan and UBSan | 40,072 | 2,081 | 27,729 | 29,140 | 0 |

They ran as [Reproduce](#reproduce) says, in processes of 10,000 pairs, with a new Ajv every 500 schemas and within 2 GB
of heap. Peak resident memory was 478 to 628 MB per process on an earlier version, and 1,280 MB with the sanitizers.
Before there were the other ways, 1,702,057 pairs more on each of the four had compared the validator alone.

Left out of the comparison is what Ajv gets wrong (see [Findings](#findings)): a required `""`, members named `toString`
or `__proto__` where values are compared deeply, empty arrays beside `contains`, the shapes of `unevaluatedProperties`
and `unevaluatedItems` that it mistakes, and the pairs on which its validator throws. With one of these two keywords in
the schema two checks are looser: beside `patternProperties` the first error has to be one of Ajv's, not its last, and
where an `anyOf`, `oneOf` or `if` fails the list of all errors is compared without those of `unevaluated…`.

- Schemas of real use: 15,049 pairs of one of the 5,764 collected schemas that compile and a value made for it (10,248
  valid, 30,015 errors; on Bun 15,086, 10,312 and 35,210) agree in the verdict, the first error and all errors, on all
  four ways.
- Where a `$ref` leads: of 90,000 random schemas (`LINKS=15000`, seeds 1 to 6, Node.js 26) 17,889 were taken by both and
  compared on six values each, with the first and with all errors, as text and as value, with no difference; 6,310 more
  under ASan and UBSan, and 2,419 to 2,430 on each engine in the runs of the table.
- On versions before the last: formats against `ajv-formats`, 1,500,166 strings over 14 formats, and 680,034 more in the tests, with no difference.
- Patterns: 1.5 million strings on 59,900 generated patterns, and 9,234 on the 117 of the collected schemas, with no
  difference but V8's error (see [Patterns](#patterns)).
- Nesting by each keyword, 129 schemas and values as deep as they go, in a worker thread with 4 MB of stack: each ends
  with a verdict or `maxDepth`.
- `json.parse`, before the keywords came: 1,400,000 random texts and 25,000 random cases on each of Node.js 26.15.0,
  24.23.0 and 22.23.5 (seeds 5150, 5151 and 7300), 1,815,852 to 1,815,869 checks each, with 0 failures.
- Each part ran under ASan and UBSan, as `src/Json.h` alone in an addon built with `-fsanitize=address,undefined`: the
  grammar and the first validator (`SEED=1..5 CASES=30000`, 148,207 to 149,038 checks per seed), `json.parse` (115,000
  texts and 16,500 cases on each of the three, seeds 909, 2211 and 3301, 336,266 checks), and the code as it is, with
  all of it: the pairs in the table, and `SEED=1..3 CASES=6000 PARSES=40000 PAIRS=3000`, 1,952,954 checks. 0 reports and
  0 failures each time.
- The typings pass `node tests/types/run.js` (TypeScript 5.9.3 and 6.0.3 in every module configuration), and the OpenAPI
  document of OpenAI as one literal of 346 kB with 409 definitions is checked in 5.8 s at most, 4.0 s of which a small
  file takes too.

`tests/express/validate.js` has the tests of `express.validate()`, with 10,000 random bodies sent ten at a time, on
Node.js and Bun. `tests/express/lib/body-parser.js` compares the body parsers with those of Express 5.3.0 on random
requests, also where `express.json()` does not make the value in the addon.

## Reproduce

The numbers here were measured on an Intel Xeon E5-2696 v3 (Haswell, 2.3 GHz, 3.8 GHz turbo), Linux 6.12. The benchmark
ran on two reserved physical cores (the process measured on one, the load of the end-to-end benchmark on the other),
with nothing else on them. The engines were Node.js 22.23.5, 24.23.0 and 26.15.0, and Bun 1.4.5. The references were Ajv
8.20.0 with ajv-formats 3.0.1, Zod 4.6.7 and fast-json-stringify 8.0.0, installed outside the tree (`npm install
--ignore-scripts ajv@8.20.0 ajv-formats@3.0.1 zod@4.6.7 @sinclair/typebox@0.34.52 fast-json-stringify@8.0.0` in a
directory of their own; TypeBox is for the tests). The tables of `parse`, `validate`, `get` and `stringify`, and those
of the Express layer against the package as it was before `json.parse`, are from before `format`, `pattern` and the
other keywords came, which changed nothing of them (see [Where it pays](#where-it-pays)); those of `compile`, of the
`parse` of a validator and of the uWS server are from after. They were measured while the machine had other work on its
other cores.

Those three were measured again when compiling had been made linear, all work was counted as steps and errors had become
cheaper. On Node.js the median of `validate(buf)` is 0.91 to 1.14 times the one printed (over the workloads of a version
1.00 to 1.01 in the middle), that of the validator's `parse` 0.87 to 1.42 times (0.97 to 0.99), and the server's
requests per second 0.91 to 1.10 times. On Bun the server is at 0.94 to 1.13 times; a single median of the function
level is not to be relied on there: it went from 0.6 to 3.3 times, with the same minimum where it was looked into. The
last corrections (where a `$ref` leads, `dependentSchemas`) changed neither time nor instructions: −2.7 to +2.2% and
−0.8 to +0.1% in 12 workloads, measured both ways round.

```bash
# the function level: one group per call, 9 rounds, the candidates interleaved
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js validate 100B,2kB,100kB,10MB
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js compile 100B,2kB,100kB
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js keywords   # what each costs per value
JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js compile-memory   # heap per call
JSON_BENCH_MODULES=/path/to/node_modules NATIVE_GET=dist/uws_linux_x64_147.node \
  taskset -c 6 node benchmark/json.js get 100B,500B,1kB,2kB,100kB
JSON_BENCH_MODULES=/path/to/node_modules SERIALIZER=benchmark/json-serializer.js SERIALIZER_NAME=generated \
  taskset -c 6 node benchmark/json.js stringify 100B,2kB,100kB
bun benchmark/json.js validate 100B,2kB      # the same under Bun (no NATIVE_GET)

# parse: 64 texts of each kind in turn, one text again and again (with strings), with a schema, reading, memory
KINDS=flat,nested,array,numbers,strings,unicode,login,keyed,points,vector      # at 2kB order instead of login
VARIANTS=64 taskset -c 6 node benchmark/json.js parse 100B $KINDS
taskset -c 6 node benchmark/json.js parse 100B,2kB,100kB
VARIANTS=64 JSON_BENCH_MODULES=/path/to/node_modules taskset -c 6 node benchmark/json.js parse-schema 100B $KINDS,users
taskset -c 6 node benchmark/json.js read 100B,2kB,100kB
taskset -c 6 node --expose-gc benchmark/json.js memory 100B,2kB,100kB

# end to end: the server pinned to one core (BENCH_SERVER_CPU), the load to another
BENCH_SERVER_CPU=6 JSON_BENCH_MODULES=/path/to/node_modules taskset -c 7 node benchmark/json-e2e.js 100B,1kB,16kB 2 5
# with SHAPE=users: records with formats and patterns, and one more route for Zod

# the Express layer, with SHAPE=users as well; json@<the dist/index.js of another tree> is that build. The load
# generator is built by node benchmark/express/run.js
BENCH_SERVER_CPU=6 BENCH_CLIENT_CPU=7 JSON_BENCH_MODULES=/path/to/node_modules \
  node benchmark/json-express.js json,validate,ajv,zod,json@/path/to/base/dist/index.js 100B,1kB,16kB 5 2

# the cost of the require, in fresh processes: run it in this tree and in one without uWS.json, in turns
for i in $(seq 21); do
  taskset -c 6 node -e "const t = process.hrtime.bigint(); require('./dist/index.js');
    console.log(Number(process.hrtime.bigint() - t) / 1e6, process.memoryUsage().rss)"
done

# tests
JSON_TEST_MODULES=/path/to/node_modules SEED=1 CASES=20000 PARSES=1000000 node tests/json.js
node tests/json-growth.js                    # with a part of a name: what those cases take, for each way
node tests/express/validate.js

# the comparison with Ajv in volume: 10,000 pairs per process, a new Ajv every 500 schemas, each process within 2 GB of
# heap (under Bun BUN_JSC_forceRAMSize=2147483648 in place of the option)
for seed in $(seq 6001 6012); do
  JSON_TEST_MODULES=/path/to/node_modules SEED=$seed PAIRS=10000 CASES=0 PARSES=0 REAL=0 \
    node --max-old-space-size=2048 tests/json.js
done

# what the collected schemas use; JSON_OPENAPI=<a folder with the OpenAPI documents as .json>
JSON_TEST_MODULES=/path/to/node_modules JSON_OPENAPI=/path/to/documents node tests/json-schemas.js
```

The OpenAPI documents, each at its commit: `github/rest-api-description` 7bfc81c57c7e7a74cf09e3b9a8cd450afeaecba6 (the
one of api.github.com, 3.1), `discord/discord-api-spec` 215cac9bcc01daa6e48f99cd1b1773c0275c74af,
`openai/openai-openapi` f3810ac5531496e6b030c9f1d2bf1c5082dec3b8, `figma/rest-api-spec`
af027cd20aca8326a41115e4d15bbdf875158e81 and `stripe/openapi` bcfd59f49dcac84a84d63d304c62793dff6e5916 (3.0). Those that
are YAML were converted to JSON.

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
F="-fsanitize=address,undefined -fno-sanitize=vptr -fno-sanitize-recover=undefined -fno-omit-frame-pointer -g -O1 -march=x86-64-v3 -std=c++20 -fPIC -DSIMDJSON_IMPLEMENTATION_ICELAKE=0 -DSIMDJSON_IMPLEMENTATION_WESTMERE=0"
g++ $F -fvisibility=hidden -fvisibility-inlines-hidden -I targets -c targets/simdjson.cpp -o simdjson-asan.o
g++ $F -shared -I targets/node-v26.0.0/include/node -I targets -I src json-asan.cpp simdjson-asan.o -o json-asan.node
# the comparison with Ajv: SEED=6101 to 6108 as here; all of it: SEED=1 to 3 with CASES=6000 PARSES=40000 PAIRS=3000
LD_PRELOAD=$(gcc -print-file-name=libasan.so) ASAN_OPTIONS=detect_leaks=0 JSON_ADDON=$PWD/json-asan.node \
  JSON_TEST_MODULES=/path/to/node_modules SEED=6101 PAIRS=5000 CASES=0 PARSES=0 REAL=0 \
    node --max-old-space-size=2048 tests/json.js
```

## All numbers

Medians of 9 rounds per call, after 2 rounds of warm-up. The ratio columns divide the reference by `uWS.json`: `2.0×`
is twice as fast, `1/1.5` is 1.5 times as slow. For get, "vs own" compares with `JSON.parse` and reading the two
values with own-member checks, which is what `get` guarantees. "addon get" is the addon's `get` called directly,
without the 1 kB threshold. For parse the ratio says how many times as fast the addon is. The end-to-end cells are
requests per second and the server's cpu time per request.

### parse, node 26.15.0, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString())` | `json.parse(buf)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 877 ns (862 ns–1.57 µs) | 472 ns (462 ns–583 ns) | 1.86× |
| nested/100B (60 B) | 769 ns (753 ns–1.52 µs) | 495 ns (485 ns–719 ns) | 1.55× |
| array/100B (183 B) | 1.86 µs (1.84 µs–2.24 µs) | 1.07 µs (1.07 µs–1.11 µs) | 1.74× |
| numbers/100B (103 B) | 831 ns (824 ns–840 ns) | 750 ns (749 ns–756 ns) | 1.11× |
| strings/100B (88 B) | 591 ns (589 ns–605 ns) | 477 ns (465 ns–500 ns) | 1.24× |
| unicode/100B (231 B) | 2.28 µs (2.27 µs–2.32 µs) | 1.51 µs (1.50 µs–1.55 µs) | 1.51× |
| login/100B (88 B) | 740 ns (733 ns–766 ns) | 442 ns (434 ns–445 ns) | 1.67× |
| keyed/100B (82 B) | 1.28 µs (1.27 µs–1.29 µs) | 724 ns (720 ns–731 ns) | 1.77× |
| points/100B (182 B) | 2.02 µs (2.00 µs–2.13 µs) | 1.08 µs (1.07 µs–1.15 µs) | 1.87× |
| vector/100B (134 B) | 1.11 µs (1.10 µs–1.12 µs) | 770 ns (763 ns–804 ns) | 1.44× |
| flat/2kB (1671 B) | 10.56 µs (10.45 µs–11.68 µs) | 4.73 µs (4.58 µs–7.25 µs) | 2.23× |
| nested/2kB (2455 B) | 23.95 µs (23.71 µs–28.44 µs) | 13.96 µs (13.82 µs–14.88 µs) | 1.72× |
| array/2kB (2023 B) | 17.15 µs (16.87 µs–19.27 µs) | 9.32 µs (9.26 µs–9.51 µs) | 1.84× |
| numbers/2kB (2000 B) | 10.68 µs (10.63 µs–11.27 µs) | 9.05 µs (8.99 µs–12.95 µs) | 1.18× |
| strings/2kB (2016 B) | 6.94 µs (6.88 µs–7.05 µs) | 5.04 µs (4.99 µs–5.43 µs) | 1.38× |
| unicode/2kB (2407 B) | 20.80 µs (20.57 µs–21.12 µs) | 15.26 µs (15.21 µs–15.69 µs) | 1.36× |
| order/2kB (439 B) | 3.67 µs (3.63 µs–3.70 µs) | 2.01 µs (1.99 µs–2.06 µs) | 1.83× |
| keyed/2kB (1810 B) | 18.48 µs (18.34 µs–19.75 µs) | 8.30 µs (8.24 µs–8.79 µs) | 2.23× |
| points/2kB (3178 B) | 26.20 µs (25.93 µs–26.56 µs) | 13.16 µs (12.96 µs–13.27 µs) | 1.99× |
| vector/2kB (2011 B) | 8.15 µs (8.11 µs–8.69 µs) | 5.50 µs (5.43 µs–5.68 µs) | 1.48× |
| flat/100kB (92993 B) | 1.30 ms (1.28 ms–1.40 ms) | 816.22 µs (798.86 µs–898.31 µs) | 1.59× |
| nested/100kB (163665 B) | 1.60 ms (1.56 ms–1.70 ms) | 1.02 ms (982.03 µs–1.19 ms) | 1.57× |
| array/100kB (100022 B) | 794.46 µs (785.31 µs–819.36 µs) | 462.25 µs (451.25 µs–467.81 µs) | 1.72× |
| numbers/100kB (100002 B) | 480.82 µs (476.85 µs–490.77 µs) | 451.03 µs (448.93 µs–456.91 µs) | 1.07× |
| strings/100kB (100025 B) | 272.68 µs (267.71 µs–274.07 µs) | 210.38 µs (209.25 µs–215.74 µs) | 1.30× |
| unicode/100kB (119304 B) | 939.54 µs (917.80 µs–1.19 ms) | 726.69 µs (721.22 µs–877.43 µs) | 1.29× |
| keyed/100kB (87009 B) | 786.54 µs (772.68 µs–841.23 µs) | 447.99 µs (439.74 µs–456.78 µs) | 1.76× |
| points/100kB (153649 B) | 1.24 ms (1.23 ms–1.30 ms) | 636.97 µs (613.88 µs–707.03 µs) | 1.95× |
| vector/100kB (99699 B) | 350.13 µs (347.34 µs–356.68 µs) | 267.88 µs (263.43 µs–268.88 µs) | 1.31× |

### parse, node 24.23.0, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString())` | `json.parse(buf)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 975 ns (963 ns–1.73 µs) | 468 ns (459 ns–792 ns) | 2.08× |
| nested/100B (60 B) | 814 ns (796 ns–823 ns) | 489 ns (483 ns–840 ns) | 1.66× |
| array/100B (183 B) | 2.02 µs (2.01 µs–2.55 µs) | 1.06 µs (1.05 µs–1.50 µs) | 1.91× |
| numbers/100B (103 B) | 883 ns (870 ns–910 ns) | 736 ns (728 ns–742 ns) | 1.20× |
| strings/100B (88 B) | 716 ns (690 ns–721 ns) | 480 ns (476 ns–487 ns) | 1.49× |
| unicode/100B (231 B) | 2.23 µs (2.21 µs–2.32 µs) | 1.51 µs (1.49 µs–1.72 µs) | 1.48× |
| login/100B (88 B) | 850 ns (819 ns–860 ns) | 431 ns (423 ns–442 ns) | 1.97× |
| keyed/100B (82 B) | 1.44 µs (1.41 µs–1.48 µs) | 709 ns (703 ns–726 ns) | 2.03× |
| points/100B (182 B) | 2.06 µs (2.03 µs–2.07 µs) | 1.07 µs (1.06 µs–1.12 µs) | 1.93× |
| vector/100B (134 B) | 1.14 µs (1.12 µs–1.16 µs) | 771 ns (761 ns–829 ns) | 1.48× |
| flat/2kB (1671 B) | 9.88 µs (9.76 µs–10.48 µs) | 4.53 µs (4.46 µs–6.10 µs) | 2.18× |
| nested/2kB (2455 B) | 24.39 µs (24.08 µs–26.38 µs) | 13.40 µs (13.25 µs–14.54 µs) | 1.82× |
| array/2kB (2023 B) | 17.53 µs (17.10 µs–20.85 µs) | 9.12 µs (9.02 µs–9.43 µs) | 1.92× |
| numbers/2kB (2000 B) | 10.49 µs (10.42 µs–14.27 µs) | 8.97 µs (8.90 µs–9.17 µs) | 1.17× |
| strings/2kB (2016 B) | 6.67 µs (6.63 µs–6.72 µs) | 4.80 µs (4.76 µs–4.83 µs) | 1.39× |
| unicode/2kB (2407 B) | 20.99 µs (20.76 µs–21.11 µs) | 15.17 µs (15.05 µs–15.82 µs) | 1.38× |
| order/2kB (439 B) | 3.72 µs (3.68 µs–3.78 µs) | 1.95 µs (1.94 µs–2.12 µs) | 1.91× |
| keyed/2kB (1810 B) | 18.56 µs (18.44 µs–18.85 µs) | 8.04 µs (7.97 µs–9.34 µs) | 2.31× |
| points/2kB (3178 B) | 24.25 µs (23.78 µs–24.98 µs) | 12.85 µs (12.76 µs–13.11 µs) | 1.89× |
| vector/2kB (2011 B) | 7.38 µs (7.30 µs–7.51 µs) | 5.60 µs (5.56 µs–5.87 µs) | 1.32× |
| flat/100kB (92993 B) | 1.51 ms (1.46 ms–1.68 ms) | 981.33 µs (924.35 µs–1.01 ms) | 1.54× |
| nested/100kB (163665 B) | 1.74 ms (1.68 ms–1.83 ms) | 966.33 µs (923.82 µs–1.02 ms) | 1.80× |
| array/100kB (100022 B) | 836.71 µs (810.88 µs–871.44 µs) | 447.11 µs (434.53 µs–458.88 µs) | 1.87× |
| numbers/100kB (100002 B) | 483.62 µs (480.66 µs–489.85 µs) | 437.89 µs (429.77 µs–441.51 µs) | 1.10× |
| strings/100kB (100025 B) | 265.12 µs (260.43 µs–267.42 µs) | 209.54 µs (206.64 µs–226.34 µs) | 1.27× |
| unicode/100kB (119304 B) | 1.08 ms (1.05 ms–1.20 ms) | 719.78 µs (714.21 µs–836.69 µs) | 1.50× |
| keyed/100kB (87009 B) | 829.88 µs (810.20 µs–1.01 ms) | 438.45 µs (435.46 µs–507.82 µs) | 1.89× |
| points/100kB (153649 B) | 1.25 ms (1.25 ms–1.38 ms) | 607.26 µs (598.36 µs–760.46 µs) | 2.06× |
| vector/100kB (99699 B) | 325.00 µs (321.35 µs–326.56 µs) | 264.86 µs (261.71 µs–270.46 µs) | 1.23× |

### parse, node 22.23.5, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString())` | `json.parse(buf)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 1.76 µs (1.75 µs–1.82 µs) | 976 ns (938 ns–1.82 µs) | 1.80× |
| nested/100B (60 B) | 824 ns (794 ns–1.17 µs) | 507 ns (492 ns–560 ns) | 1.63× |
| array/100B (183 B) | 1.91 µs (1.90 µs–2.06 µs) | 1.09 µs (1.09 µs–1.11 µs) | 1.75× |
| numbers/100B (103 B) | 1.05 µs (1.04 µs–1.48 µs) | 745 ns (740 ns–776 ns) | 1.41× |
| strings/100B (88 B) | 637 ns (624 ns–647 ns) | 484 ns (476 ns–487 ns) | 1.32× |
| unicode/100B (231 B) | 2.99 µs (2.94 µs–3.04 µs) | 1.74 µs (1.72 µs–1.76 µs) | 1.72× |
| login/100B (88 B) | 1.47 µs (760 ns–1.49 µs) | 857 ns (430 ns–863 ns) | 1.72× |
| keyed/100B (82 B) | 1.38 µs (1.37 µs–1.65 µs) | 723 ns (720 ns–735 ns) | 1.91× |
| points/100B (182 B) | 2.61 µs (2.58 µs–2.73 µs) | 1.07 µs (1.06 µs–1.09 µs) | 2.44× |
| vector/100B (134 B) | 1.57 µs (1.56 µs–2.02 µs) | 791 ns (776 ns–794 ns) | 1.98× |
| flat/2kB (1671 B) | 9.69 µs (9.58 µs–9.72 µs) | 4.64 µs (4.59 µs–5.45 µs) | 2.09× |
| nested/2kB (2455 B) | 24.15 µs (23.97 µs–24.39 µs) | 13.81 µs (13.73 µs–14.09 µs) | 1.75× |
| array/2kB (2023 B) | 17.41 µs (17.26 µs–19.87 µs) | 9.33 µs (9.26 µs–9.48 µs) | 1.87× |
| numbers/2kB (2000 B) | 14.67 µs (14.55 µs–14.88 µs) | 8.96 µs (8.93 µs–9.26 µs) | 1.64× |
| strings/2kB (2016 B) | 6.85 µs (6.75 µs–7.76 µs) | 4.99 µs (4.97 µs–5.02 µs) | 1.37× |
| unicode/2kB (2407 B) | 29.83 µs (29.61 µs–30.57 µs) | 15.41 µs (15.33 µs–15.54 µs) | 1.94× |
| order/2kB (439 B) | 3.77 µs (3.73 µs–4.00 µs) | 1.99 µs (1.99 µs–2.00 µs) | 1.89× |
| keyed/2kB (1810 B) | 19.23 µs (18.97 µs–19.50 µs) | 8.33 µs (8.23 µs–8.97 µs) | 2.31× |
| points/2kB (3178 B) | 37.16 µs (37.06 µs–37.46 µs) | 12.96 µs (12.84 µs–13.01 µs) | 2.87× |
| vector/2kB (2011 B) | 15.76 µs (15.63 µs–15.85 µs) | 5.52 µs (5.48 µs–5.75 µs) | 2.86× |
| flat/100kB (92993 B) | 1.53 ms (1.45 ms–1.54 ms) | 950.95 µs (943.73 µs–1.00 ms) | 1.61× |
| nested/100kB (163665 B) | 1.78 ms (1.68 ms–1.81 ms) | 1.01 ms (963.66 µs–1.09 ms) | 1.76× |
| array/100kB (100022 B) | 815.51 µs (796.27 µs–831.99 µs) | 458.05 µs (446.98 µs–461.31 µs) | 1.78× |
| numbers/100kB (100002 B) | 665.11 µs (655.81 µs–676.45 µs) | 440.72 µs (439.50 µs–443.95 µs) | 1.51× |
| strings/100kB (100025 B) | 278.19 µs (272.52 µs–283.89 µs) | 213.74 µs (210.65 µs–233.69 µs) | 1.30× |
| unicode/100kB (119304 B) | 1.49 ms (1.48 ms–1.60 ms) | 753.49 µs (725.39 µs–785.89 µs) | 1.98× |
| keyed/100kB (87009 B) | 838.44 µs (815.10 µs–869.11 µs) | 465.51 µs (459.95 µs–475.64 µs) | 1.80× |
| points/100kB (153649 B) | 1.98 ms (1.90 ms–2.01 ms) | 641.68 µs (625.93 µs–690.69 µs) | 3.09× |
| vector/100kB (99699 B) | 744.51 µs (739.07 µs–778.08 µs) | 268.14 µs (264.31 µs–270.60 µs) | 2.78× |

### parse of a string, node 26.15.0, 9 rounds, one text, median (min–max)

| text | `JSON.parse(string)` | `json.parse(string)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 680 ns (672 ns–1.08 µs) | 537 ns (528 ns–919 ns) | 1.27× |
| nested/100B (60 B) | 615 ns (595 ns–831 ns) | 617 ns (607 ns–975 ns) | 1.00× |
| array/100B (183 B) | 1.57 µs (1.55 µs–2.59 µs) | 1.10 µs (1.09 µs–2.05 µs) | 1.43× |
| numbers/100B (103 B) | 620 ns (610 ns–638 ns) | 636 ns (626 ns–658 ns) | 0.97× |
| strings/100B (88 B) | 325 ns (320 ns–336 ns) | 338 ns (335 ns–400 ns) | 0.96× |
| unicode/100B (231 B) | 1.64 µs (1.63 µs–1.65 µs) | 1.68 µs (1.66 µs–1.82 µs) | 0.98× |
| flat/2kB (1671 B) | 9.35 µs (9.26 µs–9.41 µs) | 4.71 µs (4.69 µs–4.75 µs) | 1.99× |
| nested/2kB (2455 B) | 23.04 µs (22.85 µs–24.99 µs) | 14.10 µs (13.94 µs–14.25 µs) | 1.63× |
| array/2kB (2023 B) | 14.78 µs (14.70 µs–16.14 µs) | 8.90 µs (8.82 µs–9.08 µs) | 1.66× |
| numbers/2kB (2000 B) | 7.92 µs (7.85 µs–8.32 µs) | 7.91 µs (7.88 µs–8.02 µs) | 1.00× |
| strings/2kB (2016 B) | 4.51 µs (4.46 µs–7.29 µs) | 4.52 µs (4.50 µs–5.38 µs) | 1.00× |
| unicode/2kB (2407 B) | 15.11 µs (15.06 µs–15.19 µs) | 15.11 µs (15.05 µs–15.27 µs) | 1.00× |
| flat/100kB (92993 B) | 1.30 ms (1.27 ms–1.34 ms) | 822.54 µs (802.07 µs–842.40 µs) | 1.58× |
| nested/100kB (163665 B) | 1.57 ms (1.54 ms–2.20 ms) | 1.01 ms (986.61 µs–1.03 ms) | 1.55× |
| array/100kB (100022 B) | 781.79 µs (757.18 µs–831.14 µs) | 472.11 µs (450.56 µs–527.59 µs) | 1.66× |
| numbers/100kB (100002 B) | 480.75 µs (475.91 µs–491.18 µs) | 478.50 µs (476.20 µs–607.55 µs) | 1.00× |
| strings/100kB (100025 B) | 274.66 µs (273.56 µs–276.98 µs) | 274.08 µs (273.06 µs–278.26 µs) | 1.00× |
| unicode/100kB (119304 B) | 778.20 µs (760.10 µs–1.29 ms) | 776.33 µs (759.32 µs–1.22 ms) | 1.00× |

### parse of a string, node 24.23.0, 9 rounds, one text, median (min–max)

| text | `JSON.parse(string)` | `json.parse(string)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 652 ns (647 ns–990 ns) | 516 ns (506 ns–883 ns) | 1.26× |
| nested/100B (60 B) | 575 ns (566 ns–983 ns) | 588 ns (579 ns–970 ns) | 0.98× |
| array/100B (183 B) | 1.63 µs (1.58 µs–1.68 µs) | 1.12 µs (1.10 µs–1.14 µs) | 1.46× |
| numbers/100B (103 B) | 570 ns (567 ns–583 ns) | 585 ns (581 ns–600 ns) | 0.97× |
| strings/100B (88 B) | 328 ns (327 ns–338 ns) | 341 ns (338 ns–353 ns) | 0.96× |
| unicode/100B (231 B) | 1.59 µs (1.57 µs–1.61 µs) | 1.65 µs (1.63 µs–1.68 µs) | 0.96× |
| flat/2kB (1671 B) | 9.31 µs (9.27 µs–9.37 µs) | 5.09 µs (5.08 µs–5.15 µs) | 1.83× |
| nested/2kB (2455 B) | 23.11 µs (22.91 µs–24.40 µs) | 14.36 µs (14.25 µs–14.97 µs) | 1.61× |
| array/2kB (2023 B) | 15.68 µs (15.57 µs–15.88 µs) | 9.17 µs (9.14 µs–9.25 µs) | 1.71× |
| numbers/2kB (2000 B) | 8.22 µs (8.13 µs–8.28 µs) | 8.20 µs (8.16 µs–8.28 µs) | 1.00× |
| strings/2kB (2016 B) | 4.63 µs (4.60 µs–4.70 µs) | 4.66 µs (4.64 µs–4.81 µs) | 0.99× |
| unicode/2kB (2407 B) | 15.31 µs (15.25 µs–15.51 µs) | 15.37 µs (15.28 µs–15.91 µs) | 1.00× |
| flat/100kB (92993 B) | 1.49 ms (1.43 ms–1.51 ms) | 1.00 ms (951.59 µs–1.03 ms) | 1.49× |
| nested/100kB (163665 B) | 1.57 ms (1.55 ms–1.62 ms) | 1.03 ms (1.02 ms–1.03 ms) | 1.52× |
| array/100kB (100022 B) | 793.02 µs (783.99 µs–928.23 µs) | 492.83 µs (480.80 µs–519.86 µs) | 1.61× |
| numbers/100kB (100002 B) | 480.75 µs (478.79 µs–484.74 µs) | 480.90 µs (479.28 µs–498.23 µs) | 1.00× |
| strings/100kB (100025 B) | 276.90 µs (275.90 µs–277.76 µs) | 277.05 µs (275.34 µs–279.11 µs) | 1.00× |
| unicode/100kB (119304 B) | 811.66 µs (784.64 µs–832.12 µs) | 793.40 µs (788.00 µs–810.09 µs) | 1.02× |

### parse of a string, node 22.23.5, 9 rounds, one text, median (min–max)

| text | `JSON.parse(string)` | `json.parse(string)` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 685 ns (674 ns–720 ns) | 582 ns (574 ns–739 ns) | 1.18× |
| nested/100B (60 B) | 629 ns (617 ns–881 ns) | 635 ns (626 ns–853 ns) | 0.99× |
| array/100B (183 B) | 1.64 µs (1.60 µs–1.68 µs) | 1.26 µs (1.24 µs–1.29 µs) | 1.30× |
| numbers/100B (103 B) | 775 ns (767 ns–790 ns) | 841 ns (824 ns–891 ns) | 0.92× |
| strings/100B (88 B) | 355 ns (351 ns–358 ns) | 411 ns (398 ns–414 ns) | 0.86× |
| unicode/100B (231 B) | 1.61 µs (1.59 µs–1.65 µs) | 1.73 µs (1.70 µs–1.80 µs) | 0.93× |
| flat/2kB (1671 B) | 9.08 µs (9.04 µs–9.17 µs) | 5.28 µs (5.23 µs–5.30 µs) | 1.72× |
| nested/2kB (2455 B) | 22.96 µs (22.83 µs–23.01 µs) | 14.85 µs (14.75 µs–14.98 µs) | 1.55× |
| array/2kB (2023 B) | 15.56 µs (15.33 µs–16.00 µs) | 9.46 µs (9.38 µs–9.71 µs) | 1.64× |
| numbers/2kB (2000 B) | 10.88 µs (10.76 µs–10.97 µs) | 11.02 µs (10.85 µs–11.22 µs) | 0.99× |
| strings/2kB (2016 B) | 4.75 µs (4.68 µs–4.86 µs) | 4.81 µs (4.74 µs–5.03 µs) | 0.99× |
| unicode/2kB (2407 B) | 15.15 µs (15.00 µs–15.95 µs) | 15.29 µs (15.13 µs–15.79 µs) | 0.99× |
| flat/100kB (92993 B) | 1.45 ms (1.43 ms–1.53 ms) | 1.03 ms (985.94 µs–1.06 ms) | 1.41× |
| nested/100kB (163665 B) | 1.58 ms (1.54 ms–1.60 ms) | 1.05 ms (1.03 ms–1.06 ms) | 1.50× |
| array/100kB (100022 B) | 774.69 µs (767.72 µs–785.05 µs) | 486.40 µs (480.32 µs–491.85 µs) | 1.59× |
| numbers/100kB (100002 B) | 678.39 µs (676.27 µs–793.20 µs) | 689.54 µs (676.80 µs–905.58 µs) | 0.98× |
| strings/100kB (100025 B) | 279.82 µs (278.54 µs–287.91 µs) | 279.85 µs (278.81 µs–284.86 µs) | 1.00× |
| unicode/100kB (119304 B) | 796.76 µs (771.09 µs–813.87 µs) | 800.63 µs (777.77 µs–826.49 µs) | 1.00× |

### parse of a validator, node 26.15.0, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString()) + ajv` | `validator.parse(buf)` | `validate(buf) && JSON.parse(buf.toString())` | `zod.parse(JSON.parse(buf.toString()))` | ratio |
|---|--:|--:|--:|--:|--:|
| flat/100B (84 B) | 1.16 µs (1.12 µs–2.60 µs) | 579 ns (567 ns–1.03 µs) | 1.45 µs (1.44 µs–1.68 µs) | 1.13 µs (1.08 µs–1.25 µs) | 2.00× |
| nested/100B (60 B) | 1.03 µs (954 ns–1.94 µs) | 720 ns (710 ns–1.21 µs) | 1.47 µs (1.43 µs–1.51 µs) | 1.15 µs (1.04 µs–3.98 µs) | 1.43× |
| array/100B (183 B) | 2.44 µs (2.42 µs–4.05 µs) | 1.54 µs (1.51 µs–1.72 µs) | 3.18 µs (3.13 µs–4.08 µs) | 3.76 µs (2.91 µs–7.95 µs) | 1.58× |
| numbers/100B (103 B) | 872 ns (859 ns–972 ns) | 936 ns (919 ns–965 ns) | 1.52 µs (1.51 µs–2.13 µs) | 1.79 µs (1.76 µs–1.82 µs) | 0.93× |
| strings/100B (88 B) | 623 ns (609 ns–840 ns) | 582 ns (577 ns–726 ns) | 1.04 µs (1.03 µs–1.08 µs) | 878 ns (855 ns–966 ns) | 1.07× |
| unicode/100B (231 B) | 3.01 µs (2.92 µs–7.56 µs) | 2.22 µs (2.20 µs–2.34 µs) | 3.72 µs (3.68 µs–3.93 µs) | 3.93 µs (3.84 µs–8.17 µs) | 1.36× |
| login/100B (88 B) | 1.05 µs (1.04 µs–1.09 µs) | 655 ns (639 ns–721 ns) | 1.35 µs (1.32 µs–1.37 µs) | 1.07 µs (1.03 µs–1.08 µs) | 1.60× |
| keyed/100B (82 B) | 1.60 µs (1.55 µs–1.73 µs) | 914 ns (901 ns–924 ns) | 2.13 µs (2.11 µs–2.15 µs) | 2.35 µs (2.31 µs–2.82 µs) | 1.75× |
| points/100B (182 B) | 2.16 µs (2.11 µs–3.05 µs) | 1.76 µs (1.73 µs–1.79 µs) | 3.45 µs (3.42 µs–3.55 µs) | 3.80 µs (3.70 µs–5.66 µs) | 1.23× |
| users/100B (284 B) | 6.07 µs (6.01 µs–16.20 µs) | 2.43 µs (2.38 µs–6.73 µs) | 3.89 µs (3.84 µs–9.19 µs) | 6.98 µs (6.81 µs–7.71 µs) | 2.50× |
| flat/2kB (1671 B) | 21.23 µs (19.87 µs–48.02 µs) | 6.03 µs (5.63 µs–10.88 µs) | 16.52 µs (16.24 µs–30.67 µs) | 53.62 µs (42.73 µs–165.22 µs) | 3.52× |
| nested/2kB (2455 B) | 32.47 µs (32.07 µs–54.68 µs) | 20.01 µs (19.93 µs–20.26 µs) | 39.95 µs (39.65 µs–40.31 µs) | 68.14 µs (51.93 µs–244.38 µs) | 1.62× |
| array/2kB (2023 B) | 22.19 µs (21.82 µs–24.17 µs) | 13.13 µs (12.93 µs–16.32 µs) | 28.14 µs (27.38 µs–28.64 µs) | 39.68 µs (28.88 µs–143.28 µs) | 1.69× |
| numbers/2kB (2000 B) | 10.63 µs (10.52 µs–10.95 µs) | 11.01 µs (10.93 µs–11.19 µs) | 18.37 µs (18.18 µs–18.55 µs) | 23.07 µs (22.69 µs–36.84 µs) | 0.97× |
| strings/2kB (2016 B) | 6.78 µs (6.69 µs–8.92 µs) | 5.79 µs (5.68 µs–5.98 µs) | 10.95 µs (10.88 µs–11.46 µs) | 9.72 µs (9.54 µs–10.66 µs) | 1.17× |
| unicode/2kB (2407 B) | 27.16 µs (26.07 µs–27.70 µs) | 19.59 µs (19.34 µs–19.95 µs) | 33.73 µs (32.54 µs–35.62 µs) | 35.66 µs (34.40 µs–53.70 µs) | 1.39× |
| order/2kB (439 B) | 4.73 µs (4.59 µs–12.83 µs) | 2.82 µs (2.72 µs–4.34 µs) | 6.17 µs (5.89 µs–7.74 µs) | 6.50 µs (5.72 µs–15.33 µs) | 1.68× |
| keyed/2kB (1810 B) | 25.17 µs (24.54 µs–27.38 µs) | 11.17 µs (10.96 µs–11.62 µs) | 29.21 µs (28.32 µs–30.12 µs) | 44.89 µs (43.62 µs–45.49 µs) | 2.25× |
| points/2kB (3178 B) | 27.70 µs (26.43 µs–28.72 µs) | 23.07 µs (21.95 µs–23.91 µs) | 45.80 µs (43.94 µs–46.55 µs) | 55.47 µs (53.89 µs–60.48 µs) | 1.20× |
| users/2kB (2246 B) | 51.62 µs (44.38 µs–93.16 µs) | 16.25 µs (15.64 µs–21.29 µs) | 25.56 µs (24.44 µs–26.14 µs) | 54.25 µs (47.80 µs–129.07 µs) | 3.18× |
| flat/100kB (92993 B) | 2.19 ms (2.07 ms–2.77 ms) | 1.05 ms (1.03 ms–1.17 ms) | 1.74 ms (1.72 ms–1.92 ms) | 4.67 ms (3.72 ms–11.07 ms) | 2.09× |
| nested/100kB (163665 B) | 2.10 ms (2.05 ms–2.39 ms) | 1.43 ms (1.36 ms–1.53 ms) | 2.57 ms (2.55 ms–2.73 ms) | 4.23 ms (3.57 ms–8.17 ms) | 1.47× |
| array/100kB (100022 B) | 1.04 ms (1.03 ms–1.62 ms) | 610.57 µs (608.46 µs–771.76 µs) | 1.29 ms (1.28 ms–1.58 ms) | 1.61 ms (1.34 ms–4.80 ms) | 1.70× |
| numbers/100kB (100002 B) | 478.89 µs (477.05 µs–572.46 µs) | 541.26 µs (531.20 µs–657.12 µs) | 829.95 µs (829.17 µs–947.77 µs) | 1.13 ms (1.08 ms–1.37 ms) | 0.88× |
| strings/100kB (100025 B) | 271.79 µs (263.48 µs–884.37 µs) | 237.37 µs (230.66 µs–301.16 µs) | 421.13 µs (408.29 µs–446.54 µs) | 513.33 µs (428.58 µs–794.41 µs) | 1.15× |
| unicode/100kB (119304 B) | 1.22 ms (1.17 ms–2.64 ms) | 896.12 µs (883.45 µs–1.83 ms) | 1.48 ms (1.43 ms–1.97 ms) | 1.77 ms (1.74 ms–8.04 ms) | 1.36× |
| users/100kB (100221 B) | 1.91 ms (1.90 ms–3.38 ms) | 662.06 µs (650.28 µs–724.74 µs) | 1.03 ms (1.02 ms–1.18 ms) | 4.79 ms (4.65 ms–10.23 ms) | 2.88× |

### parse of a validator, node 24.23.0, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString()) + ajv` | `validator.parse(buf)` | `validate(buf) && JSON.parse(buf.toString())` | `zod.parse(JSON.parse(buf.toString()))` | ratio |
|---|--:|--:|--:|--:|--:|
| flat/100B (84 B) | 1.09 µs (1.08 µs–5.82 µs) | 576 ns (567 ns–1.25 µs) | 1.60 µs (1.59 µs–3.89 µs) | 1.24 µs (1.13 µs–5.06 µs) | 1.89× |
| nested/100B (60 B) | 995 ns (972 ns–1.09 µs) | 819 ns (810 ns–967 ns) | 1.68 µs (1.64 µs–1.72 µs) | 1.09 µs (1.06 µs–2.00 µs) | 1.21× |
| array/100B (183 B) | 2.55 µs (2.48 µs–2.73 µs) | 1.64 µs (1.62 µs–2.69 µs) | 3.58 µs (3.50 µs–3.77 µs) | 4.33 µs (3.65 µs–34.09 µs) | 1.55× |
| numbers/100B (103 B) | 843 ns (835 ns–852 ns) | 922 ns (907 ns–946 ns) | 1.63 µs (1.61 µs–1.77 µs) | 1.70 µs (1.64 µs–2.85 µs) | 0.91× |
| strings/100B (88 B) | 625 ns (622 ns–629 ns) | 581 ns (579 ns–589 ns) | 1.16 µs (1.15 µs–1.17 µs) | 857 ns (849 ns–864 ns) | 1.08× |
| unicode/100B (231 B) | 2.98 µs (2.90 µs–3.40 µs) | 2.10 µs (2.08 µs–2.15 µs) | 4.02 µs (3.99 µs–4.05 µs) | 3.73 µs (3.49 µs–12.93 µs) | 1.42× |
| login/100B (88 B) | 1.07 µs (1.06 µs–1.09 µs) | 640 ns (633 ns–647 ns) | 1.47 µs (1.46 µs–1.50 µs) | 1.09 µs (1.09 µs–1.11 µs) | 1.67× |
| keyed/100B (82 B) | 1.56 µs (1.55 µs–1.58 µs) | 968 ns (965 ns–973 ns) | 2.38 µs (2.33 µs–2.46 µs) | 2.28 µs (2.26 µs–2.46 µs) | 1.61× |
| points/100B (182 B) | 2.14 µs (2.13 µs–2.30 µs) | 2.01 µs (1.97 µs–2.74 µs) | 3.67 µs (3.63 µs–3.83 µs) | 3.90 µs (3.88 µs–6.79 µs) | 1.06× |
| users/100B (284 B) | 6.32 µs (6.30 µs–13.64 µs) | 2.45 µs (2.40 µs–2.71 µs) | 4.19 µs (4.16 µs–4.28 µs) | 9.03 µs (8.40 µs–14.98 µs) | 2.58× |
| flat/2kB (1671 B) | 21.86 µs (21.02 µs–37.34 µs) | 5.74 µs (5.58 µs–7.54 µs) | 17.20 µs (16.89 µs–18.41 µs) | 52.55 µs (44.08 µs–167.00 µs) | 3.81× |
| nested/2kB (2455 B) | 34.52 µs (33.81 µs–46.98 µs) | 19.74 µs (19.52 µs–21.16 µs) | 40.71 µs (40.46 µs–41.82 µs) | 128.68 µs (53.42 µs–244.72 µs) | 1.75× |
| array/2kB (2023 B) | 23.43 µs (23.12 µs–25.29 µs) | 12.97 µs (12.92 µs–13.04 µs) | 29.58 µs (28.52 µs–34.14 µs) | 33.99 µs (30.46 µs–133.18 µs) | 1.81× |
| numbers/2kB (2000 B) | 10.73 µs (10.65 µs–13.37 µs) | 10.97 µs (10.87 µs–14.61 µs) | 18.54 µs (18.29 µs–19.90 µs) | 23.34 µs (22.32 µs–39.21 µs) | 0.98× |
| strings/2kB (2016 B) | 6.86 µs (6.78 µs–7.01 µs) | 5.60 µs (5.54 µs–5.74 µs) | 10.98 µs (10.87 µs–11.28 µs) | 9.72 µs (9.60 µs–10.54 µs) | 1.23× |
| unicode/2kB (2407 B) | 27.10 µs (26.80 µs–51.46 µs) | 19.26 µs (19.25 µs–37.20 µs) | 33.52 µs (33.05 µs–34.66 µs) | 35.49 µs (34.99 µs–36.90 µs) | 1.41× |
| order/2kB (439 B) | 5.53 µs (4.78 µs–18.78 µs) | 2.70 µs (2.67 µs–6.29 µs) | 6.11 µs (5.95 µs–10.77 µs) | 6.08 µs (5.96 µs–14.28 µs) | 2.05× |
| keyed/2kB (1810 B) | 24.92 µs (24.70 µs–25.57 µs) | 11.24 µs (11.12 µs–11.53 µs) | 28.87 µs (28.42 µs–29.57 µs) | 44.97 µs (40.84 µs–130.43 µs) | 2.22× |
| points/2kB (3178 B) | 25.12 µs (24.95 µs–27.13 µs) | 22.18 µs (21.85 µs–22.70 µs) | 42.55 µs (42.10 µs–42.93 µs) | 69.04 µs (58.30 µs–1.05 ms) | 1.13× |
| users/2kB (2246 B) | 45.84 µs (44.39 µs–105.85 µs) | 15.52 µs (15.25 µs–19.52 µs) | 25.11 µs (24.74 µs–31.39 µs) | 52.39 µs (48.91 µs–121.40 µs) | 2.95× |
| flat/100kB (92993 B) | 2.71 ms (2.55 ms–5.18 ms) | 1.23 ms (1.21 ms–1.30 ms) | 2.07 ms (1.98 ms–2.17 ms) | 4.95 ms (4.59 ms–12.06 ms) | 2.20× |
| nested/100kB (163665 B) | 2.50 ms (2.25 ms–3.85 ms) | 1.37 ms (1.34 ms–1.50 ms) | 2.72 ms (2.69 ms–2.78 ms) | 4.04 ms (3.90 ms–13.64 ms) | 1.82× |
| array/100kB (100022 B) | 1.12 ms (1.07 ms–1.51 ms) | 607.66 µs (604.20 µs–699.60 µs) | 1.35 ms (1.32 ms–1.53 ms) | 1.58 ms (1.50 ms–4.66 ms) | 1.84× |
| numbers/100kB (100002 B) | 502.71 µs (491.31 µs–564.19 µs) | 530.23 µs (523.08 µs–534.87 µs) | 855.01 µs (845.20 µs–871.87 µs) | 1.11 ms (1.09 ms–1.14 ms) | 0.95× |
| strings/100kB (100025 B) | 320.24 µs (285.17 µs–702.38 µs) | 246.33 µs (232.39 µs–457.84 µs) | 452.00 µs (415.00 µs–756.25 µs) | 455.60 µs (427.16 µs–912.44 µs) | 1.30× |
| unicode/100kB (119304 B) | 1.43 ms (1.34 ms–2.72 ms) | 934.41 µs (898.27 µs–2.81 ms) | 1.64 ms (1.60 ms–3.52 ms) | 2.40 ms (1.84 ms–4.76 ms) | 1.53× |
| users/100kB (100221 B) | 2.12 ms (2.03 ms–4.23 ms) | 651.71 µs (637.03 µs–904.81 µs) | 1.09 ms (1.05 ms–1.17 ms) | 2.29 ms (1.97 ms–6.32 ms) | 3.25× |

### parse of a validator, node 22.23.5, 9 rounds, 64 texts in turn (4 of 100 kB), median (min–max)

| text | `JSON.parse(buf.toString()) + ajv` | `validator.parse(buf)` | `validate(buf) && JSON.parse(buf.toString())` | `zod.parse(JSON.parse(buf.toString()))` | ratio |
|---|--:|--:|--:|--:|--:|
| flat/100B (84 B) | 1.13 µs (1.11 µs–1.34 µs) | 584 ns (575 ns–954 ns) | 1.49 µs (1.44 µs–1.71 µs) | 1.19 µs (1.15 µs–1.26 µs) | 1.93× |
| nested/100B (60 B) | 1.08 µs (1.04 µs–1.16 µs) | 712 ns (705 ns–716 ns) | 1.44 µs (1.43 µs–1.48 µs) | 1.18 µs (1.13 µs–1.43 µs) | 1.52× |
| array/100B (183 B) | 2.65 µs (2.51 µs–3.60 µs) | 1.53 µs (1.50 µs–1.97 µs) | 3.27 µs (3.21 µs–3.89 µs) | 3.38 µs (3.08 µs–32.04 µs) | 1.73× |
| numbers/100B (103 B) | 1.11 µs (1.10 µs–1.61 µs) | 943 ns (925 ns–1.74 µs) | 1.75 µs (1.71 µs–2.47 µs) | 2.10 µs (2.07 µs–2.61 µs) | 1.18× |
| strings/100B (88 B) | 671 ns (661 ns–728 ns) | 583 ns (565 ns–607 ns) | 1.05 µs (1.02 µs–1.07 µs) | 930 ns (905 ns–1.03 µs) | 1.15× |
| unicode/100B (231 B) | 3.77 µs (3.65 µs–5.11 µs) | 2.01 µs (1.98 µs–2.05 µs) | 4.51 µs (4.42 µs–4.66 µs) | 4.51 µs (4.30 µs–21.53 µs) | 1.88× |
| login/100B (88 B) | 1.10 µs (1.08 µs–2.20 µs) | 661 ns (647 ns–815 ns) | 1.35 µs (1.31 µs–2.19 µs) | 1.14 µs (1.11 µs–1.40 µs) | 1.66× |
| keyed/100B (82 B) | 1.67 µs (1.65 µs–1.84 µs) | 931 ns (920 ns–957 ns) | 2.22 µs (2.20 µs–2.27 µs) | 2.44 µs (2.36 µs–2.54 µs) | 1.79× |
| points/100B (182 B) | 2.89 µs (2.77 µs–3.38 µs) | 1.75 µs (1.73 µs–2.11 µs) | 4.14 µs (4.08 µs–4.16 µs) | 4.48 µs (4.43 µs–12.54 µs) | 1.65× |
| users/100B (284 B) | 6.90 µs (6.63 µs–7.53 µs) | 2.41 µs (2.35 µs–2.45 µs) | 4.06 µs (3.98 µs–4.16 µs) | 8.93 µs (7.67 µs–21.87 µs) | 2.86× |
| flat/2kB (1671 B) | 18.92 µs (18.50 µs–21.77 µs) | 5.94 µs (5.77 µs–9.79 µs) | 17.52 µs (17.01 µs–34.09 µs) | 55.25 µs (52.83 µs–58.23 µs) | 3.19× |
| nested/2kB (2455 B) | 35.50 µs (33.69 µs–90.74 µs) | 20.36 µs (19.89 µs–21.27 µs) | 41.94 µs (40.73 µs–43.27 µs) | 64.51 µs (54.24 µs–284.83 µs) | 1.74× |
| array/2kB (2023 B) | 24.66 µs (23.44 µs–68.08 µs) | 13.41 µs (13.19 µs–19.94 µs) | 29.60 µs (29.26 µs–39.67 µs) | 37.04 µs (30.74 µs–257.52 µs) | 1.84× |
| numbers/2kB (2000 B) | 15.62 µs (15.34 µs–16.64 µs) | 11.24 µs (11.05 µs–11.70 µs) | 23.10 µs (22.66 µs–24.80 µs) | 29.54 µs (28.23 µs–53.14 µs) | 1.39× |
| strings/2kB (2016 B) | 7.57 µs (7.23 µs–8.49 µs) | 5.90 µs (5.70 µs–7.03 µs) | 11.80 µs (11.43 µs–12.71 µs) | 10.63 µs (10.23 µs–12.65 µs) | 1.28× |
| unicode/2kB (2407 B) | 35.99 µs (35.65 µs–81.92 µs) | 19.92 µs (19.62 µs–20.68 µs) | 42.73 µs (42.34 µs–45.67 µs) | 42.75 µs (41.93 µs–166.14 µs) | 1.81× |
| order/2kB (439 B) | 4.83 µs (4.79 µs–10.20 µs) | 2.70 µs (2.67 µs–2.78 µs) | 6.22 µs (6.11 µs–6.58 µs) | 6.41 µs (6.01 µs–28.30 µs) | 1.79× |
| keyed/2kB (1810 B) | 26.89 µs (26.41 µs–31.07 µs) | 10.83 µs (10.68 µs–11.48 µs) | 29.91 µs (29.62 µs–30.56 µs) | 45.34 µs (44.09 µs–60.21 µs) | 2.48× |
| points/2kB (3178 B) | 38.16 µs (37.71 µs–39.64 µs) | 21.98 µs (21.74 µs–22.35 µs) | 55.97 µs (55.09 µs–58.28 µs) | 66.95 µs (66.44 µs–74.54 µs) | 1.74× |
| users/2kB (2246 B) | 43.64 µs (42.40 µs–46.90 µs) | 15.73 µs (15.55 µs–16.03 µs) | 25.31 µs (25.04 µs–25.84 µs) | 88.78 µs (78.12 µs–219.24 µs) | 2.77× |
| flat/100kB (92993 B) | 2.26 ms (2.22 ms–2.48 ms) | 1.19 ms (1.18 ms–1.39 ms) | 2.00 ms (1.85 ms–2.57 ms) | 4.25 ms (4.01 ms–4.86 ms) | 1.90× |
| nested/100kB (163665 B) | 2.28 ms (2.25 ms–2.94 ms) | 1.39 ms (1.37 ms–1.52 ms) | 2.73 ms (2.71 ms–2.87 ms) | 3.78 ms (3.48 ms–6.09 ms) | 1.64× |
| array/100kB (100022 B) | 1.10 ms (1.08 ms–1.42 ms) | 630.29 µs (625.36 µs–640.85 µs) | 1.38 ms (1.32 ms–1.43 ms) | 1.54 ms (1.50 ms–2.07 ms) | 1.75× |
| numbers/100kB (100002 B) | 695.06 µs (685.04 µs–813.30 µs) | 537.69 µs (531.82 µs–614.34 µs) | 1.03 ms (1.02 ms–1.12 ms) | 1.56 ms (1.41 ms–1.84 ms) | 1.29× |
| strings/100kB (100025 B) | 313.28 µs (279.67 µs–930.03 µs) | 246.39 µs (226.80 µs–284.03 µs) | 431.17 µs (420.54 µs–721.87 µs) | 571.79 µs (500.85 µs–853.36 µs) | 1.27× |
| unicode/100kB (119304 B) | 1.78 ms (1.77 ms–1.83 ms) | 998.07 µs (904.02 µs–1.03 ms) | 2.04 ms (2.03 ms–2.21 ms) | 2.17 ms (2.12 ms–3.06 ms) | 1.78× |
| users/100kB (100221 B) | 1.85 ms (1.82 ms–2.12 ms) | 664.14 µs (652.79 µs–716.01 µs) | 1.05 ms (1.04 ms–1.13 ms) | 2.11 ms (1.97 ms–2.27 ms) | 2.79× |

### parse, bun 1.4.5, 9 rounds, one text, median (min–max)

| text | `JSON.parse(buf.toString())` | `json.parse(buf)` | `JSON.parse(string)` | `json.parse(string)` | ratio |
|---|--:|--:|--:|--:|--:|
| flat/100B (84 B) | 340 ns (329 ns–392 ns) | 377 ns (365 ns–436 ns) | 227 ns (212 ns–281 ns) | 221 ns (216 ns–235 ns) | 0.90× |
| nested/100B (60 B) | 332 ns (325 ns–392 ns) | 342 ns (337 ns–350 ns) | 220 ns (215 ns–238 ns) | 222 ns (220 ns–225 ns) | 0.97× |
| array/100B (183 B) | 686 ns (672 ns–701 ns) | 702 ns (683 ns–711 ns) | 573 ns (561 ns–686 ns) | 577 ns (556 ns–796 ns) | 0.98× |
| numbers/100B (103 B) | 602 ns (595 ns–625 ns) | 630 ns (620 ns–796 ns) | 481 ns (476 ns–485 ns) | 483 ns (474 ns–499 ns) | 0.96× |
| strings/100B (88 B) | 299 ns (294 ns–306 ns) | 319 ns (316 ns–323 ns) | 186 ns (184 ns–206 ns) | 188 ns (183 ns–210 ns) | 0.94× |
| unicode/100B (231 B) | 1.17 µs (1.14 µs–1.18 µs) | 1.20 µs (1.19 µs–1.22 µs) | 603 ns (596 ns–612 ns) | 606 ns (600 ns–679 ns) | 0.97× |
| flat/2kB (1671 B) | 3.95 µs (3.92 µs–4.32 µs) | 4.00 µs (3.95 µs–4.22 µs) | 3.52 µs (3.50 µs–3.57 µs) | 3.50 µs (3.48 µs–3.99 µs) | 0.99× |
| nested/2kB (2455 B) | 6.85 µs (6.76 µs–7.45 µs) | 6.99 µs (6.84 µs–7.41 µs) | 6.13 µs (6.05 µs–6.25 µs) | 6.15 µs (6.03 µs–6.25 µs) | 0.98× |
| array/2kB (2023 B) | 6.05 µs (6.02 µs–7.08 µs) | 6.09 µs (6.03 µs–6.30 µs) | 5.42 µs (5.37 µs–5.69 µs) | 5.41 µs (5.33 µs–5.47 µs) | 0.99× |
| numbers/2kB (2000 B) | 7.76 µs (7.66 µs–7.80 µs) | 7.77 µs (7.74 µs–8.01 µs) | 7.19 µs (7.11 µs–7.26 µs) | 7.24 µs (7.12 µs–8.16 µs) | 1.00× |
| strings/2kB (2016 B) | 4.55 µs (4.51 µs–4.80 µs) | 4.63 µs (4.53 µs–4.76 µs) | 3.80 µs (3.71 µs–4.26 µs) | 3.74 µs (3.70 µs–3.82 µs) | 0.98× |
| unicode/2kB (2407 B) | 9.09 µs (8.94 µs–9.19 µs) | 9.36 µs (9.18 µs–10.25 µs) | 5.82 µs (5.71 µs–6.72 µs) | 5.78 µs (5.72 µs–5.98 µs) | 0.97× |

### parse of a validator, bun 1.4.5, 9 rounds, one text, median (min–max)

| text | `JSON.parse(buf.toString()) + ajv` | `validator.parse(buf)` | `validate(buf) && JSON.parse(buf.toString())` | `zod.parse(JSON.parse(buf.toString()))` | ratio |
|---|--:|--:|--:|--:|--:|
| flat/100B (84 B) | 787 ns (423 ns–1.21 µs) | 860 ns (686 ns–2.08 µs) | 1.40 µs (1.00 µs–3.02 µs) | 2.48 µs (823 ns–2.85 µs) | 0.92× |
| nested/100B (60 B) | 584 ns (547 ns–2.70 µs) | 1.84 µs (854 ns–3.95 µs) | 2.57 µs (1.23 µs–2.74 µs) | 2.49 µs (1.01 µs–3.43 µs) | 0.32× |
| array/100B (183 B) | 2.32 µs (1.59 µs–2.58 µs) | 4.51 µs (4.34 µs–7.51 µs) | 3.36 µs (3.08 µs–3.65 µs) | 10.82 µs (3.27 µs–17.38 µs) | 0.51× |
| numbers/100B (103 B) | 629 ns (600 ns–2.08 µs) | 934 ns (923 ns–1.17 µs) | 1.54 µs (1.52 µs–2.07 µs) | 1.20 µs (1.10 µs–3.15 µs) | 0.67× |
| strings/100B (88 B) | 363 ns (336 ns–676 ns) | 497 ns (464 ns–1.07 µs) | 782 ns (757 ns–1.51 µs) | 593 ns (575 ns–1.24 µs) | 0.73× |
| unicode/100B (231 B) | 1.59 µs (1.55 µs–1.65 µs) | 2.52 µs (2.40 µs–5.07 µs) | 3.76 µs (3.56 µs–3.83 µs) | 3.99 µs (3.42 µs–7.65 µs) | 0.63× |
| users/100B (284 B) | 5.48 µs (3.69 µs–8.60 µs) | 5.91 µs (5.22 µs–10.82 µs) | 6.22 µs (5.89 µs–7.04 µs) | 5.70 µs (4.44 µs–10.44 µs) | 0.93× |
| flat/2kB (1671 B) | 8.98 µs (8.74 µs–30.20 µs) | 11.31 µs (10.69 µs–35.13 µs) | 16.53 µs (15.59 µs–31.65 µs) | 60.18 µs (23.84 µs–101.13 µs) | 0.79× |
| nested/2kB (2455 B) | 16.99 µs (12.10 µs–33.61 µs) | 35.58 µs (31.66 µs–71.35 µs) | 39.81 µs (38.98 µs–81.33 µs) | 119.67 µs (70.70 µs–205.17 µs) | 0.48× |
| array/2kB (2023 B) | 10.83 µs (9.06 µs–47.64 µs) | 21.44 µs (19.16 µs–39.60 µs) | 27.34 µs (25.29 µs–57.20 µs) | 40.63 µs (35.89 µs–77.62 µs) | 0.51× |
| numbers/2kB (2000 B) | 8.31 µs (8.25 µs–10.93 µs) | 10.88 µs (10.74 µs–14.29 µs) | 19.29 µs (19.01 µs–24.92 µs) | 21.58 µs (20.90 µs–29.02 µs) | 0.76× |
| strings/2kB (2016 B) | 4.77 µs (4.72 µs–5.91 µs) | 5.54 µs (5.43 µs–5.93 µs) | 10.20 µs (10.06 µs–10.54 µs) | 10.42 µs (10.33 µs–10.78 µs) | 0.86× |
| unicode/2kB (2407 B) | 18.92 µs (13.87 µs–40.49 µs) | 26.71 µs (23.09 µs–53.87 µs) | 34.14 µs (32.36 µs–76.68 µs) | 56.59 µs (41.66 µs–90.09 µs) | 0.71× |
| users/2kB (2246 B) | 29.71 µs (28.59 µs–56.93 µs) | 40.43 µs (38.90 µs–43.28 µs) | 45.79 µs (44.07 µs–51.20 µs) | 32.86 µs (30.43 µs–33.48 µs) | 0.73× |

### parse of large texts, each way alone in a process: `JSON.parse(buf.toString())`, `json.parse(buf)`, ratio

| text | node 26.15.0 | node 24.23.0 | node 22.23.5 |
|---|--:|--:|--:|
| flat/1MB | 19.1 ms, 11.5 ms, 1.66× | 22.5 ms, 12.9 ms, 1.74× | 21.5 ms, 13.7 ms, 1.57× |
| flat/10MB | 242.8 ms, 237.1 ms, 1.02× | 278.8 ms, 245.9 ms, 1.13× | 278.5 ms, 278.8 ms, 1.00× |
| nested/1MB | 14.4 ms, 8.2 ms, 1.74× | 14.2 ms, 8.0 ms, 1.77× | 14.8 ms, 8.6 ms, 1.73× |
| nested/10MB | 156.2 ms, 104.8 ms, 1.49× | 130.3 ms, 79.8 ms, 1.63× | 164.9 ms, 124.6 ms, 1.32× |
| array/1MB | 8.3 ms, 4.8 ms, 1.72× | 9.5 ms, 4.8 ms, 2.00× | 9.1 ms, 4.9 ms, 1.88× |
| array/10MB | 119.2 ms, 95.4 ms, 1.25× | 101.0 ms, 72.3 ms, 1.40× | 121.0 ms, 93.6 ms, 1.29× |
| numbers/1MB | 6.1 ms, 5.0 ms, 1.24× | 7.1 ms, 6.4 ms, 1.10× | 9.2 ms, 6.4 ms, 1.43× |
| numbers/10MB | 53.3 ms, 53.6 ms, 0.99× | 54.5 ms, 55.8 ms, 0.98× | 98.9 ms, 98.8 ms, 1.00× |
| strings/1MB | 3.4 ms, 2.6 ms, 1.32× | 4.2 ms, 2.8 ms, 1.51× | 4.4 ms, 3.1 ms, 1.44× |
| strings/10MB | 53.8 ms, 58.1 ms, 0.93× | 44.6 ms, 44.6 ms, 1.00× | 73.3 ms, 71.4 ms, 1.03× |
| unicode/1MB | 9.9 ms, 7.7 ms, 1.29× | 11.1 ms, 7.8 ms, 1.44× | 16.7 ms, 8.7 ms, 1.93× |
| unicode/10MB | 152.0 ms, 140.8 ms, 1.08× | 121.2 ms, 122.1 ms, 0.99× | 212.4 ms, 149.6 ms, 1.42× |

### parse of other kinds of text: `JSON.parse(buf.toString())`, `json.parse(buf)`, ratio

Medians of 9 rounds, other values in each text. Empty objects are `[{},{},…]` of 20, quantities by id
`{"items":{"1001":1,"1004":2,…}}`, ids as keys `{"1001":{"name":"n0","qty":0},…}` of 12.

| text | bytes | node 26.15.0 | node 24.23.0 | node 22.23.5 |
|---|--:|--:|--:|--:|
| `1` | 1 | 251 ns, 123 ns, 2.05× | 211 ns, 180 ns, 1.17× | 278 ns, 178 ns, 1.56× |
| `{}` | 2 | 297 ns, 211 ns, 1.41× | 259 ns, 214 ns, 1.21× | 283 ns, 216 ns, 1.31× |
| `[]` | 2 | 293 ns, 206 ns, 1.42× | 267 ns, 216 ns, 1.24× | 304 ns, 240 ns, 1.27× |
| `null` | 4 | 241 ns, 111 ns, 2.18× | 201 ns, 119 ns, 1.69× | 228 ns, 122 ns, 1.87× |
| `"abc"` | 6 | 314 ns, 219 ns, 1.43× | 289 ns, 190 ns, 1.52× | 316 ns, 196 ns, 1.61× |
| `{"a":1}` | 7 | 433 ns, 298 ns, 1.45× | 401 ns, 292 ns, 1.38× | 446 ns, 300 ns, 1.49× |
| `[1,2,3]` | 7 | 383 ns, 341 ns, 1.12× | 364 ns, 354 ns, 1.03× | 391 ns, 352 ns, 1.11× |
| `{"id":7,"on":true}` | 18 | 553 ns, 329 ns, 1.68× | 505 ns, 323 ns, 1.57× | 533 ns, 327 ns, 1.63× |
| `["a","b"]` | 10 | 443 ns, 295 ns, 1.50× | 448 ns, 301 ns, 1.49× | 473 ns, 303 ns, 1.56× |
| cyrillic keys | 1198 | 8.55 µs, 6.10 µs, 1.40× | 8.53 µs, 6.22 µs, 1.37× | 12.85 µs, 6.03 µs, 2.13× |
| latin-1 keys | 898 | 7.43 µs, 5.97 µs, 1.24× | 8.35 µs, 6.06 µs, 1.38× | 10.18 µs, 6.01 µs, 1.70× |
| one cyrillic object | 98 | 1.10 µs, 618 ns, 1.78× | 1.07 µs, 621 ns, 1.72× | 1.44 µs, 623 ns, 2.31× |
| optional members (2^12 shapes) | 1034 | 13.64 µs, 10.13 µs, 1.35× | 13.33 µs, 9.74 µs, 1.37× | 13.86 µs, 9.93 µs, 1.40× |
| optional members (2^4 shapes) | 721 | 8.34 µs, 4.73 µs, 1.76× | 8.22 µs, 4.34 µs, 1.90× | 8.48 µs, 4.58 µs, 1.85× |
| empty objects | 61 | 1.36 µs, 1.54 µs, 0.88× | 1.37 µs, 1.46 µs, 0.94× | 1.18 µs, 1.39 µs, 0.85× |
| empty arrays | 61 | 1.26 µs, 1.06 µs, 1.19× | 1.44 µs, 1.09 µs, 1.32× | 1.32 µs, 1.17 µs, 1.13× |
| null and booleans | 214 | 769 ns, 776 ns, 0.99× | 929 ns, 815 ns, 1.14× | 885 ns, 815 ns, 1.09× |
| single strings | 211 | 2.03 µs, 1.12 µs, 1.81× | 2.30 µs, 1.08 µs, 2.12× | 2.31 µs, 1.15 µs, 2.00× |
| arrays of one number | 91 | 2.36 µs, 1.09 µs, 2.16× | 2.51 µs, 1.07 µs, 2.35× | 2.89 µs, 1.12 µs, 2.58× |
| numbers as members | 310 | 4.05 µs, 3.36 µs, 1.21× | 4.19 µs, 3.39 µs, 1.24× | 4.39 µs, 3.51 µs, 1.25× |
| quantities by id (3) | 38 | 954 ns, 1.08 µs, 0.88× | 892 ns, 1.03 µs, 0.86× | 908 ns, 1.07 µs, 0.85× |
| quantities by id (12) | 122 | 1.76 µs, 1.93 µs, 0.91× | 1.85 µs, 1.98 µs, 0.93× | 1.84 µs, 2.03 µs, 0.91× |
| quantities by id (50) | 502 | 5.62 µs, 5.81 µs, 0.97× | 5.78 µs, 6.09 µs, 0.95× | 5.91 µs, 6.17 µs, 0.96× |
| quantities by name (12) | 170 | 1.52 µs, 1.08 µs, 1.41× | 1.55 µs, 1.07 µs, 1.45× | 1.57 µs, 1.11 µs, 1.41× |
| records by id | 886 | 10.69 µs, 9.26 µs, 1.15× | 10.70 µs, 9.51 µs, 1.13× | 11.60 µs, 9.40 µs, 1.23× |
| rows of strings | 485 | 3.70 µs, 2.28 µs, 1.62× | 4.19 µs, 2.38 µs, 1.76× | 4.11 µs, 2.30 µs, 1.79× |
| rows of mixed | 287 | 2.81 µs, 2.45 µs, 1.15× | 3.17 µs, 2.66 µs, 1.19× | 2.98 µs, 2.55 µs, 1.17× |
| one path of objects | 31 | 1.08 µs, 775 ns, 1.40× | 1.08 µs, 787 ns, 1.37× | 1.21 µs, 810 ns, 1.50× |
| big integers | 401 | 4.07 µs, 2.78 µs, 1.46× | 3.68 µs, 2.76 µs, 1.33× | 4.22 µs, 2.94 µs, 1.44× |
| text with escapes | 362 | 1.29 µs, 765 ns, 1.69× | 1.14 µs, 763 ns, 1.50× | 1.24 µs, 760 ns, 1.63× |
| long text with few escapes | 3618 | 4.89 µs, 2.41 µs, 2.02× | 4.68 µs, 2.45 µs, 1.91× | 4.90 µs, 2.46 µs, 1.99× |
| long base64 | 12026 | 9.34 µs, 3.45 µs, 2.70× | 9.02 µs, 3.39 µs, 2.66× | 9.12 µs, 3.44 µs, 2.65× |
| French text | 388 | 1.27 µs, 893 ns, 1.42× | 1.27 µs, 880 ns, 1.44× | 2.11 µs, 889 ns, 2.37× |
| Russian text | 523 | 2.07 µs, 1.47 µs, 1.41× | 1.61 µs, 1.46 µs, 1.11× | 4.45 µs, 1.47 µs, 3.03× |
| one emoji in records | 711 | 6.24 µs, 4.22 µs, 1.48× | 6.46 µs, 4.18 µs, 1.54× | 6.89 µs, 4.24 µs, 1.62× |
| flags | 263 | 1.52 µs, 866 ns, 1.75× | 1.55 µs, 901 ns, 1.72× | 1.60 µs, 893 ns, 1.80× |
| wide object (200) | 2691 | 42.82 µs, 27.58 µs, 1.55× | 46.32 µs, 28.51 µs, 1.63× | 44.36 µs, 29.08 µs, 1.53× |
| wide object (100) | 1291 | 7.59 µs, 4.75 µs, 1.60× | 8.09 µs, 4.70 µs, 1.72× | 7.88 µs, 4.81 µs, 1.64× |
| dates | 681 | 3.36 µs, 2.56 µs, 1.31× | 3.46 µs, 2.47 µs, 1.40× | 3.47 µs, 2.55 µs, 1.36× |
| long keys | 697 | 2.06 µs, 1.88 µs, 1.09× | 2.40 µs, 1.64 µs, 1.46× | 2.68 µs, 1.79 µs, 1.50× |
| empty strings | 91 | 939 ns, 830 ns, 1.13× | 1.02 µs, 789 ns, 1.29× | 1.04 µs, 779 ns, 1.34× |
| ids as keys | 353 | 5.53 µs, 5.77 µs, 0.96× | 6.38 µs, 6.79 µs, 0.94× | 5.95 µs, 6.27 µs, 0.95× |
| indented | 177 | 1.48 µs, 878 ns, 1.69× | 1.48 µs, 823 ns, 1.79× | 1.57 µs, 835 ns, 1.88× |

### read: every member of the value once, node 26.15.0, 9 rounds, median (min–max)

| text | `values of JSON.parse` | `values of json.parse` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 19 ns (16 ns–123 ns) | 39 ns (16 ns–69 ns) | 0.49× |
| nested/100B (60 B) | 26 ns (25 ns–31 ns) | 26 ns (25 ns–27 ns) | 1.00× |
| array/100B (183 B) | 39 ns (39 ns–41 ns) | 40 ns (40 ns–42 ns) | 0.97× |
| numbers/100B (103 B) | 56 ns (56 ns–56 ns) | 56 ns (55 ns–56 ns) | 1.00× |
| strings/100B (88 B) | 19 ns (19 ns–19 ns) | 19 ns (19 ns–19 ns) | 1.00× |
| unicode/100B (231 B) | 39 ns (39 ns–39 ns) | 39 ns (38 ns–39 ns) | 1.00× |
| flat/2kB (1671 B) | 209 ns (208 ns–209 ns) | 210 ns (208 ns–213 ns) | 1.00× |
| nested/2kB (2455 B) | 358 ns (354 ns–361 ns) | 359 ns (357 ns–400 ns) | 1.00× |
| array/2kB (2023 B) | 249 ns (248 ns–251 ns) | 246 ns (243 ns–247 ns) | 1.01× |
| numbers/2kB (2000 B) | 690 ns (685 ns–705 ns) | 693 ns (687 ns–697 ns) | 1.00× |
| strings/2kB (2016 B) | 155 ns (155 ns–159 ns) | 142 ns (142 ns–144 ns) | 1.09× |
| unicode/2kB (2407 B) | 270 ns (269 ns–272 ns) | 265 ns (263 ns–287 ns) | 1.02× |
| flat/100kB (92993 B) | 255.50 µs (249.19 µs–260.38 µs) | 256.95 µs (251.85 µs–266.37 µs) | 0.99× |
| nested/100kB (163665 B) | 1.31 ms (1.12 ms–1.33 ms) | 1.29 ms (1.12 ms–2.22 ms) | 1.02× |
| array/100kB (100022 B) | 19.46 µs (18.47 µs–22.44 µs) | 12.58 µs (12.51 µs–13.22 µs) | 1.55× |
| numbers/100kB (100002 B) | 89.50 µs (88.96 µs–158.31 µs) | 91.21 µs (88.76 µs–108.56 µs) | 0.98× |
| strings/100kB (100025 B) | 8.59 µs (8.53 µs–8.69 µs) | 8.71 µs (8.52 µs–8.77 µs) | 0.99× |
| unicode/100kB (119304 B) | 14.94 µs (14.55 µs–15.38 µs) | 15.66 µs (15.15 µs–16.08 µs) | 0.95× |

### read: every member of the value once, node 24.23.0, 9 rounds, median (min–max)

| text | `values of JSON.parse` | `values of json.parse` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 23 ns (22 ns–121 ns) | 23 ns (22 ns–72 ns) | 1.00× |
| nested/100B (60 B) | 24 ns (24 ns–25 ns) | 24 ns (24 ns–25 ns) | 1.00× |
| array/100B (183 B) | 38 ns (38 ns–42 ns) | 39 ns (39 ns–39 ns) | 0.97× |
| numbers/100B (103 B) | 56 ns (56 ns–57 ns) | 56 ns (56 ns–57 ns) | 1.00× |
| strings/100B (88 B) | 21 ns (21 ns–21 ns) | 21 ns (21 ns–21 ns) | 1.00× |
| unicode/100B (231 B) | 39 ns (39 ns–40 ns) | 39 ns (39 ns–40 ns) | 1.00× |
| flat/2kB (1671 B) | 208 ns (207 ns–208 ns) | 210 ns (209 ns–210 ns) | 0.99× |
| nested/2kB (2455 B) | 418 ns (359 ns–663 ns) | 379 ns (362 ns–2.34 µs) | 1.10× |
| array/2kB (2023 B) | 259 ns (256 ns–444 ns) | 249 ns (248 ns–335 ns) | 1.04× |
| numbers/2kB (2000 B) | 740 ns (734 ns–1.21 µs) | 735 ns (720 ns–1.14 µs) | 1.01× |
| strings/2kB (2016 B) | 175 ns (174 ns–177 ns) | 163 ns (162 ns–164 ns) | 1.07× |
| unicode/2kB (2407 B) | 289 ns (286 ns–299 ns) | 280 ns (272 ns–284 ns) | 1.03× |
| flat/100kB (92993 B) | 262.63 µs (251.90 µs–267.51 µs) | 266.53 µs (260.56 µs–269.91 µs) | 0.99× |
| nested/100kB (163665 B) | 1.34 ms (1.19 ms–2.22 ms) | 1.31 ms (1.18 ms–1.35 ms) | 1.02× |
| array/100kB (100022 B) | 13.97 µs (13.62 µs–23.42 µs) | 14.21 µs (14.00 µs–14.84 µs) | 0.98× |
| numbers/100kB (100002 B) | 89.99 µs (89.02 µs–150.64 µs) | 89.56 µs (88.64 µs–180.60 µs) | 1.00× |
| strings/100kB (100025 B) | 8.80 µs (8.55 µs–10.44 µs) | 8.64 µs (8.55 µs–8.71 µs) | 1.02× |
| unicode/100kB (119304 B) | 14.42 µs (14.36 µs–14.97 µs) | 15.74 µs (15.32 µs–16.45 µs) | 0.92× |

### read: every member of the value once, node 22.23.5, 9 rounds, median (min–max)

| text | `values of JSON.parse` | `values of json.parse` | ratio |
|---|--:|--:|--:|
| flat/100B (84 B) | 23 ns (22 ns–73 ns) | 23 ns (23 ns–91 ns) | 1.00× |
| nested/100B (60 B) | 26 ns (26 ns–26 ns) | 25 ns (25 ns–26 ns) | 1.04× |
| array/100B (183 B) | 40 ns (39 ns–40 ns) | 39 ns (39 ns–40 ns) | 1.03× |
| numbers/100B (103 B) | 55 ns (55 ns–59 ns) | 56 ns (55 ns–59 ns) | 0.98× |
| strings/100B (88 B) | 22 ns (22 ns–27 ns) | 22 ns (22 ns–23 ns) | 1.00× |
| unicode/100B (231 B) | 40 ns (39 ns–40 ns) | 39 ns (39 ns–40 ns) | 1.03× |
| flat/2kB (1671 B) | 214 ns (213 ns–216 ns) | 215 ns (214 ns–216 ns) | 1.00× |
| nested/2kB (2455 B) | 353 ns (351 ns–358 ns) | 387 ns (381 ns–488 ns) | 0.91× |
| array/2kB (2023 B) | 257 ns (254 ns–265 ns) | 251 ns (249 ns–253 ns) | 1.02× |
| numbers/2kB (2000 B) | 705 ns (701 ns–768 ns) | 704 ns (698 ns–751 ns) | 1.00× |
| strings/2kB (2016 B) | 173 ns (171 ns–174 ns) | 164 ns (164 ns–166 ns) | 1.05× |
| unicode/2kB (2407 B) | 280 ns (277 ns–283 ns) | 285 ns (278 ns–292 ns) | 0.98× |
| flat/100kB (92993 B) | 272.09 µs (261.95 µs–276.06 µs) | 273.00 µs (264.30 µs–282.00 µs) | 1.00× |
| nested/100kB (163665 B) | 1.20 ms (1.17 ms–1.23 ms) | 1.21 ms (1.19 ms–1.24 ms) | 0.99× |
| array/100kB (100022 B) | 20.67 µs (20.27 µs–24.09 µs) | 13.79 µs (13.69 µs–13.83 µs) | 1.50× |
| numbers/100kB (100002 B) | 89.98 µs (88.72 µs–160.70 µs) | 91.59 µs (88.98 µs–161.13 µs) | 0.98× |
| strings/100kB (100025 B) | 9.15 µs (9.12 µs–9.36 µs) | 9.32 µs (9.16 µs–9.35 µs) | 0.98× |
| unicode/100kB (119304 B) | 15.83 µs (15.20 µs–24.96 µs) | 16.17 µs (15.96 µs–16.25 µs) | 0.98× |

### memory of a value, node 26.15.0

| text | `JSON.parse(buf.toString())` | `json.parse(buf)` |
|---|---|---|
| flat/100B (84 B) | keeps 67 B, allocates 206 B | keeps 65 B, allocates 66 B |
| nested/100B (60 B) | keeps 104 B, allocates 217 B | keeps 104 B, allocates 104 B |
| array/100B (183 B) | keeps 364 B, allocates 601 B | keeps 368 B, allocates 368 B |
| numbers/100B (103 B) | keeps 136 B, allocates 288 B | keeps 137 B, allocates 143 B |
| strings/100B (88 B) | keeps 208 B, allocates 344 B | keeps 211 B, allocates 211 B |
| unicode/100B (231 B) | keeps 496 B, allocates 920 B | keeps 496 B, allocates 496 B |
| flat/2kB (1671 B) | keeps 841 B, allocates 2584 B | keeps 824 B, allocates 826 B |
| nested/2kB (2455 B) | keeps 3936 B, allocates 6450 B | keeps 4064 B, allocates 4065 B |
| array/2kB (2023 B) | keeps 3552 B, allocates 5637 B | keeps 3616 B, allocates 3617 B |
| numbers/2kB (2000 B) | keeps 1680 B, allocates 3718 B | keeps 1681 B, allocates 1692 B |
| strings/2kB (2016 B) | keeps 3800 B, allocates 5837 B | keeps 3800 B, allocates 3802 B |
| unicode/2kB (2407 B) | keeps 4896 B, allocates 9037 B | keeps 4752 B, allocates 4753 B |
| flat/100kB (92993 B) | keeps 196674 B, allocates 324279 B | keeps 196699 B, allocates 196775 B |
| nested/100kB (163665 B) | keeps 263126 B, allocates 426857 B | keeps 270179 B, allocates 270218 B |
| array/100kB (100022 B) | keeps 172649 B, allocates 272729 B | keeps 185139 B, allocates 185169 B |
| numbers/100kB (100002 B) | keeps 82267 B, allocates 254144 B | keeps 84115 B, allocates 249920 B |
| strings/100kB (100025 B) | keeps 182072 B, allocates 293658 B | keeps 183579 B, allocates 186770 B |
| unicode/100kB (119304 B) | keeps 239306 B, allocates 439366 B | keeps 241307 B, allocates 241342 B |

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
| flat/100B | 84 | 1.03 µs (1.01 µs–1.69 µs) | 489 ns (484 ns–788 ns) | 2.1× | 1.41 µs (1.40 µs–2.38 µs) | 1/1.4 |
| nested/100B | 60 | 976 ns (958 ns–1.20 µs) | 527 ns (524 ns–1.19 µs) | 1.9× | 1.38 µs (1.37 µs–1.48 µs) | 1/1.4 |
| array/100B | 183 | 2.29 µs (2.26 µs–3.76 µs) | 1.05 µs (1.05 µs–1.71 µs) | 2.2× | 2.92 µs (2.87 µs–2.97 µs) | 1/1.3 |
| numbers/100B | 103 | 809 ns (790 ns–816 ns) | 457 ns (453 ns–468 ns) | 1.8× | 1.39 µs (1.36 µs–1.48 µs) | 1/1.7 |
| strings/100B | 88 | 497 ns (488 ns–597 ns) | 260 ns (257 ns–263 ns) | 1.9× | 810 ns (795 ns–840 ns) | 1/1.6 |
| unicode/100B | 231 | 2.80 µs (2.78 µs–2.83 µs) | 1.19 µs (1.18 µs–1.46 µs) | 2.4× | 3.83 µs (3.77 µs–5.07 µs) | 1/1.4 |
| users/100B | 284 | 32.41 µs (10.34 µs–41.76 µs) | 1.94 µs (1.93 µs–2.09 µs) | 16.7× | 3.95 µs (3.84 µs–4.03 µs) | 8.2× |
| flat/2kB | 1671 | 19.78 µs (19.32 µs–22.96 µs) | 6.32 µs (6.29 µs–6.41 µs) | 3.1× | 16.66 µs (16.43 µs–20.66 µs) | 1.2× |
| nested/2kB | 2455 | 31.77 µs (31.41 µs–32.06 µs) | 15.16 µs (15.08 µs–17.25 µs) | 2.1× | 39.15 µs (38.80 µs–40.05 µs) | 1/1.2 |
| array/2kB | 2023 | 20.73 µs (20.32 µs–21.16 µs) | 9.81 µs (9.70 µs–9.92 µs) | 2.1× | 25.32 µs (25.12 µs–25.50 µs) | 1/1.2 |
| numbers/2kB | 2000 | 8.65 µs (8.60 µs–8.71 µs) | 6.21 µs (6.11 µs–6.24 µs) | 1.4× | 14.92 µs (14.71 µs–16.67 µs) | 1/1.7 |
| strings/2kB | 2016 | 5.12 µs (5.05 µs–5.14 µs) | 2.52 µs (2.51 µs–2.84 µs) | 2.0× | 7.70 µs (7.67 µs–8.85 µs) | 1/1.5 |
| unicode/2kB | 2407 | 26.19 µs (25.45 µs–28.42 µs) | 10.29 µs (10.20 µs–11.12 µs) | 2.5× | 29.56 µs (29.12 µs–29.63 µs) | 1/1.1 |
| users/2kB | 2246 | 40.44 µs (38.77 µs–74.23 µs) | 13.57 µs (13.52 µs–15.94 µs) | 3.0× | 23.03 µs (22.84 µs–23.29 µs) | 1.8× |
| flat/100kB | 92993 | 2.12 ms (2.02 ms–2.55 ms) | 392.88 µs (390.91 µs–397.61 µs) | 5.4× | 1.78 ms (1.72 ms–1.90 ms) | 1.2× |
| nested/100kB | 163665 | 2.33 ms (2.07 ms–5.33 ms) | 1.02 ms (1.01 ms–1.79 ms) | 2.3× | 2.63 ms (2.56 ms–3.37 ms) | 1/1.1 |
| array/100kB | 100022 | 1.20 ms (1.12 ms–2.53 ms) | 537.73 µs (494.97 µs–578.21 µs) | 2.2× | 1.42 ms (1.29 ms–1.55 ms) | 1/1.2 |
| numbers/100kB | 100002 | 508.84 µs (498.84 µs–587.34 µs) | 385.12 µs (378.18 µs–422.74 µs) | 1.3× | 885.22 µs (879.68 µs–978.83 µs) | 1/1.7 |
| strings/100kB | 100025 | 304.32 µs (299.49 µs–342.55 µs) | 175.05 µs (174.43 µs–179.42 µs) | 1.7× | 486.98 µs (481.65 µs–573.50 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.31 ms (1.25 ms–1.44 ms) | 525.23 µs (523.48 µs–636.01 µs) | 2.5× | 1.52 ms (1.45 ms–1.63 ms) | 1/1.2 |
| users/100kB | 100221 | 1.88 ms (1.84 ms–3.18 ms) | 607.87 µs (605.51 µs–1.15 ms) | 3.1× | 1.01 ms (995.26 µs–2.03 ms) | 1.9× |

The same against Zod:

| workload | bytes | zod.safeParse(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| users/100B | 284 | 7.03 µs (6.54 µs–10.44 µs) | 1.94 µs (1.93 µs–2.09 µs) | 3.6× | 3.95 µs (3.84 µs–4.03 µs) | 1.8× |
| users/2kB | 2246 | 38.86 µs (37.51 µs–95.57 µs) | 13.57 µs (13.52 µs–15.94 µs) | 2.9× | 23.03 µs (22.84 µs–23.29 µs) | 1.7× |
| users/100kB | 100221 | 1.68 ms (1.64 ms–2.99 ms) | 607.87 µs (605.51 µs–1.15 ms) | 2.8× | 1.01 ms (995.26 µs–2.03 ms) | 1.7× |

### compile, node 24.23.0, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 1.02 µs (1.00 µs–1.10 µs) | 482 ns (480 ns–804 ns) | 2.1× | 1.36 µs (1.35 µs–1.64 µs) | 1/1.3 |
| nested/100B | 60 | 928 ns (913 ns–939 ns) | 531 ns (529 ns–877 ns) | 1.7× | 1.29 µs (1.27 µs–1.40 µs) | 1/1.4 |
| array/100B | 183 | 2.33 µs (2.30 µs–2.35 µs) | 1.03 µs (1.02 µs–1.03 µs) | 2.3× | 2.95 µs (2.92 µs–3.01 µs) | 1/1.3 |
| numbers/100B | 103 | 743 ns (738 ns–780 ns) | 470 ns (468 ns–493 ns) | 1.6× | 1.27 µs (1.26 µs–1.29 µs) | 1/1.7 |
| strings/100B | 88 | 494 ns (490 ns–561 ns) | 259 ns (257 ns–303 ns) | 1.9× | 764 ns (761 ns–849 ns) | 1/1.5 |
| unicode/100B | 231 | 2.71 µs (2.67 µs–2.75 µs) | 1.09 µs (1.09 µs–1.10 µs) | 2.5× | 3.48 µs (3.42 µs–3.50 µs) | 1/1.3 |
| users/100B | 284 | 6.53 µs (6.40 µs–8.67 µs) | 1.87 µs (1.86 µs–2.55 µs) | 3.5× | 3.65 µs (3.60 µs–5.79 µs) | 1.8× |
| flat/2kB | 1671 | 20.30 µs (20.11 µs–20.90 µs) | 6.37 µs (6.31 µs–6.41 µs) | 3.2× | 16.52 µs (16.35 µs–16.90 µs) | 1.2× |
| nested/2kB | 2455 | 32.82 µs (32.64 µs–33.42 µs) | 15.16 µs (15.09 µs–15.32 µs) | 2.2× | 39.39 µs (39.10 µs–40.33 µs) | 1/1.2 |
| array/2kB | 2023 | 21.72 µs (21.42 µs–22.07 µs) | 9.52 µs (9.50 µs–9.58 µs) | 2.3× | 26.19 µs (25.90 µs–26.31 µs) | 1/1.2 |
| numbers/2kB | 2000 | 8.94 µs (8.78 µs–10.26 µs) | 6.21 µs (6.15 µs–7.17 µs) | 1.4× | 15.58 µs (15.42 µs–21.19 µs) | 1/1.7 |
| strings/2kB | 2016 | 5.32 µs (5.23 µs–7.69 µs) | 2.52 µs (2.47 µs–3.63 µs) | 2.1× | 7.96 µs (7.88 µs–12.07 µs) | 1/1.5 |
| unicode/2kB | 2407 | 24.29 µs (24.16 µs–40.37 µs) | 10.10 µs (10.04 µs–17.96 µs) | 2.4× | 29.12 µs (28.89 µs–56.39 µs) | 1/1.2 |
| users/2kB | 2246 | 43.38 µs (42.00 µs–73.62 µs) | 13.74 µs (13.58 µs–18.21 µs) | 3.2× | 23.76 µs (23.60 µs–24.22 µs) | 1.8× |
| flat/100kB | 92993 | 2.43 ms (2.33 ms–2.70 ms) | 385.06 µs (384.05 µs–388.42 µs) | 6.3× | 1.98 ms (1.90 ms–2.16 ms) | 1.2× |
| nested/100kB | 163665 | 2.81 ms (2.22 ms–7.45 ms) | 1.04 ms (1.02 ms–1.90 ms) | 2.7× | 3.24 ms (2.69 ms–6.76 ms) | 1/1.2 |
| array/100kB | 100022 | 1.24 ms (1.20 ms–3.11 ms) | 477.26 µs (476.04 µs–951.42 µs) | 2.6× | 1.29 ms (1.28 ms–2.59 ms) | 1/1.0 |
| numbers/100kB | 100002 | 530.60 µs (508.48 µs–582.50 µs) | 378.70 µs (376.37 µs–393.78 µs) | 1.4× | 886.44 µs (870.65 µs–892.57 µs) | 1/1.7 |
| strings/100kB | 100025 | 301.82 µs (298.82 µs–341.66 µs) | 175.21 µs (174.90 µs–184.92 µs) | 1.7× | 484.67 µs (482.87 µs–530.92 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.40 ms (1.39 ms–1.61 ms) | 520.49 µs (518.97 µs–521.45 µs) | 2.7× | 1.61 ms (1.60 ms–1.85 ms) | 1/1.1 |
| users/100kB | 100221 | 2.03 ms (1.97 ms–3.13 ms) | 609.40 µs (605.99 µs–1.29 ms) | 3.3× | 1.04 ms (1.03 ms–1.83 ms) | 2.0× |

The same against Zod:

| workload | bytes | zod.safeParse(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| users/100B | 284 | 7.46 µs (6.41 µs–13.80 µs) | 1.87 µs (1.86 µs–2.55 µs) | 4.0× | 3.65 µs (3.60 µs–5.79 µs) | 2.0× |
| users/2kB | 2246 | 40.12 µs (39.51 µs–81.52 µs) | 13.74 µs (13.58 µs–18.21 µs) | 2.9× | 23.76 µs (23.60 µs–24.22 µs) | 1.7× |
| users/100kB | 100221 | 1.69 ms (1.68 ms–3.55 ms) | 609.40 µs (605.99 µs–1.29 ms) | 2.8× | 1.04 ms (1.03 ms–1.83 ms) | 1.6× |

### compile, node 22.23.5, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 1.08 µs (1.07 µs–1.84 µs) | 477 ns (475 ns–517 ns) | 2.3× | 1.41 µs (1.40 µs–1.47 µs) | 1/1.3 |
| nested/100B | 60 | 1.02 µs (1.01 µs–1.78 µs) | 521 ns (519 ns–786 ns) | 2.0× | 1.41 µs (1.37 µs–1.46 µs) | 1/1.4 |
| array/100B | 183 | 2.52 µs (2.40 µs–34.19 µs) | 1.05 µs (1.03 µs–1.92 µs) | 2.4× | 3.02 µs (2.98 µs–4.08 µs) | 1/1.2 |
| numbers/100B | 103 | 1.02 µs (980 ns–1.17 µs) | 456 ns (453 ns–463 ns) | 2.2× | 1.58 µs (1.55 µs–1.61 µs) | 1/1.5 |
| strings/100B | 88 | 527 ns (524 ns–532 ns) | 261 ns (259 ns–276 ns) | 2.0× | 802 ns (794 ns–823 ns) | 1/1.5 |
| unicode/100B | 231 | 3.46 µs (3.42 µs–3.51 µs) | 1.10 µs (1.09 µs–1.21 µs) | 3.1× | 4.11 µs (3.91 µs–6.19 µs) | 1/1.2 |
| users/100B | 284 | 19.37 µs (11.04 µs–41.07 µs) | 1.87 µs (1.85 µs–1.88 µs) | 10.4× | 3.70 µs (3.65 µs–3.72 µs) | 5.2× |
| flat/2kB | 1671 | 17.60 µs (17.39 µs–78.59 µs) | 6.31 µs (6.27 µs–12.38 µs) | 2.8× | 16.13 µs (16.05 µs–33.83 µs) | 1.1× |
| nested/2kB | 2455 | 36.30 µs (32.73 µs–44.76 µs) | 15.46 µs (15.38 µs–17.93 µs) | 2.3× | 40.00 µs (39.79 µs–48.85 µs) | 1/1.1 |
| array/2kB | 2023 | 23.38 µs (23.19 µs–24.89 µs) | 9.75 µs (9.67 µs–9.87 µs) | 2.4× | 26.32 µs (25.99 µs–26.62 µs) | 1/1.1 |
| numbers/2kB | 2000 | 11.85 µs (11.71 µs–12.16 µs) | 6.24 µs (6.19 µs–6.28 µs) | 1.9× | 18.22 µs (18.13 µs–18.98 µs) | 1/1.5 |
| strings/2kB | 2016 | 5.57 µs (5.55 µs–5.64 µs) | 2.52 µs (2.51 µs–2.71 µs) | 2.2× | 8.05 µs (8.03 µs–8.14 µs) | 1/1.4 |
| unicode/2kB | 2407 | 31.54 µs (31.10 µs–32.78 µs) | 10.24 µs (10.18 µs–10.35 µs) | 3.1× | 36.75 µs (36.19 µs–36.94 µs) | 1/1.2 |
| users/2kB | 2246 | 44.63 µs (43.42 µs–98.52 µs) | 13.91 µs (13.70 µs–23.04 µs) | 3.2× | 24.11 µs (23.45 µs–24.96 µs) | 1.9× |
| flat/100kB | 92993 | 2.40 ms (2.30 ms–2.82 ms) | 385.28 µs (383.21 µs–423.21 µs) | 6.2× | 2.06 ms (1.94 ms–2.28 ms) | 1.2× |
| nested/100kB | 163665 | 2.77 ms (2.34 ms–3.07 ms) | 1.06 ms (1.04 ms–1.08 ms) | 2.6× | 2.83 ms (2.75 ms–2.87 ms) | 1/1.0 |
| array/100kB | 100022 | 1.06 ms (1.05 ms–1.14 ms) | 484.34 µs (481.28 µs–509.50 µs) | 2.2× | 1.34 ms (1.29 ms–1.50 ms) | 1/1.3 |
| numbers/100kB | 100002 | 761.93 µs (734.56 µs–768.74 µs) | 378.00 µs (376.57 µs–387.61 µs) | 2.0× | 1.11 ms (1.08 ms–1.14 ms) | 1/1.5 |
| strings/100kB | 100025 | 312.92 µs (311.49 µs–317.79 µs) | 175.76 µs (175.29 µs–176.64 µs) | 1.8× | 498.57 µs (485.70 µs–500.56 µs) | 1/1.6 |
| unicode/100kB | 119304 | 1.80 ms (1.77 ms–2.30 ms) | 528.23 µs (524.87 µs–531.86 µs) | 3.4× | 2.07 ms (2.05 ms–2.51 ms) | 1/1.1 |
| users/100kB | 100221 | 2.06 ms (2.02 ms–7.19 ms) | 612.95 µs (609.01 µs–699.19 µs) | 3.4× | 1.06 ms (1.03 ms–1.07 ms) | 1.9× |

The same against Zod:

| workload | bytes | zod.safeParse(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| users/100B | 284 | 67.53 µs (28.80 µs–170.90 µs) | 1.87 µs (1.85 µs–1.88 µs) | 36.1× | 3.70 µs (3.65 µs–3.72 µs) | 18.3× |
| users/2kB | 2246 | 76.22 µs (51.65 µs–200.14 µs) | 13.91 µs (13.70 µs–23.04 µs) | 5.5× | 24.11 µs (23.45 µs–24.96 µs) | 3.2× |
| users/100kB | 100221 | 1.91 ms (1.86 ms–3.67 ms) | 612.95 µs (609.01 µs–699.19 µs) | 3.1× | 1.06 ms (1.03 ms–1.07 ms) | 1.8× |

### compile, bun 1.4.5, 9 rounds

| workload | bytes | ajv(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| flat/100B | 84 | 541 ns (416 ns–869 ns) | 717 ns (684 ns–2.90 µs) | 1/1.3 | 1.03 µs (999 ns–2.65 µs) | 1/1.9 |
| nested/100B | 60 | 462 ns (449 ns–660 ns) | 972 ns (865 ns–2.17 µs) | 1/2.1 | 1.30 µs (1.21 µs–1.89 µs) | 1/2.8 |
| array/100B | 183 | 1.23 µs (1.08 µs–6.50 µs) | 2.83 µs (2.50 µs–11.68 µs) | 1/2.3 | 7.59 µs (4.47 µs–10.15 µs) | 1/6.2 |
| numbers/100B | 103 | 742 ns (653 ns–1.34 µs) | 908 ns (890 ns–1.82 µs) | 1/1.2 | 1.55 µs (1.48 µs–2.58 µs) | 1/2.1 |
| strings/100B | 88 | 296 ns (287 ns–313 ns) | 440 ns (426 ns–456 ns) | 1/1.5 | 722 ns (701 ns–740 ns) | 1/2.4 |
| unicode/100B | 231 | 1.60 µs (1.57 µs–1.63 µs) | 2.48 µs (2.39 µs–2.52 µs) | 1/1.6 | 3.63 µs (3.52 µs–3.86 µs) | 1/2.3 |
| users/100B | 284 | 4.53 µs (3.66 µs–9.95 µs) | 5.01 µs (4.87 µs–10.23 µs) | 1/1.1 | 6.72 µs (5.57 µs–21.05 µs) | 1/1.5 |
| flat/2kB | 1671 | 7.96 µs (7.78 µs–8.42 µs) | 10.26 µs (9.57 µs–12.17 µs) | 1/1.3 | 14.85 µs (14.14 µs–17.75 µs) | 1/1.9 |
| nested/2kB | 2455 | 16.90 µs (15.12 µs–80.70 µs) | 27.52 µs (27.33 µs–72.57 µs) | 1/1.6 | 37.98 µs (34.84 µs–64.81 µs) | 1/2.2 |
| array/2kB | 2023 | 10.29 µs (10.02 µs–10.70 µs) | 17.65 µs (17.25 µs–19.93 µs) | 1/1.7 | 23.94 µs (23.41 µs–36.29 µs) | 1/2.3 |
| numbers/2kB | 2000 | 8.24 µs (7.93 µs–8.47 µs) | 11.11 µs (10.84 µs–11.58 µs) | 1/1.3 | 19.13 µs (19.02 µs–19.57 µs) | 1/2.3 |
| strings/2kB | 2016 | 4.63 µs (4.58 µs–5.24 µs) | 5.51 µs (5.42 µs–5.75 µs) | 1/1.2 | 9.93 µs (9.83 µs–10.59 µs) | 1/2.1 |
| unicode/2kB | 2407 | 14.00 µs (13.31 µs–35.53 µs) | 23.39 µs (20.88 µs–48.20 µs) | 1/1.7 | 32.17 µs (30.21 µs–67.70 µs) | 1/2.3 |
| users/2kB | 2246 | 50.85 µs (29.89 µs–66.85 µs) | 54.05 µs (47.18 µs–59.11 µs) | 1/1.1 | 56.58 µs (44.12 µs–64.14 µs) | 1/1.1 |
| flat/100kB | 92993 | 2.75 ms (1.91 ms–3.94 ms) | 3.16 ms (2.31 ms–4.13 ms) | 1/1.1 | 4.79 ms (3.41 ms–5.05 ms) | 1/1.7 |
| nested/100kB | 163665 | 940.86 µs (816.18 µs–2.05 ms) | 1.92 ms (1.83 ms–3.89 ms) | 1/2.0 | 2.59 ms (2.37 ms–5.47 ms) | 1/2.8 |
| array/100kB | 100022 | 798.27 µs (774.32 µs–1.09 ms) | 1.18 ms (1.10 ms–1.32 ms) | 1/1.5 | 1.70 ms (1.66 ms–1.96 ms) | 1/2.1 |
| numbers/100kB | 100002 | 532.48 µs (516.78 µs–576.18 µs) | 681.11 µs (677.84 µs–708.72 µs) | 1/1.3 | 1.19 ms (1.18 ms–1.25 ms) | 1/2.2 |
| strings/100kB | 100025 | 398.50 µs (383.76 µs–411.04 µs) | 424.99 µs (401.33 µs–448.44 µs) | 1/1.1 | 821.89 µs (801.58 µs–862.16 µs) | 1/2.1 |
| unicode/100kB | 119304 | 920.20 µs (899.73 µs–1.75 ms) | 1.32 ms (1.23 ms–1.48 ms) | 1/1.4 | 1.94 ms (1.88 ms–2.06 ms) | 1/2.1 |
| users/100kB | 100221 | 1.64 ms (1.59 ms–3.82 ms) | 2.02 ms (1.95 ms–4.14 ms) | 1/1.2 | 2.52 ms (2.45 ms–2.70 ms) | 1/1.5 |

The same against Zod:

| workload | bytes | zod.safeParse(JSON.parse(buf.toString())) | validate(buf) | | validate(buf) && JSON.parse(buf.toString()) | |
|---|--:|--:|--:|--:|--:|--:|
| users/100B | 284 | 95.66 µs (69.80 µs–204.72 µs) | 5.01 µs (4.87 µs–10.23 µs) | 19.1× | 6.72 µs (5.57 µs–21.05 µs) | 14.2× |
| users/2kB | 2246 | 45.93 µs (38.54 µs–99.54 µs) | 54.05 µs (47.18 µs–59.11 µs) | 1/1.2 | 56.58 µs (44.12 µs–64.14 µs) | 1/1.2 |
| users/100kB | 100221 | 1.52 ms (1.45 ms–3.62 ms) | 2.02 ms (1.95 ms–4.14 ms) | 1/1.3 | 2.52 ms (2.45 ms–2.70 ms) | 1/1.7 |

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

| body | /parse | /value | /parse-ajv | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 141.8k/s (137.1k–143.0k), 6.99 µs cpu, 100% busy | 227.9k/s (224.3k–228.4k), 4.38 µs cpu, 99% busy | 123.2k/s (117.0k–125.8k), 8.04 µs cpu, 99% busy | 109.2k/s (107.3k–109.8k), 9.10 µs cpu, 100% busy | 204.1k/s (197.3k–207.9k), 4.87 µs cpu, 100% busy | 236.9k/s (236.8k–238.5k), 4.20 µs cpu, 100% busy |
| 1kB (1101 B) | 68.1k/s (66.1k–68.3k), 14.69 µs cpu, 100% busy | 112.5k/s (110.2k–115.4k), 8.80 µs cpu, 99% busy | 55.3k/s (55.0k–55.6k), 18.13 µs cpu, 100% busy | 45.3k/s (44.4k–46.1k), 21.85 µs cpu, 100% busy | 91.2k/s (86.3k–91.7k), 10.95 µs cpu, 100% busy | 111.8k/s (110.9k–113.2k), 8.90 µs cpu, 99% busy |
| 16kB (16097 B) | 7.3k/s (7.2k–7.4k), 136.46 µs cpu, 100% busy | 13.2k/s (12.8k–13.2k), 75.76 µs cpu, 100% busy | 5.6k/s (5.3k–5.6k), 179.86 µs cpu, 100% busy | 4.5k/s (4.4k–4.6k), 221.95 µs cpu, 100% busy | 9.6k/s (9.4k–9.6k), 105.21 µs cpu, 100% busy | 11.6k/s (11.5k–11.7k), 86.27 µs cpu, 100% busy |

### e2e, node 24.23.0, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 145.3k/s (140.7k–145.8k), 6.88 µs cpu, 100% busy | 212.6k/s (203.6k–215.3k), 4.67 µs cpu, 100% busy | 128.1k/s (122.1k–129.0k), 7.77 µs cpu, 99% busy | 107.7k/s (107.6k–109.9k), 9.19 µs cpu, 99% busy | 187.2k/s (181.6k–190.3k), 5.31 µs cpu, 100% busy | 212.4k/s (210.4k–220.2k), 4.66 µs cpu, 100% busy |
| 1kB (1101 B) | 63.7k/s (48.7k–65.8k), 15.61 µs cpu, 99% busy | 102.1k/s (75.6k–105.3k), 9.70 µs cpu, 99% busy | 51.4k/s (44.5k–54.1k), 19.26 µs cpu, 100% busy | 45.0k/s (40.8k–45.8k), 22.34 µs cpu, 100% busy | 87.0k/s (80.4k–88.1k), 11.46 µs cpu, 100% busy | 104.9k/s (97.8k–108.3k), 9.34 µs cpu, 98% busy |
| 16kB (16097 B) | 7.0k/s (5.7k–7.0k), 142.47 µs cpu, 100% busy | 12.4k/s (12.4k–12.7k), 80.50 µs cpu, 100% busy | 5.4k/s (5.0k–5.4k), 186.66 µs cpu, 100% busy | 4.4k/s (4.3k–4.4k), 228.10 µs cpu, 100% busy | 8.8k/s (8.2k–9.5k), 106.53 µs cpu, 100% busy | 11.7k/s (11.1k–11.8k), 85.21 µs cpu, 100% busy |

### e2e, node 22.23.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 143.6k/s (133.1k–145.2k), 6.93 µs cpu, 100% busy | 202.8k/s (190.6k–204.4k), 4.91 µs cpu, 100% busy | 117.5k/s (112.7k–121.9k), 8.43 µs cpu, 99% busy | 110.8k/s (107.3k–111.6k), 9.03 µs cpu, 100% busy | 180.9k/s (178.2k–184.8k), 5.49 µs cpu, 99% busy | 208.7k/s (175.9k–210.0k), 4.79 µs cpu, 99% busy |
| 1kB (1101 B) | 66.5k/s (64.3k–67.1k), 14.97 µs cpu, 100% busy | 107.3k/s (104.5k–108.4k), 9.32 µs cpu, 100% busy | 54.4k/s (51.7k–54.8k), 18.38 µs cpu, 100% busy | 45.5k/s (42.4k–45.9k), 21.99 µs cpu, 100% busy | 83.2k/s (80.5k–84.9k), 11.89 µs cpu, 99% busy | 103.6k/s (96.6k–106.3k), 9.56 µs cpu, 98% busy |
| 16kB (16097 B) | 7.2k/s (7.0k–7.2k), 140.21 µs cpu, 100% busy | 12.7k/s (12.6k–12.8k), 79.21 µs cpu, 100% busy | 5.4k/s (4.7k–5.5k), 183.17 µs cpu, 100% busy | 4.4k/s (4.2k–4.5k), 224.82 µs cpu, 100% busy | 9.3k/s (8.8k–9.4k), 107.67 µs cpu, 100% busy | 11.2k/s (10.1k–11.8k), 89.09 µs cpu, 100% busy |

### e2e, bun 1.4.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|
| 100B (183 B) | 33.6k/s (32.4k–35.8k), 29.58 µs cpu, 100% busy | 34.9k/s (33.8k–35.7k), 28.34 µs cpu, 100% busy | 31.2k/s (30.3k–33.1k), 31.94 µs cpu, 100% busy | 28.3k/s (27.0k–28.7k), 35.38 µs cpu, 100% busy | 29.8k/s (29.2k–30.5k), 33.52 µs cpu, 100% busy | 29.7k/s (28.5k–30.8k), 33.67 µs cpu, 100% busy |
| 1kB (1101 B) | 29.5k/s (22.8k–30.0k), 33.78 µs cpu, 100% busy | 28.8k/s (21.7k–30.1k), 34.64 µs cpu, 100% busy | 26.2k/s (25.1k–26.3k), 38.13 µs cpu, 100% busy | 19.3k/s (16.5k–20.1k), 51.70 µs cpu, 99% busy | 21.8k/s (21.0k–22.2k), 45.79 µs cpu, 100% busy | 21.8k/s (18.5k–22.5k), 45.96 µs cpu, 100% busy |
| 16kB (16097 B) | 7.6k/s (7.6k–7.7k), 129.74 µs cpu, 100% busy | 7.7k/s (7.4k–7.9k), 130.37 µs cpu, 100% busy | 6.4k/s (6.0k–6.5k), 156.84 µs cpu, 100% busy | 3.0k/s (2.9k–3.0k), 339.53 µs cpu, 100% busy | 4.1k/s (3.9k–4.1k), 247.29 µs cpu, 100% busy | 4.0k/s (3.2k–4.1k), 249.50 µs cpu, 100% busy |

### e2e with formats and patterns, node 26.15.0, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /parse-zod | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|--:|
| 100B (284 B) | 156.1k/s (151.2k–160.8k), 6.25 µs cpu, 98% busy | 233.8k/s (188.5k–236.0k), 4.25 µs cpu, 99% busy | 69.2k/s (61.3k–70.8k), 14.46 µs cpu, 99% busy | 69.5k/s (49.2k–72.0k), 14.24 µs cpu, 99% busy | 94.3k/s (66.9k–101.1k), 10.08 µs cpu, 96% busy | 157.0k/s (129.1k–159.5k), 6.26 µs cpu, 98% busy | 180.4k/s (173.2k–182.7k), 5.49 µs cpu, 99% busy |
| 1kB (1117 B) | 99.7k/s (94.1k–102.3k), 9.97 µs cpu, 99% busy | 145.3k/s (128.9k–150.6k), 6.73 µs cpu, 97% busy | 32.6k/s (31.5k–33.0k), 30.80 µs cpu, 100% busy | 33.4k/s (32.3k–33.6k), 29.93 µs cpu, 99% busy | 51.0k/s (31.0k–51.5k), 19.56 µs cpu, 100% busy | 78.3k/s (76.3k–81.3k), 12.38 µs cpu, 99% busy | 91.2k/s (89.6k–93.3k), 10.80 µs cpu, 98% busy |
| 16kB (16281 B) | 13.6k/s (13.4k–13.8k), 73.79 µs cpu, 100% busy | 21.8k/s (21.4k–21.9k), 45.74 µs cpu, 100% busy | 3.2k/s (3.2k–3.2k), 310.95 µs cpu, 100% busy | 3.5k/s (3.4k–3.5k), 287.36 µs cpu, 100% busy | 5.6k/s (5.6k–5.7k), 178.57 µs cpu, 100% busy | 8.7k/s (8.5k–8.8k), 114.26 µs cpu, 100% busy | 9.5k/s (9.0k–9.6k), 105.13 µs cpu, 100% busy |

### e2e with formats and patterns, node 24.23.0, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /parse-zod | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|--:|
| 100B (284 B) | 153.2k/s (150.3k–156.0k), 6.38 µs cpu, 99% busy | 210.8k/s (191.5k–218.1k), 4.68 µs cpu, 99% busy | 69.7k/s (69.3k–70.3k), 14.23 µs cpu, 99% busy | 72.5k/s (71.4k–73.3k), 13.72 µs cpu, 100% busy | 93.8k/s (92.0k–95.1k), 10.62 µs cpu, 99% busy | 136.1k/s (132.6k–138.9k), 7.31 µs cpu, 100% busy | 154.4k/s (145.7k–158.8k), 6.48 µs cpu, 100% busy |
| 1kB (1117 B) | 96.3k/s (95.0k–96.6k), 10.39 µs cpu, 99% busy | 142.5k/s (142.2k–145.2k), 6.93 µs cpu, 99% busy | 33.3k/s (29.3k–33.6k), 30.03 µs cpu, 99% busy | 31.6k/s (31.2k–34.2k), 31.47 µs cpu, 100% busy | 49.6k/s (46.6k–50.4k), 20.07 µs cpu, 99% busy | 76.0k/s (74.0k–76.1k), 13.14 µs cpu, 99% busy | 85.1k/s (82.6k–86.7k), 11.60 µs cpu, 100% busy |
| 16kB (16281 B) | 12.9k/s (12.4k–13.0k), 77.26 µs cpu, 100% busy | 22.6k/s (22.0k–22.8k), 44.23 µs cpu, 100% busy | 3.2k/s (3.0k–3.2k), 315.67 µs cpu, 100% busy | 3.4k/s (3.3k–3.4k), 298.33 µs cpu, 100% busy | 5.5k/s (5.4k–5.6k), 183.02 µs cpu, 100% busy | 8.9k/s (8.8k–8.9k), 112.41 µs cpu, 100% busy | 9.4k/s (9.4k–9.5k), 106.46 µs cpu, 100% busy |

### e2e with formats and patterns, node 22.23.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /parse-zod | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|--:|
| 100B (284 B) | 146.6k/s (143.4k–150.3k), 6.72 µs cpu, 99% busy | 200.7k/s (198.3k–202.8k), 4.96 µs cpu, 99% busy | 66.6k/s (64.1k–68.3k), 15.03 µs cpu, 99% busy | 59.4k/s (54.4k–63.0k), 16.91 µs cpu, 100% busy | 97.4k/s (92.9k–98.3k), 10.26 µs cpu, 99% busy | 141.6k/s (140.8k–143.6k), 7.02 µs cpu, 100% busy | 159.0k/s (157.6k–159.9k), 6.23 µs cpu, 99% busy |
| 1kB (1117 B) | 93.8k/s (90.4k–94.5k), 10.68 µs cpu, 99% busy | 132.9k/s (128.5k–134.7k), 7.49 µs cpu, 99% busy | 31.0k/s (30.6k–31.6k), 32.09 µs cpu, 100% busy | 28.8k/s (24.8k–29.4k), 34.37 µs cpu, 100% busy | 51.0k/s (49.5k–51.4k), 19.60 µs cpu, 100% busy | 76.7k/s (74.8k–77.2k), 13.04 µs cpu, 100% busy | 86.3k/s (83.9k–87.9k), 11.45 µs cpu, 100% busy |
| 16kB (16281 B) | 12.9k/s (12.8k–13.0k), 77.55 µs cpu, 100% busy | 21.1k/s (20.6k–21.3k), 47.15 µs cpu, 100% busy | 3.1k/s (3.1k–3.2k), 320.47 µs cpu, 100% busy | 3.1k/s (3.0k–3.1k), 328.00 µs cpu, 100% busy | 5.4k/s (5.3k–5.5k), 183.39 µs cpu, 100% busy | 8.6k/s (8.5k–8.7k), 116.60 µs cpu, 100% busy | 9.3k/s (9.1k–9.4k), 106.55 µs cpu, 100% busy |

### e2e with formats and patterns, bun 1.4.5, 8 connections × 16 pipelined, 5 rounds of 2 s, median (min–max)

| body | /parse | /value | /parse-ajv | /parse-zod | /json-parse | /json-value | /json |
|---|--:|--:|--:|--:|--:|--:|--:|
| 100B (284 B) | 36.4k/s (36.3k–37.2k), 27.31 µs cpu, 100% busy | 36.8k/s (36.3k–37.3k), 27.03 µs cpu, 100% busy | 25.6k/s (23.6k–25.7k), 39.11 µs cpu, 100% busy | 25.0k/s (22.5k–25.1k), 39.99 µs cpu, 100% busy | 23.4k/s (22.9k–23.6k), 42.76 µs cpu, 100% busy | 24.2k/s (23.6k–24.5k), 41.24 µs cpu, 100% busy | 24.3k/s (23.7k–24.6k), 41.15 µs cpu, 100% busy |
| 1kB (1117 B) | 31.2k/s (27.3k–32.7k), 32.10 µs cpu, 100% busy | 31.9k/s (28.8k–33.1k), 31.32 µs cpu, 99% busy | 19.2k/s (18.3k–19.5k), 51.95 µs cpu, 100% busy | 18.6k/s (18.5k–19.2k), 53.79 µs cpu, 100% busy | 16.3k/s (15.7k–16.4k), 61.18 µs cpu, 100% busy | 17.4k/s (17.1k–17.6k), 57.34 µs cpu, 100% busy | 17.3k/s (17.1k–17.6k), 57.84 µs cpu, 100% busy |
| 16kB (16281 B) | 9.0k/s (8.8k–9.1k), 110.82 µs cpu, 100% busy | 9.1k/s (8.9k–9.3k), 109.36 µs cpu, 100% busy | 3.4k/s (3.1k–3.4k), 297.69 µs cpu, 100% busy | 3.4k/s (3.4k–3.4k), 294.81 µs cpu, 100% busy | 2.2k/s (2.1k–2.3k), 449.64 µs cpu, 100% busy | 2.7k/s (2.5k–2.8k), 372.02 µs cpu, 100% busy | 2.7k/s (2.6k–2.8k), 363.67 µs cpu, 100% busy |

### express, node 24.23.0, 50 connections, 4 starts of 2 s: requests per second, median (min–max), and instructions per request

| | 183 B | instructions | 1106 B | instructions | 16065 B | instructions |
|---|--:|--:|--:|--:|--:|--:|
| no check | 20,511 (20,167–20,620) | 50,457 | 18,678 (17,593–18,704) | 79,439 | 6,361 (6,127–6,453) | 711,473 |
| no check, base | 20,207 (19,491–20,392) | 55,899 | 16,030 (15,872–16,592) | 106,909 | 3,858 (3,691–3,909) | 1,227,720 |
| `express.validate()` | 19,798 (18,760–20,253) | 55,255 | 16,756 (16,526–16,984) | 97,252 | 4,413 (4,338–4,564) | 1,103,367 |
| Ajv on `req.body` | 19,756 (14,268–20,090) | 55,829 | 17,265 (16,713–17,725) | 104,379 | 4,117 (3,973–4,173) | 1,214,084 |
| Ajv, base | 18,108 (17,952–18,397) | 61,252 | 14,886 (14,148–15,166) | 133,347 | 3,260 (3,163–3,356) | 1,574,232 |
| Zod 4 on `req.body` | 19,017 (17,789–19,510) | 59,839 | 15,888 (15,191–15,892) | 120,232 | 3,279 (3,133–3,308) | 1,528,900 |
| Zod 4, base | 17,198 (16,249–17,623) | 64,801 | 13,542 (13,210–13,866) | 148,396 | 2,665 (2,583–2,674) | 1,886,640 |

### express, node 22.23.5, 50 connections, 4 starts of 2 s: requests per second, median (min–max), and instructions per request

| | 183 B | instructions | 1106 B | instructions | 16065 B | instructions |
|---|--:|--:|--:|--:|--:|--:|
| no check | 22,353 (20,783–22,883) | 49,272 | 19,885 (19,422–20,319) | 79,518 | 7,512 (6,948–7,828) | 565,030 |
| no check, base | 20,417 (19,243–20,907) | 54,934 | 17,234 (16,184–17,589) | 107,315 | 4,957 (4,195–5,008) | 945,307 |
| `express.validate()` | 20,473 (19,218–20,687) | 54,266 | 17,275 (16,708–17,572) | 97,275 | 5,824 (5,393–5,903) | 800,747 |
| Ajv on `req.body` | 20,568 (20,251–21,178) | 54,506 | 17,284 (16,966–17,806) | 105,882 | 5,317 (5,277–5,344) | 928,100 |
| Ajv, base | 19,253 (17,796–19,353) | 60,402 | 15,495 (14,512–15,719) | 132,332 | 3,784 (3,731–3,857) | 1,320,946 |
| Zod 4 on `req.body` | 19,477 (18,563–19,752) | 57,392 | 15,233 (12,672–15,399) | 119,375 | 4,211 (3,850–4,212) | 1,248,119 |
| Zod 4, base | 17,932 (17,162–18,469) | 62,992 | 13,986 (13,126–14,340) | 147,497 | 3,135 (2,952–3,136) | 1,605,509 |
