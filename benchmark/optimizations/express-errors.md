# An HTTP error collects its stack once (`express-errors`)

Area: `src/express/lib/http-errors.js`, the layer's `http-errors`: what `express.validate()`, the body parsers and the
file responses make when they refuse a request (`createError(400, …)`, `createError(413, …)`, `createError(416)`).
With it a block in `tests/express/lib/http-errors.js` that compares stacks.

Base: `c267d242` with the 26 trees that wait on it, `uWebSockets` at `269eb93` with its five. Engines: Node 26.15,
24.23 and 22.23, Bun 1.4.5. Nothing native changed.

## In short

`http-errors` collects the frames of the stack three times for one `createError(status, message)`, and that was three
fifths of what such an error cost. Under V8 the layer now collects them once, and the error is the same object: the
same frames, the same properties in the same order. Under Bun nothing changed.

One error, made sixteen calls deep, µs, median of 9 rounds (lowest–highest):

| | Node 26, before | now | Node 24, before | now | Node 22, before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `createError(400, message, props)` | 16.89 (16.61–19.43) | 6.49 (6.24–9.34) | 17.64 (17.22–19.21) | 7.49 (7.19–7.89) | 36.20 (33.69–41.58) | 12.20 (12.06–12.69) |
| `createError(413, message, props)` | 18.40 (17.72–26.97) | 6.86 (6.65–8.59) | 17.88 (17.46–18.78) | 7.03 (6.94–7.17) | 35.62 (34.28–36.71) | 12.65 (12.16–12.93) |
| `createError(404)` | 17.52 (17.39–18.61) | 6.83 (6.35–8.36) | 17.25 (16.85–18.43) | 6.54 (6.45–6.64) | 35.15 (33.93–47.38) | 12.32 (11.96–12.86) |
| `new createError.BadRequest(message)` | 11.93 (11.40–13.70) | 5.94 (5.88–9.29) | 11.58 (11.46–13.42) | 6.10 (6.04–8.67) | 22.27 (21.17–24.66) | 11.86 (11.45–12.62) |
| a plain `new Error(message)`, for comparison | 4.62 (4.58–5.34) | 4.61 (4.56–4.75) | 4.67 (4.54–5.69) | 4.65 (4.59–5.10) | 10.16 (9.41–11.27) | 10.25 (9.67–11.31) |

A request that ends in such an error, 64 connections on one core, Node 26, with an error handler that answers
`res.status(err.status).json({ error: err.message })`:

| | requests per second, before | now | instructions per request, before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: | ---: | ---: |
| a body that `express.validate()` refuses (400) | 8,640 (8,362–8,895) | 9,781 (9,180–10,383) | 217,700–219,300 | 141,200–143,700 | 6,066 a second, 271,000 |
| a JSON body above the `limit` of `express.json()` (413) | 8,707 (8,450–9,053) | 11,237 (10,951–11,888) | 223,100–225,300 | 131,800–136,800 | 5,171 a second, 365,900 |
| a JSON body in a charset that is not taken (415) | 12,476 (11,500–13,184) | 17,654 (14,497–18,917) | 160,800–162,400 | 78,400–80,300 | 5,348 a second, 356,900 |

Requests per second are the median of four rounds (lowest–highest), instructions the lowest and highest of them; for
Express one round, and for the first row its handler makes a plain `Error` in place of the validation.

For comparison, the same route with a body that passes: 18,828 a second, 58,200 instructions.

## What happened

`http-errors` makes its errors in this order, and the layer's port did the same:

```js
function BadRequestError (message) {
  var err = new Error(msg)                        // V8 collects the frames
  Error.captureStackTrace(err, BadRequestError)   // again, without the frame of the constructor
  setPrototypeOf(err, BadRequestError.prototype)
  …
}
function createError () {
  …
  err = new HttpError(msg)
  Error.captureStackTrace(err, createError)       // and again, without the frames down to createError()
```

The second and third collection are there for the look of the stack: it should begin where the program asked for the
error, not inside the module. Each walks the stack anew, up to `Error.stackTraceLimit` frames of it (10 unless the
program says otherwise). A plain `new Error()` sixteen calls deep takes 4.6 µs on Node 26, nearly all of it the
walk (0.8 µs with `Error.stackTraceLimit = 0`), so three walks are most of the error. And `captureStackTrace()` on
an object that has a stack already leaves it a hash table to V8 (`%HasFastProperties()` says so on Node 22, 24 and
26): the slower kind of object for whatever reads its properties afterwards.

## The change

V8 has a rule for `class MyError extends Error`: the frames of the constructors should not show. When `Error` is called
with a function as `new.target`, the walk leaves out every frame down to and including that function
(`ErrorUtils::Construct` in `src/execution/messages.cc`: "When we're passed a JSFunction as new target, we can skip
frames until that specific function is seen instead of unconditionally skipping the first frame"; the same in the V8
of Node 22, 24 and 26). That is exactly what `Error.captureStackTrace(err, fn)` asks for. So the Error is made with
the function whose frames should go as its `new.target`:

```js
const make = (from, message) => {
    const msg = message != null ? message : statuses.message[code];
    return dress(Reflect.construct(Error, [typeof msg === 'string' ? undefined : msg], from), msg);
};
function CodeError(message) {
    if (isV8) return make(CodeError, message);
    …as before
}
```

