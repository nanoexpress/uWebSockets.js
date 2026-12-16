# A function V8 never got to optimize (`express-tier-up`)

Area: `src/express/lib/qs.js`, the parser behind `app.set('query parser', 'extended')` and
`express.urlencoded({ extended: true })`. With it a test that looks for such functions in the whole layer,
`tests/express/tier-up.js`, and six checks at the end of `tests/express/lib/qs.js`.

Base: `c267d242` with the thirteen trees that wait on it, `uWebSockets` at `269eb93` with its two. Engines: Node
26.15, 24.23 and 22.23. Nothing native changed.

## In short

A server whose requests all bring the same one key with brackets (`?filter[id]=42`, `?ids[]=7&ids[]=8`, or that as a
form body) kept `parseValues()`, the function that splits a query string into its pairs, in V8's baseline code for
as long as it ran: 299,996 times in 300,000 calls V8 put its optimization off. The same holds for `qs` itself, which
Express uses and from which the layer's parser has this part of its design: its `parseQueryStringValues()` is put off
19,995 times in 20,000 calls.

Three lines end it. For such a server:

| Node 26, 32 connections | before | now |
| --- | ---: | ---: |
| `GET /?filter[id]=42`, extended query parser, `res.json(req.query)`: requests per second | 25,080 (23,813–26,034) | 31,770 (28,209–32,754) |
| CPU per request, µs | 39.99 (38.41–41.49) | 31.35 (30.53–35.45) |
| instructions per request | 45,985 | 38,051 |
| `POST` of `filter[id]=42` through `express.urlencoded({ extended: true })`: requests per second | 15,627 (15,393–15,982) | 18,981 (17,924–19,626) |
| CPU per request, µs | 63.83 (62.56–65.22) | 52.47 (51.15–55.56) |
| instructions per request | 81,024 | 69,926 |

A request with a second key was never affected and costs what it did: with four pairs 60,341 instructions before and
60,252 now, 35.99 µs (33.91–39.41) and 35.17 µs (31.82–36.99). Keys without brackets take another function
(`parseFlat()`) and were not affected either.

The other 41 kinds of request that `tests/express/tier-up.js` sends have no such function, on Node 22, 24 and 26.

## What happened

`parseValues()` collects the pairs in an object without a prototype, `{ __proto__: null }`, which to V8 is a hash
table. Its last statement stores a pair: `obj[key] = val`.

V8 gives that statement an inline cache. While the statement has only ever seen one key, the cache holds that key and,
for the kind of object, a handler that does the store. On the next call it compares the key it is given with the key it
holds **by identity** (`KeyedStoreIC` in `src/ic/accessor-assembler.cc`: `TaggedEqual(strong_feedback, p->name())`;
the cache of a keyed load also looks the string up in the string table, the one of a store does not). What V8 holds is
its one internal copy of the string. A key that was just cut out of a query string has the same characters and is
another object, so the comparison fails and the store goes the slow way, to the runtime.

There the cache is filled again. For a plain object the new handler is the same as the old one, V8 sees that it
is not getting anywhere and gives up on the key: the statement becomes generic, which is fast enough and stays so. For
a hash-table object that gets a **new** property the handler is made anew each time
(`StoreHandler::StoreTransition` in `src/ic/handler-configuration.cc`: `NewStoreHandler` where the map is a
dictionary map, a reference to the transition where it is not), so it never equals the old one, V8 takes it for
progress (`IC::UpdatePolymorphicIC` in `src/ic/ic.cc`) and keeps key and handler. The next call misses again.

Each such change of feedback tells the tiering manager that the function is not ready
(`IC::OnFeedbackChanged` → `TieringManager::NotifyICChanged`), and it gives the function a fresh budget of calls before it
looks again. With one change per call that budget is never used up. The function runs as baseline code, and every call
pays the trip to the runtime on top.

