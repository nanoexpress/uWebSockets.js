# Middleware packages on the Express layer (`express-middleware-stacks`)

Area: `src/express/http.js`: the header store, the body of a response written in parts, the listeners of a request.
Tests: `tests/express/response-random.js` (new), five kinds of request in `tests/express/tier-up.js`, which
`tests/express/garbage.js` runs too.

Packages, untouched: helmet 9.0.0, cors 2.8.6, morgan 1.12.1, pino-http 11.0.0, compression 1.8.2, cookie-parser 1.4.7,
express-session 1.19.0, cookie-session 2.1.1, express-rate-limit 8.7.6, express-slow-down 3.1.1, response-time 2.3.4,
serve-favicon 2.5.1, connect-timeout 1.9.1, hpp 0.2.3, lusca 1.7.0, passport 0.7.0, method-override 3.0.0, body-parser
2.4.0, express-validator 7.3.2, errorhandler 1.5.2. Express 5.3.0; Node 26.15, 24.23 and 22.23.

## As merged

This exploration was made on an older tree. When it was merged, the header fields of a response had become lists that
responses share ([express-behind-middleware.md](express-behind-middleware.md)), which do what its own store of them did
(no hash table after `removeHeader()`, the line of a field that has the same value each time made once): that part of it
was left out, and with it most of what helmet and the stacks gained below. What was taken:

- The parts of a body written after the handler returned go out together, with the end, at the end of the turn of the
  loop (`gatherPart()`, `sendGathered()` in `http.js`): one `send()` where there were several.
- `req.readableAborted`, which pino-http asks of every request, and a listener of `'timeout'` (connect-timeout,
  `req.setTimeout()`) no longer make a stream of the request.
- The callbacks of `res.write()` are called when `res.end()` comes before `'drain'`; they were lost.
- A falsy `ETag` that the application set (`''`, `0`) gave two `ETag` fields where Express sends its own in the place of
  it: such a response now takes the way on which `res.set()` makes the tag.

Against the tree it was merged on, Node 26, 32 connections, three rounds, base and new in turn; medians (min–max):

| Kind of request (`tests/express/tier-up.js`) | instructions per request | server CPU, µs per request | requests per second |
| --- | ---: | ---: | ---: |
| 91: helmet, cors and a rate limiter | 73,198 → 73,820 (+1 %) | 52.2 (51.1–53.1) → 51.5 (50.9–52.8) | 19,262 → 19,409 |
| 92: a body in two parts, later, as express-session writes it | 29,822 → 30,225 (+1 %) | 25.7 (23.5–26.3) → 15.8 (15.7–16.6) | 38,750 → 63,483 |
| 93: three chunks after the handler returned | 20,068 → 19,425 (−3 %) | 20.8 (20.5–21.9) → 13.7 (13.2–14.9) | 48,172 → 72,809 |
| 94: pino-http | 70,805 → 65,251 (−8 %) | 49.2 (47.0–50.0) → 44.6 (44.0–45.3) | 20,243 → 22,426 |
| 95: a listener of `'timeout'` on the request | 27,147 → 17,604 (−35 %) | 29.4 (26.7–31.4) → 19.3 (18.9–19.4) | 33,882 → 51,857 |

Where the body goes out in parts, the instructions in user space stay and the system calls go: what is gained is the
time in the kernel. The kinds of request that write no body in parts (text, JSON, five middlewares, morgan, helmet's 13
fields, three cookies, the listeners of `'finish'`, `res.end()` replaced, answers once the handler returned,
`express.validate()`, 128 kB) are within 1.4 % of the base in instructions.

Checked on the merged tree: `tests/express/response-random.js` passes on Node 26 with two seeds (4,000 responses each) and
on Node 22, where the base gives 11 differences in its first 999 (the falsy ETag); Express's suite 1,261 of 1,261 on Node
26 and 22, 1,251 on Bun as before; 321 of 324 scenarios and the 3 known on Node 26, 324 of 324 served by node:http, on Bun
203 and the 121 known; `tier-up.js` and `garbage.js` with the 96 kinds, `headers-random.js`, `conditional-random.js` and
`compression.js` on Node 26.

