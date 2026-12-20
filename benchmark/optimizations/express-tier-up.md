# A function V8 never got to optimize (`express-tier-up`)

Area: `src/express/lib/qs.js`, the parser behind `app.set('query parser', 'extended')` and
`express.urlencoded({ extended: true })`. With it a test that looks for such functions in the whole layer,
`tests/express/tier-up.js`, and six checks at the end of `tests/express/lib/qs.js`. Later, and further down: the same
trap in Node's own `querystring.parse()`, the default query parser (`src/express/utils.js`, `src/express/request.js`),
and what the test needed to see it.

Base: `c267d242` with the thirteen trees that wait on it, `uWebSockets` at `269eb93` with its two; for the part about
Node's parser, with the 28 trees. Engines: Node 26.15, 24.23 and 22.23. Nothing native changed.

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

The default query parser, Node's `querystring.parse()`, has the same trap for a server whose requests all bring the
same one key of two or more characters (`?name=express`), on Express as on the layer, and V8 stops reporting it after
a few thousand requests while it goes on. The layer now ends it before the first query is parsed:

| Node 26, 64 connections, `GET /?name=express`, `res.json(req.query)` | before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: |
| requests per second | 30,082 (25,670–30,904) | 34,457 (33,296–37,313) | 9,791 |
| CPU per request, µs | 33.11 (32.23–38.33) | 28.79 (26.69–30.03) | 101.92 |
| instructions per request | 31,119 (31,079–31,206) | 28,057 (27,896–28,157) | 169,579 |

A key of one character was never affected (`?q=express`: 26,953 instructions before, 27,353 now), nor a request with
two keys.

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

Only a key of up to 1,024 characters is kept (some 2 kB): a module should not hold on to a megabyte of a request body
because it was a single key. (It was 128 at first; a key of 140 characters was then put off in 99,996 of 100,000 calls,
on Node 22, 24 and 26.)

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

## The same trap in Node's own parser

`req.query` of an application that sets no `query parser` is parsed by Node's `querystring.parse()`, as in Express.
That function collects the pairs in `{ __proto__: null }` and stores each with `obj[key] = value` (`addKeyVal()` in
`lib/querystring.js`): the three conditions again, for a server whose requests all bring the same one key.
`GET /?name=express`, sent 6,000 times, changes the cache of that store 5,991 times on Node 26: 1,940 times in the
function itself, and 4,051 times in the compiled code of its caller, which it is a part of by then. It goes on for as
long as the server runs. (The test counts by place and names the busiest: 4,063 changes on Node 26, 4,741 on Node 24
and 5,632 on Node 22 in its own runs, and 4,054 for Express 5.3.0 itself on Node 26.)

Two things kept it from showing in the test as it was:

- **A key of one character does not miss.** V8 keeps one string for each character of Latin-1, so the key cut out
  of a query is the object the cache holds. The test's request with one key was `?q=express`.