`createError()` calls `make(createError, msg)` for the constructors of the module, and `new createError.NotFound()`
calls `make(CodeError, message)`: one walk either way, which stops where the three stopped. `dress()` then gives the
object its prototype, its `message` and its `name`, as before. What the object is, checked property by property
against `http-errors` 2.0.1:

- the own properties and their order (`stack`, `message`, `name`, then what `createError()` adds), their attributes,
  and the `stack` accessor;
- the frames of `stack`, and what `Error.prepareStackTrace` is given, for `Error.stackTraceLimit` as it is (10), 0,
  1, 2, 3, 50, `Infinity`, deleted and not a number, and with the functions compiled into their caller;
- a message that is not a string is still turned into one by `Error`, once, at the same point (that can call into
  the program, or throw). A string need not go through `Error` at all: `dress()` defines the property anyway, so
  `Error` is spared making one that is replaced.

The object also stays one with fast properties, on Node 22, 24 and 26, which the old sequence did not leave it.

Two more cases. A constructor that the program put into `createError[404]` itself is called as it was, and its stack
cut by `captureStackTrace()` as before. And a status below 400, which has no class, gets its plain `Error` from
`Reflect.construct(Error, …, createError)`, in one walk as well.

### Why not under Bun

JavaScriptCore has no such rule for `new.target`, and three other things differ, each found by the comparison failing:
where `stack` stands among the own properties depends on when `captureStackTrace()` runs (it adds the property anew);
the order of `message` and `stack` depends on whether `Error` was given a message; and `captureStackTrace(err, fn)`
gives an empty stack when the Error was made one call below `fn` and `fn` was called without `new`. So under Bun the
Error is made inside the constructor itself and cut twice, exactly as `http-errors` does it. There an error costs what
it did.

## What an error still costs

An error of the module is now a plain `Error` and about 2 µs: the prototype, the message and the name, each a call
into V8, and the properties `createError()` adds. Most of it is the one walk, which an `Error` cannot be made without.
A program that needs no stacks can say so: with `Error.stackTraceLimit = 0` such an error takes 2.0 µs (4.7 before), a
plain `Error` 0.8.

A request that `express.validate()` refuses still takes about 2.4 times the instructions of one that passes (141,200
to 143,700 against 58,200). By a profile of it, of the time of the JavaScript thread: 17 % making the `Error` (the
walk), 6 % giving it prototype, message and name, 13 % the error object of the validator, which the addon builds
property by property through the V8 API ([json.md](json.md); for a body that passes that call is 1.5 %), 6 %
`JSON.stringify()` of the answer. The rest is what any request with a JSON body and a JSON answer takes; the way of
the error through the router to its handler does not show (`handleError()`: 0.7 %).

Not taken: the message of `express.validate()` as a string in one piece. It is concatenated, V8 keeps such a string
as a tree of its parts, and `JSON.stringify()` of the answer has to copy it together first, which the profile shows
(its 6 % are ten times what the answer of a request that passes takes). Joined instead, the request took 132,300
instructions against 134,400, medians of five rounds whose ranges overlap (131,100–139,800 and 132,900–137,700).

## Checked

- `tests/express/lib/http-errors.js`, the module against `http-errors` 2.0.1: 22,370 cases without a difference on
  Node 26 and 24, 22,368 on Node 22, 22,360 on Bun 1.4.5. The new block makes an error in nine ways
  (`createError(404, "m")`, with properties, 500, 499, 300, `new NotFound("m")`, `new NotFound()`, a message that is an
  object, `NotFound("m")` without `new`) from two nested functions, 4,000 times each so that the code is optimized,
  and compares frames and structure under each of the nine limits; under V8 also what `Error.prepareStackTrace`
  receives, a constructor replaced by the program, and, in a process of its own, 10,000 stacks with `createError()`
  and what it calls compiled into the caller (asked of V8 with `--allow-natives-syntax`; 40,000 by hand on each of
  Node 22, 24 and 26). It passes on the code before as well, as it should. A build that names a function that is not
  on the stack fails with 65 differences, one that does not cut the stack with 67.
- Express's own suite: 1261 of 1261 on Node 26 and Node 22; on Bun the 10 failures it had. The harness: 318 of 321
  scenarios the same and the 3 that `known.js` lists, on Node 26 and 24. `tests/express/validate.js`, `tier-up.js`,
  `garbage.js`, `lifecycle.js`: pass. The helper tests in `tests/express/lib`: all pass on Node; on Bun
  `send.js` failed once in the run with everything else, and passed 12 times of 12 when run again (it has waits of
  50 ms, and the machine was at a load of 40 to 85 on 36 processors).

## Method

One error: two copies of `dist/` that differ in this file alone, 100,000 errors a round made fourteen calls below
the loop, the two taking turns round by round in one process on a reserved core, the first round dropped.

A request: `tests/express/tier-up.js` kind 46 and two more of the same shape, each on a server of its own on one
reserved core under the load generator of `benchmark/express` on the next (64 connections, one request in flight
each, 1 s of warm-up, 2 to 2.5 s measured), before and now taking turns for four rounds; instructions are those of the
server in user space. Between two sessions, on other cores and an hour apart, the same code differed by up to 5 % in
instructions and 15 % in requests per second; what is compared here is always from one session.

The profile: `--cpu-prof` at 100 µs for 5 s, the server at about 70 % of a core.