Found later, by `tests/express/body-after-head.js` while the next change was merged: the layer's own `req.on()` (for
`'timeout'`) was not the `on()` that the layer looks for before it reads a body without a stream, so every body was read
through one (48 of 1,000 random requests showed it). The check now looks for the layer's own `on()`; the test passes with
4,000 requests on Node 26 and 22.

The rest of this file is the exploration as it was made, with its numbers against its own base.

## In short

- Without middleware this package answers the route of the table with 3.5 times less CPU than Express. Behind helmet,
  cors, morgan, compression, `express.json()` and a rate limiter it is 1.7 times, behind a web stack with sessions 1.9
  times. What middleware adds is mostly the code of the packages, and that costs the same on both sides.
- What the layer made dear is fixed. CPU per request on Node 26, medians of 11 rounds: a returning visitor of
  express-session 153.5 → 120.8 µs, the web stack 285 → 242 µs, connect-timeout 69.3 → 57.3 µs, helmet 53.8 → 46.2 µs,
  pino-http 71.7 → 65.0 µs, gzip by compression 367 → 341 µs. The API stack did not get measurably faster (165.8 and
  164.0 µs).
- Two defects found on the way are fixed: a falsy `ETag` of the application gave two `ETag` fields, and the callbacks of
  `res.write()` were lost when `res.end()` came before `'drain'`.
- The rest can only be had with built-ins. Sketches of four of them, a rate limiter, a logger, helmet and cors, take the API
  stack from 157 to 77 µs. The rate limiter gives the most, 46 µs of it. Sessions gain most of all: 103 → 54 µs.

## What each package costs

`GET /api/users/:id`, 1.6 kB of JSON by `res.json()`, with the package in front; the POSTs send 100 bytes of JSON or a
form. 32 connections, the server busy on a core of its own, medians of 3 rounds of 2 s, the three subjects in turn.
"added" is what the line costs over the bare route (over the plain POST, `express.json()`, or the session where it needs one).

The machine was shared: times are longer than on a quiet one and vary by 5 to 10 % from line to line, so a difference
before → after below that is none. Four lines that looked slower were measured again in 15 rounds: bare 35.5 → 34.8,
cookie-parser 39.1 → 39.5, hpp 44.5 → 45.2, cookie-session 138.2 → 139.0 µs. Instructions in user space vary far less.

Node 26:

| in front of the route | req/s | CPU µs before → after | added | instructions, thousands | Express: req/s | CPU µs | added | instructions | Express / here |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| GET, nothing in front | 29,021 | 31.7 → 34.3 |  | 62.8 → 61.8 | 8,298 | 120.4 |  | 225.5 | 3.51 |
| helmet() | 22,683 | 52.9 → 43.9 | +9.6 | 109.8 → 79.3 | 6,459 | 152.5 | +32.1 | 314.3 | 3.47 |
| cors(), a CORS request | 25,299 | 40.1 → 39.5 | +5.2 | 71.9 → 70.4 | 7,354 | 135.3 | +14.9 | 248.9 | 3.42 |
| cors({ origin: [..], credentials }), a CORS request | 23,135 | 46.1 → 43.0 | +8.7 | 82.9 → 76.2 | 7,002 | 142.8 | +22.4 | 260.5 | 3.32 |
| morgan('tiny') | 17,057 | 58.2 → 58.0 | +23.8 | 109.1 → 107.0 | 6,511 | 153.6 | +33.2 | 282.5 | 2.65 |
| morgan('combined') | 15,968 | 64.3 → 62.6 | +28.3 | 123.3 → 120.3 | 6,282 | 158.4 | +38.0 | 291.1 | 2.53 |
| morgan('dev') | 16,737 | 58.1 → 59.4 | +25.2 | 110.0 → 108.9 | 6,560 | 153.2 | +32.8 | 284.3 | 2.58 |
| pino-http | 15,740 | 69.8 → 62.6 | +28.3 | 128.4 → 117.9 | 6,270 | 159.7 | +39.3 | 296.5 | 2.55 |
| compression(), gzip not accepted | 15,612 | 66.9 → 64.0 | +29.8 | 117.4 → 113.8 | 6,090 | 163.1 | +42.7 | 298.8 | 2.55 |
| compression(), gzip | 2,988 | 372.0 → 334.6 | +300.3 | 359.6 → 357.0 | 1,857 | 538.4 | +418.0 | 641.9 | 1.61 |
| cookie-parser | 23,204 | 39.4 → 42.9 | +8.6 | 74.8 → 73.8 | 7,610 | 130.7 | +10.3 | 247.5 | 3.05 |
| cookie-parser, a signed cookie | 12,116 | 79.9 → 82.5 | +48.2 | 143.7 → 143.8 | 6,129 | 162.3 | +41.9 | 315.1 | 1.97 |
| express-session, no cookie, nothing saved | 9,816 | 100.4 → 101.9 | +67.6 | 186.2 → 184.9 | 5,565 | 179.7 | +59.3 | 341.5 | 1.76 |
| express-session, a new visitor, saved | 6,053 | 159.3 → 165.2 | +130.9 | 284.2 → 285.5 | 3,944 | 253.5 | +133.1 | 448.1 | 1.53 |
| express-session, a visitor who returns | 8,490 | 152.0 → 114.8 | +80.5 | 304.5 → 284.3 | 4,223 | 233.6 | +113.2 | 451.4 | 2.03 |
| cookie-session, read | 6,586 | 141.1 → 150.3 | +116.0 | 262.6 → 264.0 | 4,212 | 237.4 | +117.0 | 416.4 | 1.58 |
| cookie-session, changed | 5,874 | 169.0 → 169.1 | +134.9 | 295.2 → 297.1 | 3,615 | 275.2 | +154.8 | 489.8 | 1.63 |
| express-rate-limit | 13,800 | 74.4 → 72.5 | +38.2 | 121.3 → 118.0 | 6,305 | 158.6 | +38.2 | 298.4 | 2.19 |
| express-slow-down | 18,514 | 55.6 → 53.9 | +19.6 | 93.6 → 92.2 | 6,848 | 144.6 | +24.2 | 273.2 | 2.68 |
| response-time | 22,040 | 41.6 → 44.5 | +10.2 | 76.5 → 75.3 | 7,284 | 137.3 | +16.9 | 243.8 | 3.08 |
| serve-favicon, another path | 28,446 | 34.3 → 35.0 | +0.7 | 64.1 → 62.9 | 8,192 | 122.1 | +1.7 | 231.0 | 3.49 |
| connect-timeout('5s') | 16,390 | 69.1 → 60.5 | +26.2 | 126.2 → 106.9 | 6,342 | 157.7 | +37.3 | 312.0 | 2.61 |
| hpp | 20,053 | 46.1 → 49.2 | +14.9 | 81.8 → 81.3 | 7,503 | 132.6 | +12.2 | 257.6 | 2.69 |
| lusca(), five headers | 28,930 | 38.2 → 34.4 | +0.1 | 71.4 → 67.6 | 8,269 | 120.7 | +0.3 | 240.8 | 3.51 |
| lusca.csrf(), with a session | 7,800 | 169.3 → 126.9 | +12.1 | 319.5 → 322.2 | 3,997 | 248.8 | +15.1 | 478.3 | 1.96 |
| passport, with a session ¹ | 7,924 | 164.0 → 125.6 | +10.8 | 327.5 → 314.6 | 4,200 | 237.8 | +4.2 | 466.4 | 1.89 |
| POST, the body not read | 28,249 | 34.4 → 35.4 |  | 69.0 → 68.0 | 8,381 | 118.7 |  | 233.1 | 3.35 |
| method-override | 25,315 | 38.4 → 39.5 | +4.1 | 76.5 → 74.7 | 7,542 | 133.2 | +14.5 | 257.1 | 3.37 |
| express.json() | 17,035 | 59.9 → 58.7 | +23.3 | 99.5 → 97.8 | 6,331 | 157.2 | +38.4 | 295.9 | 2.68 |
| body-parser, json() | 10,651 | 90.4 → 91.1 | +55.7 | 148.7 → 149.4 | 6,224 | 160.6 | +41.9 | 293.2 | 1.76 |
| body-parser, urlencoded() | 9,603 | 96.6 → 104.1 | +68.7 | 169.2 → 170.3 | 6,144 | 161.9 | +43.2 | 307.1 | 1.56 |
| express-validator, three fields | 6,732 | 152.5 → 148.5 | +89.8 | 309.7 → 303.7 | 3,622 | 276.1 | +118.9 | 521.7 | 1.86 |
| OPTIONS, a route that answers 204 | 47,592 | 20.0 → 20.9 |  | 20.9 → 20.8 | 17,082 | 58.5 |  | 97.8 | 2.80 |
| cors(), a preflight | 42,015 | 22.4 → 23.4 | +2.5 | 34.4 → 30.9 | 14,456 | 66.7 | +8.2 | 125.9 | 2.85 |
| an error, a handler of three lines | 12,279 | 80.4 → 81.4 |  | 216.9 → 214.8 | 6,005 | 166.5 |  | 353.3 | 2.04 |
| errorhandler | 10,285 | 98.5 → 96.7 | +15.3 | 244.2 → 244.0 | 6,735 | 148.5 | −18.0 | 344.3 | 1.53 |
| STACK smallest: cors, express.json() | 24,693 | 43.2 → 40.5 | +6.2 | 73.4 → 71.8 | 7,851 | 126.7 | +6.3 | 237.5 | 3.13 |
| STACK smallest, POST of JSON | 15,436 | 64.0 → 63.4 | +28.0 | 106.4 → 104.5 | 5,962 | 165.5 | +46.8 | 267.1 | 2.61 |
| STACK API, gzip not accepted | 6,085 | 164.2 → 165.1 | +130.9 | 301.2 → 305.6 | 3,607 | 277.2 | +156.8 | 513.7 | 1.68 |
| STACK API, gzip | 1,885 | 553.6 → 527.9 | +493.6 | 651.8 → 627.6 | 1,465 | 678.9 | +558.5 | 938.8 | 1.29 |
| STACK web, gzip not accepted | 4,354 | 267.3 → 229.6 | +195.4 | 515.6 → 481.8 | 2,300 | 434.8 | +314.4 | 785.0 | 1.89 |
| STACK web, gzip | 1,713 | 588.9 → 583.6 | +549.3 | 807.4 → 808.8 | 1,252 | 802.4 | +682.0 | 1145.3 | 1.37 |