- **V8 stops reporting it.** `addKeyVal()` is small. After about 2,000 calls it is compiled into its caller, and from
  then on no line `delaying optimization of addKeyVal` is printed, which is what the test counted (it noted "about
  2,000 times, then no more" and let it pass). The store misses in the compiled code as before: every pair still goes
  to the runtime.

What a parse costs, the parser alone, ns per call with `Object.keys()` of the result, one reserved core, median of 9
rounds of 200,000 calls, three processes of each kind in turn (the three medians):

| query string | Node 26, as it was | shown other keys | Node 24, as it was | shown | Node 22, as it was | shown |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `name=express` | 1,117, 1,019, 999 | 389, 386, 382 | 1,180, 929, 952 | 614, 432, 417 | 1,806, 1,138, 1,225 | 456, 457, 578 |
| `callback=cb` | 1,012, 1,010, 1,007 | 392, 393, 396 | 1,004, 1,006, 1,094 | 426, 509, 781 | 1,100, 1,107, 1,125 | 603, 562, 453 |
| `q=express` | 437, 305, 298 | 433, 290, 305 | 328, 459, 329 | 343, 378, 306 | 374, 338, 375 | 386, 339, 585 |
| `name=express&page=2` | 639, 582, 552 | 724, 579, 615 | 606, 620, 743 | 636, 614, 652 | 952, 727, 701 | 722, 676, 679 |

So a parse of one key takes about 1 µs where it should take 0.4, and the two rows that never had the trap show what
the measurement scatters by on this machine.

### The change

The key is cut and stored inside Node, so the layer cannot hand over the string V8 knows, as it does in its own
parser. It can end the state the cache is in: once the store has seen other keys, V8 no longer caches by key at that
statement, and the store it then uses looks the key up, finds it and stays that way.

```js
// src/express/utils.js
const OTHER_KEYS = ['aa=1', 'bb=1', 'cc=1', 'dd=1'];
const AS_IT_IS = { decodeURIComponent: (text) => text };
const nodeParse = querystring.parse;

function showOtherKeys() {
    for (let i = 0; i < 32; i++) for (const text of OTHER_KEYS) nodeParse(text, '&', '=', AS_IT_IS);
}

// src/express/request.js, the getter of req.query, when the parser of the application is nodeParse
if (--readsUntilShown < 0) {
    readsUntilShown = 65536;
    showOtherKeys();
}
```

- **Four keys, 32 times.** V8 starts to record at a function only after it was called a few times, so the first
  showings are not seen. Four keys shown three times are enough on Node 22, 24 and 26: the cache does not change once
  for the key of the requests in the 20,000 parses after it, and 19,991 to 19,999 times when they were shown twice or
  less. 32 times leaves room, and takes about half a millisecond when it is done first.
- **Before the first query is parsed, and again every 65,536 reads of `req.query`.** V8 drops what it recorded about
  a function that did not run for a while, with its bytecode, and a server that was idle would be back where it
  started; the next showing ends that. Spread over the reads between two showings it is under 10 ns each.
- **Node's function as it was when the layer loaded, with a decoder of its own.** A program can put functions of its
  own into `querystring.parse` and `querystring.unescape`, and they must not be called for keys that no request
  brought. With a decoder in the options the pairs take the general path of the parser, not the one for `&` and `=`
  (`parseAmpEq()`), and end in the same `addKeyVal()`, whose cache is one whoever calls it.
- **Only where it is needed.** V8 before 15.1 (see above), and not on Bun, whose engine has no such rule and whose
  `querystring` is another program. An application with a parser of its own (`app.set('query parser', fn)`), with
  `'extended'`, or with a `querystring.parse` that a program replaced before the application was made, is not
  touched: nothing is shown unless the parser of the application is Node's function.

Nothing a program can see changes: `app.get('query parser fn')` is still `querystring.parse`, and every result is
Node's.

### What was not taken

- **A parser of the layer's own in place of Node's.** The default parser of Express is Node's function itself. A
  program can ask for it, and what it does with a key given twice, with more than 1,000 pairs, with an escape that is
  not one, is Node's and changes with Node. A copy would have to follow that for the 0.6 µs that four keys shown once
  also save.
- **The string V8 knows, as in `qs.js`.** There is no place for it: the layer gives Node the query as one string.

## How such a function is found

It does not show in a test of behaviour, and in a profile it shows only as a function that is slower than it should be.
V8 says it itself:

```
node --trace-opt-verbose server.js | grep -c 'delaying optimization of parseValues, IC changed'
```

One such line per call, for as long as the server runs, is the sign; a function that settles has a few dozen, at most a
few hundred. `--trace-deopt` has the other failure of the kind, a function that is optimized and thrown back in a
loop (`[bailout (kind: …, reason: …): begin. deoptimizing … <JSFunction name`).

`tests/express/tier-up.js` does this for the layer: 42 requests when this was written, 49 now, each sent 6,000 times
to a server of its own (the request of a benchmark is the worst case, because nothing ever brings a second key), and
the lines counted by function. It fails when a function is put off for more than half of the requests or deoptimized
more than 20 times. Against the layer before this change it fails three of the 42, each with `parseValues` (5,983 to
5,987 times in 6,000 requests on Node 26; 4,843 to 5,261 on Node 22, which starts to count later). Now it passes on
Node 22, 24 and 26.

Those lines end when a small function is compiled into its caller, and its cache may go on missing: the case of
Node's parser above. V8 can also write the misses themselves:

```
node --log-ic --logfile=ic.log --no-logfile-per-isolate server.js
grep -c '^KeyedStoreIC,' ic.log
```

A line is `type,pc,time,line,column,old state,new state,map,key,…`, one for each change of an inline cache. State
`1` is one kind of object, known by its key where the key is not a constant; a cache that has settled writes nothing,
and `…,1,1,…` with the same key for every request is the trap. The function is the one whose code `pc` lies in (the
`code-creation` lines before it), which for a store that was compiled into its caller is the caller:
`KeyedStoreIC in parseAmpEq node:querystring:319:20 at 299:14 (key name)`.

The test now starts each server with these flags too, counts the lines by place, and fails a place that has more
than one for every four requests. The kind `one query key of several characters, simple parser` fails so on the
layer before the change above, on Node 22, 24 and 26, and has 39 changes at its busiest place now. Over the 49
kinds, the busiest place of a server has 43 or 44 changes in the median and 292 at most (Node 26; 283 on Node 24, 114
on Node 22).

What else it shows, and why it is left:

- `params()` and `paramsOf()` of the router (`src/express/router-path.js`), which fill `req.params`, an object without
  a prototype as Express has it, are put off about 300 times on Node 24 and 26 with a route of one parameter, and then
  no more. Their caches end with it: the store of the parameter changes 292 and 271 times on Node 26 (283 and 266 on
  Node 24), and as often in 20,000 requests as in 6,000 (303 and 282 in a run of each). Not on Node 22.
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

For the part about Node's parser:

- `tests/express/tier-up.js` with the caches counted: the 49 kinds pass on Node 22, 24 and 26. The new kind fails on
  the code before on each of them (4,063, 4,741 and 5,632 changes at one place in 6,000 requests). Against Express
  5.3.0 itself on Node 26 it fails three of the five kinds with a query: the two with brackets, in `qs` (5,995 and
  5,996 changes), and the new one (4,054).
- What a program can see: the scenario `api/query-parser-replaced` of the harness puts functions of its own into
  `querystring.unescape` and `querystring.parse`, before and after an application is made, and compares what they
  are called with on Express and on the layer: the same, over uWS, over TLS, served by node:http, without the addon
  and on Bun. A layer that shows its keys through the function in `querystring.parse`, or without a decoder of its
  own, fails it.
- Express's own suite: 1261 of 1261 on Node 26 and 22, 1251 on Bun with the 10 it had. The harness: 318 of 321
  scenarios the same and the 3 that `known.js` lists, on Node 26 and 24, before the new scenario was added.
  `tests/express/garbage.js`, `lifecycle.js`, `validate.js` and the helper modules' tests pass as before.

## Method

End to end: an application of two lines on `dist/`, before and after as two copies of it that differ in `qs.js` alone,
taking turns on the same two reserved cores, seven starts of a server each, a second of warm-up and 2.5 s measured,
32 connections of the load generator of `benchmark/express`; medians with lowest and highest. The parser alone: 100,000
calls a round (40,000 with 20 keys, 10,000 with 40, 400 with 1,000), the variants taking turns round by round in one
process, the first round dropped.

The part about Node's parser, end to end: the application of the new kind of `tests/express/tier-up.js`, before and
after as two copies of `dist/` that differ in `express/request.js` and `express/utils.js`, taking turns on two
reserved cores, five starts of a server each with 64 connections of the load generator, a second of warm-up and 2.5 s
measured; medians with lowest and highest. The one-character key and Express: two starts each, in the same session.
The parser alone: a process that calls `showOtherKeys()` first and one that does not, in turn on one reserved core,
three of each for every query string.