Three conditions, then: an object that is a hash table, a property it does not have yet, and one key only at that
statement for the life of the process. A second key ends it for good, which is why a request with two parameters, or a
server with two kinds of request, never saw it. (Source: V8 14.6 as in Node 26.15. Node 22 and 24 do the same: 198,859 and
199,996 of 200,000 calls put off.)

V8 has closed the gap since: from 15.1 on the cache of a keyed store looks the key up in the string table as that of
a load does (`TryToName` and `TryInternalizeString` behind the comparison by identity in `KeyedStoreIC`; in the
branches 15.1 and 16.1, not in 14.6 and 15.0). That is read, not run: no Node has such a V8 yet. What follows is for
Node 22, 24 and 26, and can go when the oldest Node the package runs on has V8 15.1.

## The change

```js
let lastKey = '';
…
// parseValues(), before the store
if (key === lastKey) key = lastKey;
…
// parseString(), which has the keys of what parseValues() returned
if (keys.length === 1 && keys[0].length <= 128) lastKey = keys[0];
```

`Object.keys()` gives the strings V8 holds for the properties: its own copies. When a string had one key, that copy
is kept, and the next key with the same characters is replaced by it. The cache then sees the object it knows, the store
is done by the handler, nothing changes, and the function is optimized like any other. The comparison costs one string
compare per pair. If a later V8 compares in another way, the line does nothing and nothing breaks.

Only a key of up to 128 characters is kept: a module should not hold on to a megabyte of a request body because it was
a single key.

### What was not taken: an object with a prototype that has none

`function Values() {}; Values.prototype = Object.create(null);` and `new Values()` in place of the literal gives an
object that behaves the same to the parser and is no hash table. The trap is gone with it as well, and it is the
faster of the two where keys repeat, but each key V8 has not seen on such an object costs a new hidden class. The parser
alone, with the options of the query parser, ns per call, Node 26, one reserved core, medians of 11 rounds (lowest–highest),
and beside each the median of a second run in the opposite order:

| query string | before | now | with `new Values()` |
| --- | ---: | ---: | ---: |
| `filter[id]=42` | 3,355 (3,261–3,630), 3,505 | 1,834 (1,787–2,449), 1,893 | 1,577 (1,564–2,001), 1,571 |
| `ids[]=7` | 3,608 (3,447–4,120), 3,434 | 2,225 (2,122–2,533), 2,023 | 1,948 (1,884–2,097), 1,926 |
| `filter[id]=42` and `page[number]=3` in turn | 1,864 (1,807–2,589), 1,728 | 1,786 (1,753–2,047), 1,772 | 1,595 (1,553–2,259), 1,607 |
| `a[b]=1&c[d]=2&e[f]=3&g[h]=4` | 5,261 (5,076–7,123), 4,633 | 4,726 (4,644–5,820), 4,642 | 4,185 (4,061–4,504), 4,173 |
| `q=express&page=2&filter[status]=open&filter[owner]=me&sort=-date` | 4,998 (4,856–5,091), 5,284 | 5,035 (4,905–6,101), 5,380 | 4,553 (4,406–6,100), 4,612 |
| `ids[]=1&ids[]=2&ids[]=3&tag[]=a&tag[]=b` | 5,916 (5,768–9,059), 5,881 | 5,929 (5,818–11,380), 5,953 | 5,623 (5,537–5,872), 5,872 |
| 20 keys with brackets | 24,133 (23,546–25,923), 24,370 | 24,319 (23,945–28,347), 24,451 | 23,446 (23,014–25,507), 23,349 |
| 3 keys no request had before | 11,601 (11,301–13,914), 12,480 | 12,745 (11,584–13,391), 11,408 | 16,014 (15,351–17,462), 14,504 |
| 40 keys no request had before | 117,885 (115,004–135,522), 117,794 | 122,583 (118,238–134,803), 117,940 | 152,823 (147,888–174,468), 154,311 |
| 1,000 keys no request had before (one run, 7 rounds) | 2,793,090 (2,576,963–2,975,539) | 2,613,420 (2,575,378–3,061,638) | 2,830,102 (2,600,178–3,083,121) |