¹ 9 rounds, in a run of its own, in which "added" is over the session line of the table.

Added cost above or near Express's, and why:

- **cookie-parser with a signed cookie, express-session, cookie-session**: their HMACs, hashes and random bytes, which
  cost the same anywhere.
- **body-parser by itself** (not `express.json()`): it reads the request as a stream, which this layer has to make for
  it. `express.json()` and `express.urlencoded()` of this package do not, and cost 23 µs, not 56. Not part of this work.
- **express-rate-limit**: an `async` function. Whatever comes behind it runs after uWS's handler has returned, where
  an answer costs more. Not part of this work either.
- **morgan, on-finished, on-headers**: hooks of the response; only measured here.

Stacks: "smallest" is cors and `express.json()`; "API" is helmet, cors, morgan, compression, `express.json()`,
express-rate-limit; "web" is helmet, morgan, compression, cookie-parser, express-session, `express.urlencoded()`,
`express.static()`. 5 rounds.

Node 24:

| in front of the route | req/s | CPU µs before → after | added | instructions, thousands | Express: req/s | CPU µs | added | instructions | Express / here |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| GET, nothing in front | 31,362 | 30.7 → 31.9 |  | 63.2 → 62.2 | 8,763 | 113.5 |  | 210.3 | 3.56 |
| STACK smallest: cors, express.json() | 25,588 | 38.3 → 38.5 | +6.6 | 73.7 → 72.4 | 8,518 | 116.8 | +3.3 | 224.7 | 3.03 |
| STACK smallest, POST of JSON | 17,675 | 56.8 → 56.3 |  | 94.0 → 92.8 | 5,812 | 172.0 |  | 313.1 | 3.06 |
| STACK API, gzip not accepted | 6,083 | 169.2 → 162.7 | +130.8 | 328.2 → 298.8 | 3,309 | 300.7 | +187.2 | 527.3 | 1.85 |
| STACK API, gzip | 1,810 | 585.3 → 552.3 | +520.5 | 667.0 → 643.7 | 1,381 | 724.1 | +610.6 | 954.2 | 1.31 |
| STACK web, gzip not accepted | 2,917 | 395.9 → 341.0 | +309.2 | 556.9 → 505.1 | 1,421 | 692.9 | +579.4 | 809.1 | 2.03 |
| STACK web, gzip | 1,679 | 615.6 → 592.4 | +560.6 | 831.1 → 784.2 | 1,161 | 861.0 | +747.4 | 1170.6 | 1.45 |

Node 22:

| in front of the route | req/s | CPU µs before → after | added | instructions, thousands | Express: req/s | CPU µs | added | instructions | Express / here |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| GET, nothing in front | 28,150 | 34.4 → 35.0 |  | 74.7 → 73.8 | 2,813 | 351.9 |  | 818.8 | 10.06 |
| STACK smallest: cors, express.json() | 23,924 | 41.5 → 41.8 | +6.8 | 85.3 → 84.0 | 2,581 | 385.4 | +33.6 | 895.5 | 9.22 |
| STACK smallest, POST of JSON | 16,002 | 61.1 → 61.7 |  | 107.0 → 105.7 | 2,047 | 490.8 |  | 1019.8 | 7.96 |
| STACK API, gzip not accepted | 5,268 | 199.6 → 189.8 | +154.8 | 376.6 → 350.2 | 1,244 | 807.9 | +456.0 | 1823.8 | 4.26 |
| STACK API, gzip | 1,387 | 702.5 → 720.7 | +685.7 | 1010.0 → 1015.0 | 747 | 1338.7 | +986.8 | 2362.6 | 1.86 |
| STACK web, gzip not accepted | 3,127 | 372.3 → 316.5 | +281.6 | 777.5 → 693.8 | 923 | 1082.8 | +731.0 | 2320.5 | 3.42 |
| STACK web, gzip | 1,136 | 802.7 → 875.5 | +840.5 | 1216.3 → 1230.1 | 605 | 1633.7 | +1281.8 | 2964.1 | 1.87 |

(Express itself is three times as dear on this Node 22 as on 24, without middleware too. The profile shows no one place:
all its functions and those of node:http are slower. The reason was not looked for. "gzip" on Node 22 was measured again
in 11 rounds: 859 → 799 µs.)

### Before and after, in more rounds

Node 26, 11 rounds, the two versions in turn, CPU in µs, median (lowest–highest):

| | before | after | instructions, thousands |
| --- | ---: | ---: | ---: |
| nothing in front | 34.2 (32.2–55.6) | 34.7 (31.4–36.6) | 62.8 → 61.7 |
| helmet() | 53.8 (51.1–84.6) | 46.2 (39.9–71.1) | 113.6 → 80.8 |
| pino-http | 71.7 (66.4–118.3) | 65.0 (60.0–102.3) | 127.4 → 119.1 |
| connect-timeout('5s') | 69.3 (67.3–115.4) | 57.3 (53.4–58.9) | 129.2 → 105.0 |
| compression(), gzip | 366.9 (351.9–421.5) | 340.6 (334.2–382.9) | 362.4 → 353.1 |
| express-session, a visitor who returns | 153.5 (144.7–165.0) | 120.8 (108.1–139.9) | 302.9 → 290.7 |
| express-rate-limit | 74.7 (72.4–81.6) | 76.6 (74.2–85.3) | 121.5 → 119.7 |
| STACK API, gzip not accepted | 165.8 (163.0–171.3) | 164.0 (159.7–165.6) | 309.1 → 301.3 |
| STACK API, gzip | 548.8 (526.3–593.8) | 549.3 (517.6–574.9) | 640.2 → 640.2 |
| STACK web, gzip not accepted | 285.3 (266.5–297.4) | 241.7 (222.3–254.6) | 520.7 → 483.9 |
| STACK web, gzip | 767.7 (597.4–918.0) | 752.4 (573.2–983.3) | 801.9 → 803.3 |