So the constructor gains about a tenth where the same keys come again, and loses 16 to 38 % for three keys nobody sent
before and 30 % for forty: names a client chooses, at no cost to it, and each of them leaves a hidden class behind for
the garbage collector. What is in the tree changes nothing but the one case, in either direction.

Node 24 and 22, the parser alone, before and now: `filter[id]=42` 3,638 (3,530–4,435) and 2,061 (1,984–2,224) on Node 24,
3,581 (3,403–3,859) and 1,932 (1,883–2,358) on Node 22; four pairs 4,851 and 4,811, 4,780 and 4,770.

## How such a function is found

It does not show in a test of behaviour, and in a profile it shows only as a function that is slower than it should be.
V8 says it itself:

```
node --trace-opt-verbose server.js | grep -c 'delaying optimization of parseValues, IC changed'
```

One such line per call, for as long as the server runs, is the sign; a function that settles has a few dozen, at most a
few hundred. `--trace-deopt` has the other failure of the kind, a function that is optimized and thrown back in a
loop (`[bailout (kind: …, reason: …): begin. deoptimizing … <JSFunction name`).

`tests/express/tier-up.js` does this for the layer: 42 requests, each sent 6,000 times to a server of its own (the
request of a benchmark is the worst case, because nothing ever brings a second key), and the lines counted by function.
It fails when a function is put off for more than half of the requests or deoptimized more than 20 times. Against the
layer before this change it fails three of the 42, each with `parseValues` (5,983 to 5,987 times in 6,000 requests on
Node 26; 4,843 to 5,261 on Node 22, which starts to count later). Now it passes on Node 22, 24 and 26.

What else it shows, and why it is left:

- `params()` and `paramsOf()` of the router (`src/express/router-path.js`), which fill `req.params`, an object without
  a prototype as Express has it, are put off about 300 times on Node 24 and 26 with a route of one parameter, and then no
  more (their caller is optimized by then, and they are small enough to be compiled into it; that part is not checked).
  Not on Node 22.
- `addKeyVal` of Node's own `querystring`, behind the default query parser, about 2,000 times with one key
  (`?callback=cb`), then no more. Not the layer's.
- Every server deoptimizes `normalizeString` of `node:path` once.

busboy 1.6.0, which multer parses with, has the same store in three functions: for 5,000 forms of three text fields,
`push` is put off 15,008 times, `parseDispositionParams` 15,000 and `parseContentTypeParams` 5,003, once for every part
and every form. That is not this package's code; it is part of what a form of fields costs through multer, on any
server.

## Checked

- `tests/express/lib/qs.js`, the parser against `qs` 6.17.2: 48,230 cases without a difference on Node 26, 24 and 22
  (48,224 on Bun, where the six new checks do not run), and 174,897 with `CHECK_VOLUME=5`. The six new checks run the
  parser 20,000 times on one string in a process of its own and count what V8 puts off: on the code before, five of the
  six fail (`parseValues`, 19,995 to 20,000 times).
- `tests/express/lib/body-parser.js`: no difference. Express's own suite: 1261 of 1261 on Node 26. The harness: 302 of
  312 scenarios the same and the 10 that `known.js` lists, as before.
- `tests/express/tier-up.js`: passes on Node 22, 24 and 26.

## Method

End to end: an application of two lines on `dist/`, before and after as two copies of it that differ in `qs.js` alone,
taking turns on the same two reserved cores, seven starts of a server each, a second of warm-up and 2.5 s measured,
32 connections of the load generator of `benchmark/express`; medians with lowest and highest. The parser alone: 100,000
calls a round (40,000 with 20 keys, 10,000 with 40, 400 with 1,000), the variants taking turns round by round in one
process, the first round dropped.