Only where the ranges do not overlap, or hardly, is it a gain: connect-timeout, the returning visitor, the web stack without
gzip. helmet, pino-http and gzip by compression alone are gains by their instructions and in every run made of them. The rest is equal.

## What the packages ask of the layer

Per request, found by wrapping `req`, `res` and the socket:

| | |
| --- | --- |
| helmet | `res.setHeader()` ×12, always the same values, `res.removeHeader('X-Powered-By')` |
| cors | `req.headers`, `res.setHeader()` once or twice; a preflight four times, `getHeader()` by vary |
| morgan | `req.ip`, `res.on()` ×2, `removeListener()` ×5, `res.writeHead` replaced, `headersSent` ×4, `getHeader()` |
| pino-http | `req.socket`, `req.query`, `req.headers`, `req.readableAborted`, `res.on()` ×3, `res.getHeaders()` |
| compression | `res.on()`, `getHeader()` ×5, `res.writeHead`, `res.write` and `res.end` replaced; with gzip `res.write()` ×2 and `end()`, each in a turn of the loop of its own |
| express-session | `req.headers`, `res.end` and `res.writeHead` replaced; then `res.write()` of all but the last byte, and `res.end()` of that byte from a later `setImmediate` |
| express-rate-limit | `req.ip` ×3, `res.append()` ×2 |
| connect-timeout | `req.on('timeout')`, `res.socket` ×3, `res.on()` ×2 |

## What was fixed, and why it works

**The header store.** V8 keeps an object with a few dozen fields in a fixed layout, unless fields are added by a computed name
and there is no room for them, or one is deleted: then it becomes a hash table, slower to fill and to list. helmet, cors
and a rate limiter together set 20 fields, which was too many, and helmet deletes one on every response. Now the
objects have room for 41 fields, `removeHeader()` sets a field to `undefined`, and whatever reads the fields passes over
those.

**Values that do not change.** The store remembers, for up to 256 names, the last valid value of up to 1,024 characters.
helmet's twelve are then not checked again, and from the second response on their lines are there as flat strings, which
the addon copies in one piece.

| per response, in process | before | after |
| --- | ---: | ---: |
| helmet's fields, Node 26 | 13,563 ns | 4,878 ns |
| those and four that change | 16,476 ns | 8,605 ns |
| one that changes | 2,779 ns | 2,188 ns |
| helmet's fields, Bun | 7,412 ns | 4,258 ns |

**A body in parts, after the handler.** In uWS's handler all that is written goes out together. After it, each
`res.write()` was a `send()` of its own, which costs more than anything else here. Parts under 16 kB now wait for each other,
with the head, until the response ends or the turn of the loop does, as node:http lets the parts of one tick wait. TCP
segments of a response: 4.2 → 2.0 for a returning visitor, 4.3 → 2.1 for the web stack, 4.8 → 3.0 for it with gzip. Four
small parts written in one turn cost 33.5 µs before and 14.2 µs now. Nothing waits under Bun, which does this itself, or
while a client does not keep up.

*The price*: a body whose parts each come in a turn of their own, such as events or the tokens of a language model, gains
nothing and pays for the `setImmediate`: four such parts 30.0 → 35.4 thousand instructions, 38.9 → 41.7 µs. Streams of 64
and 256 kB through `pipe()` cost what they did.

**No Readable for a question.** `req.readableAborted` (pino-http) and `req.on('timeout')` (connect-timeout) started
the stream of the request. The first now answers `false` as long as there is none and the client is there, the second adds
its listener without one.

### Two defects

- With `res.set('ETag', '')`, or another falsy value, the answer carried two `ETag` fields. Express replaces it.
- The callback of a `res.write()` that had to wait was a listener of `'drain'`. `end()` before `'drain'` meant it never
  came. It is now called when the part is out, at the latest with the end of the response.

### Tried and not taken

- Names stored only when they are not in the usual case: 14 % off the store, but every reader of it would have changed.
- A list or a `Map` for the fields: the `Map` is slower, the list changes the interface of the store.
- A loop for the regular expression that checks values: not faster.

## Which packages deserve a built-in

None is built. For each candidate a sketch was written that sends the same bytes (checked), and measured against the
package in turn, 7 rounds on Node 26. "own code" is the share of the server's busy time spent in the package, the packages
it uses and the crypto it calls. The sketches lack most options: they show what there is to gain at most.

| | own code | package, µs | sketch, µs | saves | instructions, thousands | surface |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| express-session, a visitor who returns | 46 % | 103.1 | 53.9 | 49.2 | 278.8 → 145.3 | 700 lines and its `session/` folder, 10 options, `Store`, `Session` and `Cookie` classes that stores of others build on |
| express-rate-limit | 29 % | 67.9 | 40.5 | 27.4 | 118.0 → 73.9 | 1,145 lines, 18 options, the store interface, three forms of header |
| morgan('combined') | 25 % | 60.0 | 43.8 | 16.2 | 119.4 → 77.3 | 596 lines, 5 formats, 14 tokens, own tokens and formats |
| cookie-parser, a signed cookie | 35 % | 75.6 | 68.1 | 7.5 | 141.0 → 117.3 | 233 lines, one option |
| cors, a request | 3 % | 39.7 | 32.4 | 7.3 | 70.3 → 63.3 | 238 lines, 8 options, `origin` in five forms, options by a function |
| cors, a preflight | 15 % | 21.9 | 19.6 | 2.3 | 30.9 → 26.9 | |
| helmet() | 7 % | 40.5 | 37.4 | 3.1 | 79.2 → 76.6 | 577 lines, 13 middlewares with options of their own, the policy builder |
| helmet(), its lines sent as one string | | 40.5 | 36.0 | 4.5 | 79.2 → 66.2 | and the layer has to know of fields that are in no store |
| pino-http | 30 % | 57.6 | 53.9 | 3.7 | 117.1 → 109.1 | pino is the point of it: serializers, levels, transports |

In the stacks, where the sketches help each other:

| | CPU µs, median (lowest–highest) | instructions, thousands |
| --- | ---: | ---: |
| STACK API, the packages | 156.5 (146.9–161.0) | 321.2 |
| with the sketch of helmet | 147.1 (140.1–160.3) | 298.4 |
| of cors | 147.3 (144.8–166.4) | 308.3 |
| of the logger | 124.8 (119.4–126.8) | 251.2 |
| of the rate limiter | 110.9 (106.7–118.4) | 237.1 |
| of all four | 77.3 (74.0–89.3) | 163.1 |
| STACK web, the packages | 222.4 (217.0–243.2) | 482.4 |
| with the sketches of helmet, the logger, the cookie parser and the session | 133.7 (128.9–137.9) | 342.2 |

In this order:

1. **A rate limiter.** The largest gain in the API stack, most of which is not its own code: it is synchronous as long as
   the counts are in memory, so what comes behind it answers inside uWS's handler. A built-in for counts in memory with the
   same headers is small; with a store of others it has to wait for it, and the gain is gone.
2. **A logger** of the five formats of morgan: 32 µs in the stack. It keeps the date of the second, listens twice and reads what
   it needs. The formats are fixed; own tokens are what makes it large.
3. **Sessions.** The largest gain, and the largest surface, with security in it. The sketch hashes twice for the signature
   where the package makes an HMAC and two SHA-1s, and compares the JSON of the session where the package hashes it twice
   more. It takes the stores of express-session, but only a session that does not change; new, changed, rolling and
   destroyed ones, and the cookie's age, are missing, and will take back some of it.
4. **cors.** Small, well specified, 7 to 9 µs.
5. **Signed cookies** in the cookie parser: a hash in one call in place of `createHmac()`. Worth it once sessions are.

Not worth it: **helmet** after the fixes above (3 to 5 µs of 40, for a package whose defaults change with browsers),
**pino-http**, and **response-time, serve-favicon, method-override, hpp, lusca, connect-timeout**, whose own code is 1 to 2 µs.
**express-validator** spends 58 % in its own code and lodash; `express.validate()` of this package is that built-in
([json.md](json.md)). **compression** is another task. **body-parser** has its built-in: `express.json()`.

## Nothing else got slower

`benchmark/express`, all 21 scenarios, before and after in turn, 7 rounds: user instructions −0.2 to −23 % in 20, +0.7 % for
`post-json` (−2 to −4 % in two more runs). CPU differs both ways inside the spread. The four that looked slower were
measured twice more, 15 rounds each; no difference had the same sign in both:

| CPU µs, before → after | 1 | 2 |
| --- | ---: | ---: |
| params | 25.7 → 28.0 | 23.8 → 22.5 |
| query | 25.6 → 27.9 | 26.8 → 26.7 |
| post-json | 49.7 → 53.5 | 53.6 → 50.9 |
| buffer | 35.8 → 37.9 | 39.2 → 38.7 |

A 304 to `If-None-Match` costs 44.6 → 34.2 thousand instructions, as it removes header fields.

Garbage collections per request are the same: 935 and 937 for 400,000 requests.

## How it was checked

- `tests/express/response-random.js` draws programs of header calls and bodies from a seed: fields set, appended, removed
  and set again, with good and bad names and values, up to 60 of them; bodies whole and in parts, at once, a tick, a turn or
  a timer later, in five encodings, with Buffers reused after the callback, some of megabytes to a client that does not
  read, some to clients that leave. Every returned value, every error and every byte is compared with Express on node:http.
  On the final code: 80,000 responses without a difference, on Node 26, 24 and 22. The code before fails it, by the two
  defects.
- The same against the code before, without what the defects touch: 100,000 responses, no difference.
- Each of the 42 requests of the table gets the same bytes as from Express; the two of errors differ in the
  paths of the stack trace.
- The suites, before and after alike: Express's own tests (1,261 on Node, 1,251 on Bun), the 321 scenarios of `compat/` (318 the same
  and the 3 known on Node; 321 with node:http and without the addon; Bun 200 as before), the tests of `lib/`, `tier-up.js`
  and `garbage.js` with the five new kinds.

A function assigned straight to a property, as express-session, compression and connect-timeout do with `res.end` and
others, is allocated in V8's old generation and keeps the request alive past the young one
([express-young-generation.md](express-young-generation.md)). That is theirs, on both sides, and `garbage.js` does not
test it.

Over TLS, three scenarios of `compat/` failed in one full run on a machine under load, one of them with the code before,
two with the code now, one of those because Express did not answer in time. Alone, three times each, all three behave as
`known.js` says, before and after.

## What is left

- The built-ins above: none is started.
- What comes behind an `async` middleware, and body-parser by itself: see the reasons under the table.
- A body whose parts come one a turn pays for a `setImmediate` it does not need.
- Why Express is so dear on Node 22.23.

## To know when changing this

`res._headers[key]` may be `undefined` for a field that was removed: ask `!== undefined`, not `in`, and list the fields with
`headerKeys()`. A new field goes through `putHeader()`. What writes to a response that may have parts waiting
sends them first, by `flushGathered()`, or `sendGathered()` in a cork.

## Repeating it

```bash
node tests/express/response-random.js              # against Express; SEED, REQUESTS, PROGRAM in the environment
node tests/express/tier-up.js --only "in two parts"
node tests/express/garbage.js --only "in two parts"
```
