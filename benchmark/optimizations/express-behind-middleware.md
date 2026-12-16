# What a request costs behind middleware (`express-behind-middleware`)

Area: what the Express layer does for a request once something in front of the route has listened to the response, replaced
one of its methods, read of the request or set header fields. `src/express/http.js` (the headers of a request, the header
fields of a response), a few lines of `request.js`, `response.js`, `finalhandler.js`, `lib/type-is.js` and
`lib/proxy-addr.js`; in the addon the new `uWS.getHeadersObject()` and one more bit in the string of
`req.getJoinedHeadersWithCapitals()` (`src/HttpRequestWrapper.h`), both in `docs/index.d.ts`. Tests:
`tests/express/headers-random.js` (new), eleven more kinds of request in `tests/express/tier-up.js`, which `garbage.js`
sends too, cases in `tests/request.js` and `tests/express/node-headers.js`, a type test, and two properties in
`tests/express/node-prototypes.js` that are checked by value.

Base: `c267d242` with the trees that wait on it, `uWebSockets` at `269eb93` with its changes. Engines: Node 26.15, 24.23 and
22.23 (V8 14.6, 13.6, 12.4), Bun 1.4.5; gcc 14.2.

## In short

Almost no application is a route alone. What stands in front of it has code of its own to run, but on this package it cost more
than that: once something had listened to the response, replaced one of its methods, asked for `req.ip` or set some fields,
the layer did work that the answer had no use for. Most of it is gone. Instructions of the server per request over those of
the route alone, and the CPU time of the whole request, on Node 26:

| in front of the route | instructions, before | now | Express 5.3.0 | CPU µs, before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| nothing: the whole request | 51,085 | 46,403 | 154,596 | 32.3 | 29.1 | 94.4 |
| `res.on('finish', fn)` | +8,195 | +4,286 | +2,161 | 41.7 | 32.2 | 95.2 |
| `res.on('close', fn)` | +8,207 | +4,321 | +2,178 | 35.3 | 31.6 | 93.6 |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | +9,316 | +5,336 | +4,165 | 39.4 | 34.3 | 94.9 |
| `res.end` replaced | +11,639 | +3,298 | +1,950 | 38.3 | 33.0 | 97.7 |
| `res.writeHead` replaced | +11,178 | +3,400 | +1,431 | 37.7 | 30.6 | 93.1 |
| `req.headers.cookie` read | +6,312 | +5,274 | +1,203 | 34.3 | 31.5 | 122.3 |
| `req.ip` read | +7,031 | +1,058 | +3,338 | 37.2 | 33.6 | 97.3 |
| `res.setHeader()` 13 times | +22,767 | +2,361 | +39,702 | 37.8 | 29.6 | 98.5 |
| `helmet()` 9.0 | +41,384 | +3,515 | +50,252 | 48.4 | 31.3 | 108.9 |
| `cors()` 2.8 | +9,392 | +7,308 | +6,127 | 40.5 | 35.6 | 98.9 |
| `cookie-parser` 1.4 | +10,727 | +9,573 | +5,715 | 36.1 | 34.5 | 91.9 |
| `response-time` 2.3 | +14,999 | +7,148 | +7,948 | 39.5 | 35.0 | 94.8 |
| `on-headers` 1.1 | +11,626 | +3,735 | +2,137 | 37.5 | 30.9 | 96.1 |
| `on-finished` 2.4 | +16,910 | +12,966 | +11,808 | 57.4 | 51.4 | 129.5 |
| `express.json()` and `express.urlencoded()`, a GET | +7,255 | +1,389 | +5,773 | 35.2 | 30.7 | 95.7 |
| `morgan('combined')` 1.12 | +47,146 | +42,020 | +39,782 | 60.1 | 58.8 | 161.6 |
| `express-session` 1.19 | +76,969 | +73,624 | +68,793 | 80.4 | 83.8 | 143.4 |
| `express-rate-limit` 8.7 | +33,916 | +24,730 | +36,926 | 57.2 | 54.3 | 120.6 |

With one core for the server and 32 connections that is, in requests per second, 30,700 → 35,200 for the route alone (Express
11,100), 20,700 → 32,000 behind `helmet()` (9,200) and 28,400 → 32,700 behind the two parsers (10,500). The machine was busy
with other work, which the CPU times show (ranges below): the rounds of the new code all lie under those of the old for the
replaced methods and `on-headers`, and behind `helmet()` all but one. For `morgan` and `express-session` the CPU time shows no
difference; for the others the rounds overlap, and it is the instructions that show the gain.

- `helmet()` costs a twelfth of what it did, and `express.json()` with `express.urlencoded()`, which nearly every application has in
  front of all of its routes, a fifth of it in front of a GET. On Node 24 and 22 it is the same.
- A route with nothing in front of it gains 8 %, and the standard scenarios of `benchmark/express` 11 to 37 % where the
  response is small.
- What `morgan`, `express-session` and `express-rate-limit` still cost is mostly their own code, as on Express (below).
- On Bun, which has no such string of headers and takes the fields of a response one by one, the gain is 3 %, and 11 % with
  many fields.

## What the layer did, and what it does now

Instructions of the server per request, Node 26, from profiles of the same route with and without the middleware
(hardware counters, sampled, each sample with the JavaScript function it belongs to).

| the layer | for whom | before | now |
| --- | --- | ---: | ---: |
| made `req.headers` to see that `If-None-Match` and `If-Modified-Since` are not in it | `res.end`, `res.writeHead` or `res.setHeader` replaced: `on-headers`, `express-session`, `compression`, tracing | 7,200 | 0 |
| made it to see that the request has no body | `express.json()`, `express.urlencoded()` and their like, in front of a GET | 6,400 | 0 |
| made it for `X-Forwarded-For`, which counts for nothing without a proxy to trust | `req.ip`: rate limiters, loggers | 6,500 | 0 |
| took all headers from uWS as a list of strings, in case a listener asks for one later | any listener on the response | 4,200 | 900 ¹ |
| kept the header fields in two objects, which removing one made hash tables | `helmet()`, which removes `X-Powered-By` | 13,000 | 0 |
| looked at each character of each value | 13 fields | 6,700 | 0 |
| filled the two objects, read them out again and put the lines together | 13 fields | 15,900 | 1,600 |
| asked the global object for `process` and `Buffer`, which are accessors in Node | any listener, `res.end` replaced | 260, 430 | 0 |
| looked at each character of `OK` | every response | 380 | 0 |

¹ the one string that a request without a listener has kept all along

**The headers of the request are only made where their content matters.** The layer already kept them as one string when the
handler returns, for whoever asks later, and the addon already said in it whether the name of a header begins with `if-`.
Now it also says whether one is `Content-Length` or `Transfer-Encoding`, and `req.fresh`, the body parsers (through
`type-is`), `finalhandler` and `req.ip` look there before they ask for `req.headers`. They still do when a middleware has
read it, as it may have changed it by then, and when the bit is set. `res.send()` calls `this.end()` with the same
arguments as before, and asks `res.get()` as often: what a wrapper sees did not change, only what is behind `req.fresh`.

**What is kept is always the one string**, with a listener or without. A logger that asks for `req.headers` in a `'finish'`
listener used to be the reason to take the list of 19 strings; most listeners never ask. From the string the object would
have cost more than before, so the addon makes it: `getHeadersObject(string)` cuts it up and fills a template of V8
(`DictionaryTemplate`) that it keeps for each list of names it has seen, as the requests of a client bring the same names in
the same order. It gives the object node:http gives, and leaves every case where that is not simply name after name (a header
that comes twice, `set-cookie`, `__proto__`, a name that begins with a digit) to the code there was.

**The header fields of a response are a path that responses follow.** Nearly all responses of an application set the same
fields with the same values in the same order, and the layer did for each of them what it had done for the one before. Now a
response begins with the empty list of fields of its application, and every field that is set or removed leads to another
list; lists never change. Each remembers the last step that was taken from it, so a `setHeader()` that does what the one
before did compares the name and the value with those of that step and goes there: it has been checked, its key is known, and
the lines of the head up to there are ready. When the head goes out, it is one string that exists. A step that differs makes
new lists from there on, which costs no more than setting a field did. A route with nothing in front of it gains too: it sets
`X-Powered-By`, `Content-Type`, the length and the tag.

Two kinds of values are kept apart, with the response: those that were another one the last time (the id of a request, a
date, what is left of a rate limit) and those that are no text (two cookies). Their place in the list stays, so that the
fields behind them are still found. Without that, one such field in front of `helmet()` cost 15,500 instructions.

`setHeader()`, `getHeader()`, `getHeaders()`, `getHeaderNames()`, `removeHeader()`, `appendHeader()`, `writeHead()` and
node:http's old ways to them (`res[kOutHeaders]`, and `res._headers` on Node 22) see the same fields in the same order as
before, also through an object that a middleware made of the response with `Object.create(res)`.

## What is left, and whose it is

The same profiles by whose code the instructions are in or were called from, over a middleware that only calls `next()`:

| in front of the route | before | now | of which the layer | and the rest |
| --- | ---: | ---: | ---: | --- |
| `res.on('finish', fn)` | 8,200 | 3,900 | 3,900 |  |
| `res.on('close', fn)` | 8,000 | 3,900 | 3,900 |  |
| listener of `'close'` on `req.socket` | 9,100 | 5,000 | 5,000 |  |
| `res.end` replaced | 11,100 | 2,900 | 2,900 |  |
| `res.writeHead` replaced | 11,100 | 2,900 | 2,900 |  |
| `req.headers.cookie` read | 6,400 | 5,000 | 5,000 |  |
| `req.ip` read | 7,200 | 600 | 600 |  |
| `res.setHeader()` 13 times | 22,600 | 1,600 | 1,600 |  |
| `helmet()` | 41,500 | 3,100 | 400 | `helmet` 2,700 |
| `cors()` | 9,300 | 6,900 | 5,400 | `cors` 1,500 |
| `cookie-parser` | 10,700 | 9,300 | 6,200 | `cookie-parser` 3,100 |
| `response-time` | 15,100 | 7,000 | 4,500 | `response-time` 2,500 |
| `on-headers` | 11,700 | 3,400 | 3,400 |  |
| `on-finished` | 17,000 | 12,400 | 7,100 | `ee-first` 3,800, `on-finished` 1,600 |
| `express.json()` and `express.urlencoded()`, a GET | 7,300 | 1,000 | 1,000 |  |
| `morgan('combined')` | 46,600 | 43,800 | 16,400 | `morgan` 11,200, the function `morgan` makes of the format 10,700, `ee-first` 4,100, `on-finished` 1,500 |
| `express-session`, no cookie | 77,200 | 75,300 | 13,600 | `express-session` 61,000, `parseurl` 600 |
| `express-rate-limit` | 33,300 | 24,500 | 10,500 | `express-rate-limit` 14,000 |

What is left of the layer is work the answer needs:

- `req.headers` read: 4,900, for 9 headers: the string, 9 values cut out of it, the object. `cors()`, `cookie-parser`,
  `morgan` and `express-session` read it on any server.
- `res.end` or `res.writeHead` replaced: 2,900. The new function finds `ETag` and `Content-Length` set, and that of `end`
  is given the body as a `Buffer`, as on Express. So the tag is made in a call of its own and the body counted or copied,
  where `res.send()` otherwise leaves all of it to one call of the addon. (On Node 24, V8 counts the bytes of a string one by
  one: 4,100 for this body behind a replaced `writeHead`, where Node 26 takes 500.)
- A listener on the response: 3,900. `'finish'` and `'close'` come in a tick of their own each, as on node:http, which is 1,700
  of them in Node's queue of ticks; the rest is the listener put in and called.
- `express-rate-limit` sets fields that have another value each time. Their lines are made for each response.

The rest is the packages' own code, and the same on Express. Of the 75,300 instructions of `express-session`, 61,000 are in
the package: for a client without a cookie it makes an id of 24 random bytes and a session (16,900), and three times the
SHA-1 of the session as JSON, to see whether it changed (23,300 for two of them). `morgan('combined')` has 27,400 of its 43,800
in its own code and that of `on-finished`: the function it makes of the format, the date, a regular expression over a
header's value, its listeners.

## Measured

The tables were measured before the last change of `http.js`, which lets an object made of a response share its fields. Side by
side with the code of the tables, 7 rounds on Node 26, it adds 434 instructions per request to the route alone (46,404 →
46,838), 489 behind `helmet()`, 524 with the 13 fields and 178 with `res.end` replaced: 0.4 to 1.1 %, and none of it shows in the
CPU time. So "now" is that much too low here, and what is over the route alone stays within 260 of it. (The header functions by
themselves take 31 instructions more, 1,681 where they took 5,350 before; where the rest comes from was not traced.)

### Node 26

The route alone is in the same rounds as each kind, so a difference is of runs side by side. Express's is there to compare.
Instructions per request, over the route alone and in all:

| in front of the route | before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: |
| nothing ¹ | 51,085 (50,684–51,295) | 46,403 (46,074–46,561) | 154,596 (153,776–156,044) |
| `res.on('finish', fn)` | +8,195: 59,332 (58,948–59,431) | +4,286: 50,693 (50,283–50,791) | +2,161: 156,768 (156,282–157,350) |
| `res.on('close', fn)` | +8,207: 59,232 (59,000–59,435) | +4,321: 50,740 (50,525–50,808) | +2,178: 156,741 (156,443–156,955) |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | +9,316: 60,402 (60,154–60,546) | +5,336: 51,753 (51,619–51,888) | +4,165: 158,717 (158,502–159,022) |
| `res.end` replaced | +11,639: 62,730 (62,533–62,881) | +3,298: 49,721 (49,477–49,823) | +1,950: 156,253 (155,910–157,527) |
| `res.writeHead` replaced | +11,178: 62,263 (62,207–62,387) | +3,400: 49,809 (49,664–49,858) | +1,431: 156,026 (155,658–156,650) |
| `req.headers.cookie` read | +6,312: 57,413 (57,162–57,493) | +5,274: 51,722 (51,616–51,886) | +1,203: 156,288 (155,629–156,490) |
| `req.ip` read | +7,031: 58,121 (57,939–58,253) | +1,058: 47,501 (47,402–47,550) | +3,338: 157,853 (157,625–158,340) |
| `res.setHeader()` 13 times | +22,767: 73,792 (73,554–73,899) | +2,361: 48,748 (48,263–48,835) | +39,702: 194,149 (193,380–194,609) |
| `helmet()` 9.0 | +41,384: 92,456 (91,871–92,659) | +3,515: 49,940 (49,889–50,029) | +50,252: 204,743 (203,636–215,018) |
| `cors()` 2.8 | +9,392: 60,465 (60,162–60,715) | +7,308: 53,634 (53,502–53,833) | +6,127: 160,656 (160,153–160,823) |
| `cookie-parser` 1.4 | +10,727: 61,682 (61,544–61,848) | +9,573: 55,879 (55,834–56,024) | +5,715: 160,590 (160,182–161,345) |
| `response-time` 2.3 | +14,999: 66,099 (66,075–66,311) | +7,148: 53,580 (53,407–53,846) | +7,948: 162,661 (162,154–163,907) |
| `on-headers` 1.1 | +11,626: 62,662 (62,526–62,800) | +3,735: 50,157 (50,078–50,324) | +2,137: 156,701 (156,229–157,358) |
| `on-finished` 2.4 | +16,910: 67,971 (67,799–68,186) | +12,966: 59,329 (59,248–59,405) | +11,808: 166,290 (165,809–167,440) |
| `express.json()` and `express.urlencoded()`, a GET | +7,255: 58,425 (58,374–58,580) | +1,389: 47,776 (47,637–47,883) | +5,773: 160,317 (159,607–160,937) |
| `morgan('combined')` 1.12 | +47,146: 98,306 (97,772–98,689) | +42,020: 88,423 (87,873–90,222) | +39,782: 194,464 (193,432–243,475) |
| `express-session` 1.19 | +76,969: 128,015 (127,421–129,124) | +73,624: 119,993 (119,234–120,602) | +68,793: 223,878 (219,656–334,633) |
| `express-rate-limit` 8.7 | +33,916: 84,924 (84,609–85,642) | +24,730: 71,104 (69,787–71,895) | +36,926: 191,398 (191,044–192,421) |

CPU time per request, µs:

| in front of the route | before | now | Express 5.3.0 |
| --- | ---: | ---: | ---: |
| nothing ¹ | 32.3 (27.9–50.2) | 29.1 (24.7–45.2) | 94.4 (82.5–131.9) |
| `res.on('finish', fn)` | 41.7 (37.2–54.1) | 32.2 (30.0–45.6) | 95.2 (87.5–125.5) |
| `res.on('close', fn)` | 35.3 (34.2–40.8) | 31.6 (29.5–36.5) | 93.6 (89.0–97.9) |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | 39.4 (37.8–40.5) | 34.3 (32.1–38.9) | 94.9 (92.8–130.5) |
| `res.end` replaced | 38.3 (34.9–44.1) | 33.0 (31.2–34.0) | 97.7 (94.1–109.6) |
| `res.writeHead` replaced | 37.7 (33.9–40.7) | 30.6 (29.5–31.9) | 93.1 (90.8–98.3) |
| `req.headers.cookie` read | 34.3 (31.7–49.9) | 31.5 (29.5–45.1) | 122.3 (88.5–123.7) |
| `req.ip` read | 37.2 (35.7–45.5) | 33.6 (28.4–46.1) | 97.3 (94.6–105.9) |
| `res.setHeader()` 13 times | 37.8 (33.7–51.7) | 29.6 (27.8–45.1) | 98.5 (91.1–137.0) |
| `helmet()` 9.0 | 48.4 (43.5–54.1) | 31.3 (30.0–45.3) | 108.9 (105.5–157.4) |
| `cors()` 2.8 | 40.5 (36.0–42.1) | 35.6 (33.1–40.3) | 98.9 (93.7–122.0) |
| `cookie-parser` 1.4 | 36.1 (33.9–39.2) | 34.5 (31.2–50.3) | 91.9 (89.5–126.3) |
| `response-time` 2.3 | 39.5 (35.2–56.6) | 35.0 (30.8–48.4) | 94.8 (91.5–119.6) |
| `on-headers` 1.1 | 37.5 (35.3–54.5) | 30.9 (30.7–35.1) | 96.1 (92.9–101.9) |
| `on-finished` 2.4 | 57.4 (39.4–59.5) | 51.4 (33.4–53.2) | 129.5 (92.8–132.0) |
| `express.json()` and `express.urlencoded()`, a GET | 35.2 (32.1–40.3) | 30.7 (27.4–45.8) | 95.7 (90.8–99.0) |
| `morgan('combined')` 1.12 | 60.1 (55.5–79.9) | 58.8 (54.8–77.5) | 161.6 (116.4–188.5) |
| `express-session` 1.19 | 80.4 (74.5–115.7) | 83.8 (75.0–110.4) | 143.4 (123.3–238.5) |
| `express-rate-limit` 8.7 | 57.2 (54.0–68.9) | 54.3 (49.2–61.4) | 120.6 (115.7–143.9) |

¹ the rounds of all runs of the table

Where responses do not follow one another's path (each kind of response sets other fields), instructions per request, 5 rounds:

| | before | now |
| --- | ---: | ---: |
| four kinds of responses in turn | 55,320 | 50,721 |
| the same at random | 55,515 | 50,148 |
| in turn, behind `helmet()` | 97,761 | 58,362 |
| at random, behind `helmet()` | 97,908 | 57,641 |
| an id of the request, then 13 fields | 74,585 | 52,110 |
| an id of the request, then `helmet()` | 95,513 | 52,524 |

A request that is answered after the handler has returned, and whose headers are read then, and `req.ip` with a proxy to trust,
which needs `X-Forwarded-For`:

| | instructions, before | now | CPU µs, before | now |
| --- | ---: | ---: | ---: | ---: |
| answered later | 59,721 (59,383–60,339) | 48,950 (48,773–49,033) | 29.7 (26.9–41.9) | 27.2 (24.0–36.0) |
| answered later, `req.headers` read then | 59,673 (59,495–59,889) | 53,623 (53,465–53,820) | 28.8 (26.4–31.5) | 26.5 (24.8–29.1) |
| `req.ip` with `trust proxy` | 58,175 (57,761–58,334) | 52,509 (52,470–52,620) | 36.1 (34.3–42.8) | 33.1 (31.5–37.5) |

### Node 24 and 22

Instructions per request over the route alone (the route: in all), medians; the rounds of a cell lie within 3 %:

| in front of the route | Node 24, before | now | Node 22, before | now |
| --- | ---: | ---: | ---: | ---: |
| nothing | 63,626 | 59,281 | 75,091 | 70,216 |
| `res.on('finish', fn)` | +8,005 | +4,144 | +8,889 | +4,850 |
| `res.on('close', fn)` | +8,049 | +4,079 | +8,875 | +4,826 |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | +9,078 | +5,155 | +9,819 | +5,832 |
| `res.end` replaced | +12,384 | +4,220 | +14,537 | +6,226 |
| `res.writeHead` replaced | +14,918 | +6,933 | +11,783 | +3,518 |
| `req.headers.cookie` read | +6,273 | +4,973 | +6,375 | +5,168 |
| `req.ip` read | +6,699 | +795 | +6,930 | +941 |
| `res.setHeader()` 13 times | +22,736 | +2,422 | +24,619 | +2,378 |
| `helmet()` 9.0 | +40,492 | +3,755 | +40,765 | +3,742 |
| `cors()` 2.8 | +9,472 | +7,078 | +10,436 | +7,947 |
| `cookie-parser` 1.4 | +10,405 | +9,204 | +10,523 | +9,420 |
| `response-time` 2.3 | +18,945 | +10,734 | +16,426 | +8,062 |
| `on-headers` 1.1 | +15,224 | +7,284 | +12,297 | +4,090 |
| `on-finished` 2.4 | +16,410 | +12,370 | +17,132 | +13,062 |
| `express.json()` and `express.urlencoded()`, a GET | +7,315 | +1,210 | +7,444 | +1,413 |
| `morgan('combined')` 1.12 | +49,531 | +45,610 | +48,218 | +43,817 |
| `express-session` 1.19 | +73,869 | +70,976 | +83,924 | +80,620 |
| `express-rate-limit` 8.7 | +33,168 | +23,673 | +36,476 | +26,807 |
| a field that differs each time, then the 13 | +23,942 | +5,559 | +25,849 | +6,104 |
| a middleware that does nothing | +327 | +315 | +346 | +407 |

CPU time per request, µs:

| in front of the route | Node 24, before | now | Node 22, before | now |
| --- | ---: | ---: | ---: | ---: |
| nothing | 47.7 (46.9–48.5) | 43.7 (43.1–45.3) | 35.8 (34.8–61.6) | 33.6 (30.6–54.6) |
| `res.on('finish', fn)` | 40.4 (35.2–56.0) | 32.3 (30.7–49.1) | 40.9 (38.9–72.5) | 37.0 (34.3–46.7) |
| `res.on('close', fn)` | 37.2 (33.5–40.3) | 33.8 (28.8–36.6) | 41.4 (39.8–45.0) | 34.5 (33.5–41.1) |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | 39.8 (35.1–44.9) | 33.2 (30.3–52.0) | 42.2 (40.1–45.5) | 37.8 (35.3–55.1) |
| `res.end` replaced | 37.7 (36.3–38.7) | 33.7 (30.3–36.6) | 40.3 (39.8–42.3) | 36.9 (35.2–39.8) |
| `res.writeHead` replaced | 35.6 (34.6–42.6) | 31.9 (28.9–35.8) | 38.1 (36.9–39.7) | 34.0 (32.4–38.4) |
| `req.headers.cookie` read | 37.3 (35.3–40.0) | 39.8 (32.9–42.3) | 39.7 (38.5–42.8) | 36.3 (33.8–38.8) |
| `req.ip` read | 37.8 (35.2–39.4) | 32.3 (29.1–33.3) | 41.1 (38.4–44.3) | 34.6 (32.4–38.1) |
| `res.setHeader()` 13 times | 38.4 (36.6–60.1) | 32.6 (30.2–34.5) | 44.4 (41.8–72.5) | 36.0 (32.6–60.3) |
| `helmet()` 9.0 | 50.1 (47.8–52.7) | 34.9 (33.2–36.7) | 54.1 (51.7–56.5) | 36.3 (35.0–39.5) |
| `cors()` 2.8 | 40.4 (36.7–43.4) | 34.1 (32.6–37.2) | 43.5 (41.8–46.2) | 39.9 (37.7–43.5) |
| `cookie-parser` 1.4 | 40.6 (36.2–43.3) | 35.9 (34.5–38.8) | 42.2 (39.3–42.7) | 40.0 (39.5–43.0) |
| `response-time` 2.3 | 38.7 (37.2–40.8) | 34.7 (33.5–39.1) | 42.4 (40.7–47.9) | 39.5 (37.1–41.3) |
| `on-headers` 1.1 | 35.3 (34.2–39.8) | 31.0 (28.9–37.3) | 40.3 (37.8–60.7) | 38.4 (32.8–54.1) |
| `on-finished` 2.4 | 40.4 (39.2–46.5) | 36.0 (34.8–37.7) | 46.7 (44.4–54.9) | 44.2 (40.0–54.6) |
| `express.json()` and `express.urlencoded()`, a GET | 36.5 (34.3–37.4) | 29.5 (28.7–49.0) | 56.4 (38.2–61.8) | 48.8 (33.0–51.0) |
| `morgan('combined')` 1.12 | 56.0 (53.9–62.1) | 54.1 (50.8–75.7) | 62.6 (57.3–87.7) | 57.6 (55.7–83.1) |
| `express-session` 1.19 | 80.7 (77.4–82.3) | 80.0 (76.8–85.7) | 88.7 (82.5–128.2) | 96.7 (82.6–121.0) |
| `express-rate-limit` 8.7 | 94.8 (53.5–95.7) | 50.2 (48.8–89.8) | 62.3 (58.6–81.6) | 55.4 (52.4–78.3) |
| a field that differs each time, then the 13 | 38.1 (36.8–43.5) | 33.0 (31.3–37.1) | 41.6 (40.1–43.8) | 36.2 (35.0–42.8) |
| a middleware that does nothing | 32.2 (30.8–34.5) | 30.0 (28.4–37.8) | 36.2 (35.5–54.9) | 35.8 (31.9–50.2) |

### Bun

| in front of the route | instructions, before | now | | CPU µs, before | now |
| --- | ---: | ---: | ---: | ---: | ---: |
| nothing | 76,781 (76,680–78,757) | 74,524 (74,455–74,546) | −2.9 % | 47.8 (47.4–53.1) | 46.8 (45.4–48.9) |
| `res.on('finish', fn)` | 78,868 (78,803–79,160) | 76,756 (76,731–77,521) | −2.7 % | 50.8 (47.7–53.5) | 50.2 (47.6–51.4) |
| `res.end` replaced | 81,558 (81,413–93,435) | 78,919 (78,820–81,464) | −3.2 % | 52.8 (51.3–57.9) | 53.4 (50.1–54.8) |
| `req.headers.cookie` read | 77,334 (77,264–77,425) | 75,063 (74,979–75,117) | −2.9 % | 47.8 (46.5–52.7) | 47.7 (45.1–53.3) |
| `req.ip` read | 85,502 (85,334–87,370) | 83,434 (83,131–83,656) | −2.4 % | 60.1 (57.7–63.7) | 59.9 (57.4–64.1) |
| `res.setHeader()` 13 times | 138,838 (138,476–139,397) | 124,017 (123,779–133,048) | −10.7 % | 64.3 (61.7–73.4) | 57.8 (57.1–67.9) |
| `helmet()` 9.0 | 138,355 (137,067–142,554) | 122,022 (119,019–136,649) | −11.8 % | 72.6 (68.6–74.0) | 72.7 (58.1–92.9) |
| `cors()` 2.8 | 83,446 (83,326–94,767) | 80,701 (80,268–93,842) | −3.3 % | 56.3 (51.8–80.1) | 52.5 (49.3–78.3) |
| `on-finished` 2.4 | 84,107 (83,862–84,165) | 81,913 (81,732–82,145) | −2.6 % | 58.7 (56.4–62.1) | 57.6 (55.2–61.0) |
| `express.json()` and `express.urlencoded()`, a GET | 78,913 (78,852–79,092) | 76,591 (76,386–76,645) | −2.9 % | 49.6 (48.1–54.0) | 49.0 (47.1–61.5) |
| `morgan('combined')` 1.12 | 108,002 (107,775–108,126) | 105,303 (104,808–105,509) | −2.5 % | 82.9 (77.5–105.5) | 81.7 (78.7–87.1) |
| a field that differs each time, then the 13 | 141,393 (141,173–143,678) | 130,693 (128,776–135,553) | −7.6 % | 68.5 (64.9–71.5) | 65.2 (60.8–69.7) |
| a middleware that does nothing | 77,499 (77,421–79,378) | 75,197 (75,170–75,269) | −3.0 % | 49.0 (48.1–54.9) | 48.7 (47.2–51.7) |

There the headers come as a list, which the layer keeps, and `req.headers` is still made wherever Express reads it: whether an
answer says `Connection: close` to a client that asked for it depends on that (`closesConnection()`). What many
fields cost there is the adapter cutting the lines up again (1.6 µs for 15) and Bun's `Headers`, which takes them one at a
time (2.9 µs).

### A route with nothing in front of it

The scenarios of `benchmark/express` on Node 26:

| scenario | instructions, before | now | | CPU µs, before | now |
| --- | ---: | ---: | ---: | ---: | ---: |
| `text` | 21,328 (21,283–21,364) | 16,916 (16,900–17,053) | −20.7 % | 20.6 (19.1–22.6) | 17.0 (15.4–27.6) |
| `json` | 24,765 (24,731–24,830) | 20,114 (20,044–20,196) | −18.8 % | 21.9 (20.3–24.0) | 18.6 (16.8–22.6) |
| `params` | 24,727 (24,604–24,796) | 20,112 (19,993–20,180) | −18.7 % | 22.3 (20.7–23.8) | 21.8 (19.0–22.9) |
| `query` | 38,407 (38,282–38,792) | 33,799 (33,619–33,873) | −12.0 % | 25.4 (24.9–26.5) | 23.3 (22.5–23.7) |
| `headers` | 36,580 (36,514–36,781) | 27,392 (27,290–27,446) | −25.1 % | 26.4 (25.0–32.3) | 24.3 (22.3–26.2) |
| `middleware` | 22,961 (22,923–22,985) | 18,576 (18,559–18,600) | −19.1 % | 22.6 (19.9–32.9) | 17.9 (17.4–19.7) |
| `router` | 27,666 (27,631–27,686) | 22,755 (22,716–22,874) | −17.7 % | 26.1 (24.0–27.4) | 21.0 (19.6–22.6) |
| `cookies` | 38,399 (38,355–38,534) | 31,812 (31,743–31,929) | −17.2 % | 30.5 (28.7–33.6) | 27.5 (25.1–29.1) |
| `post-json` | 50,104 (49,734–50,142) | 44,176 (44,114–44,247) | −11.8 % | 42.5 (41.3–44.9) | 40.6 (37.3–44.5) |
| `not-found` | 28,438 (28,287–28,543) | 18,065 (18,051–18,124) | −36.5 % | 21.2 (20.2–36.3) | 18.2 (16.7–28.0) |
| `conditional` | 43,022 (42,940–43,156) | 26,808 (26,735–26,929) | −37.7 % | 31.4 (29.5–31.8) | 22.8 (21.8–23.1) |
| `write` | 19,056 (19,023–19,091) | 16,224 (16,188–16,255) | −14.9 % | 16.8 (15.5–21.8) | 15.5 (14.2–16.0) |
| `buffer` | 121,449 (121,424–121,485) | 117,689 (117,673–117,743) | −3.1 % | 35.3 (33.3–36.8) | 33.0 (31.5–35.7) |
| `json-100k` | 2,337,392 (2,336,724–2,338,586) | 2,333,764 (2,331,966–2,336,356) | −0.2 % | 370.4 (360.8–376.5) | 370.2 (357.2–386.2) |
| `static` | 101,720 (86,439–106,305) | 91,590 (73,874–95,566) | −10.0 % | 147.0 (71.7–155.8) | 141.9 (74.1–146.6) |
| `static-304` | 64,278 (62,146–71,442) | 55,929 (54,277–57,080) | −13.0 % | 62.4 (37.9–66.7) | 59.0 (43.8–60.7) |
| `static-64k` | 107,659 (104,203–124,007) | 98,165 (94,732–115,617) | −8.8 % | 139.9 (138.1–209.9) | 140.8 (128.1–208.4) |
| `static-range` | 109,598 (107,304–114,293) | 98,040 (97,746–115,196) | −10.5 % | 268.8 (256.9–390.4) | 254.7 (246.1–392.7) |
| `sendfile` | 103,531 (101,408–111,366) | 90,936 (85,740–96,707) | −12.2 % | 87.5 (84.2–94.6) | 83.5 (79.6–94.6) |
| `static-1m` | 101,527 (97,609–102,317) | 93,954 (89,385–95,040) | −7.5 % | 359.1 (249.0–366.1) | 362.7 (266.0–369.9) |
| `static-32m` | 418,948 (415,212–426,247) | 419,348 (356,743–422,948) | 0.1 % | 7622.0 (7440.5–7812.5) | 7584.1 (5208.3–7716.0) |

### The functions

The header fields of a response with `end()`, on a response whose uWS does nothing, ns, Node 26 / 24 / 22:

| | before | now |
| --- | ---: | ---: |
| two fields | 774 / 772 / 797 | 219 / 238 / 199 |
| 14 fields and one removed, as `helmet()` does | 5,846 / 6,328 / 6,320 | 394 / 610 / 405 |
| the same behind an id of the request | 6,279 / 6,675 / 6,978 | 1,056 / 1,265 / 1,171 |
| four kinds of responses in turn | 1,334 / 1,407 / 1,431 | 885 / 902 / 871 |
| 14 fields, then two read with `getHeader()` | 2,854 / 2,992 / 3,264 | 432 / 620 / 446 |

`req.headers` with 9 headers, ns:

| | before | now |
| --- | ---: | ---: |
| read in the handler | 953 / 941 / 952 | 895 / 877 / 852 |
| made of the string kept, when the handler has returned | 1,983 / 2,063 / 1,960 | 702 / 666 / 675 |

End to end the second is what `morgan` needs: 98,051 instructions with the object made in JavaScript, 88,310 by the addon.

### Memory

Bytes allocated in V8's heap per request, Node 26:

| in front of the route | before | now |
| --- | ---: | ---: |
| nothing | 4,787 | 4,114 |
| `res.on('finish', fn)` | 6,216 | 5,218 |
| `res.on('close', fn)` | 6,226 | 5,281 |
| listener of `'close'` on `req.socket`, taken off at `'finish'` | 6,724 | 5,246 |
| `res.end` replaced | 4,929 | 4,293 |
| `res.writeHead` replaced | 4,794 | 4,176 |
| `req.headers.cookie` read | 5,324 | 4,439 |
| `req.ip` read | 5,282 | 4,510 |
| `res.setHeader()` 13 times | 7,407 | 4,575 |
| `helmet()` 9.0 | 9,005 | 4,353 |
| `cors()` 2.8 | 6,160 | 6,029 |
| `express.json()` and `express.urlencoded()`, a GET | 4,975 | 4,287 |
| `morgan('combined')` 1.12 | 12,136 | 11,798 |
| `express-rate-limit` 8.7 | 7,939 | 6,948 |
| a field that differs each time, then the 13 | 6,721 | 4,285 |

## Behaviour, and how it was shown

- **Express's own suite**: 1,261 tests pass on Node 26, 24 and 22; on Bun the 10 fail that failed before. The harness
  (`tests/express/compat`) has 318 of 321 scenarios the same on the three, 310 over TLS, 200 under Bun and 321 with
  `--node-http`, as before, and logs the same lines.
- **Old against new**, on random programs, by a harness that is not in the repository. A program is a request (method,
  version, headers that repeat or make it a conditional one, a body, sent in parts) and up to four middleware, each with
  up to three of these: a listener for an event of the response, the request or the socket, added by `on`, `once` or
  `prependListener`, at once, in a tick, a microtask or a later turn; one of 14 methods of the response replaced, also twice,
  by one that may set or read fields before it calls the other; fields set, appended and removed, valid or not, on the
  response or on an object made of it with `Object.create(res)`; the request's headers read in each of their forms, changed
  or replaced; `req.ip` under five settings of `trust proxy`; `helmet`, `cors`, `compression`,
  `cookie-parser`, `express-session`, `on-headers`, `on-finished` and the body parsers. It is answered in one of 18 ways
  (`send`, `json`, `jsonp`, `end`, several writes, `writeHead`, a file, a redirect, an error, no route), at once or later,
  and one client in 14 leaves before. Both trees log each call that a replaced method sees, with its arguments and what it
  returns, each event with the state that can be read in it, marks from ticks, microtasks and turns in between, and the
  bytes the client got. 150,000 programs on Node 26 and 60,000 each on Node 24, Node 22 and Bun: the same on both trees, some
  5 million lines. (Two of them end the process on both, see below.) The calls on an object made of the response came in with
  the last change: 40,000 more on Node 26 and 6,000 each on the others, the same on both.
- **`tests/express/headers-random.js`**, new: random programs of `setHeader()`, `appendHeader()`, `removeHeader()`,
  `getHeader()`, `writeHead()` and `end()` on a response of the layer and on one of node:http, some of them on an object made
  of it, with many responses in flight and each program run again and again, so that responses follow the paths of others
  and leave them. What each call gives,
  the fields, the names and, on Node, the lines on the wire are compared: 80,000 responses and 860,000 calls on each of Node
  26, 24, 22 and Bun, none different. Of 14 faults put into the code on purpose it found 13, the harness above the last.
- **`tier-up.js` and `garbage.js`** send 59 kinds of request, eleven of them new: V8 optimizes every function of the layer, and
  every request is freed by a young collection, on Node 26, 24 and 22.
- **The addon under AddressSanitizer and UndefinedBehaviorSanitizer**, on Node 26 and 22: `tests/request.js`, 3.6 million
  strings for `getHeadersObject()`, valid, cut off and made up, 36 worker threads that come and go, 18,000 of the random
  programs: no report. `tests/request.js` compares the object with node:http's for random headers. Built with clang 18, as
  the release is, it passes that test and 8,000 of the programs on each of the three.

Seen on the way and the same before: `res.set('Content-Length', '10'); res.write('0'); res.end()` in a handler, a body
shorter than its declared length, ends the process ("Returning from a request handler without responding …"), where
node:http leaves the client waiting. `res.removeHeader('Connection')` does not keep uWS from writing its own `Connection` and
`Keep-Alive`.

```
node tests/express/headers-random.js
SEED=7 RESPONSES=200000 node tests/express/headers-random.js
node tests/express/tier-up.js && node tests/express/garbage.js
```

## What an application could notice

- `req.headers` replaced by `Object.defineProperty()` on the request itself is not seen by `req.fresh`, the body parsers and
  `req.ip` as long as nobody has read `req.headers` before. Assigning to it is. `res.send()` was so before.
- The layer keeps the last response's fields for as long as the application runs: one path of lists for each application, and
  the last value of each name, of 256 names at most. So the text of a `Set-Cookie` stays in memory until the next one.
- `res._headers` and `res._headerNames` were the layer's own objects. They are node:http's accessors again: on Node 22, which
  still has them (deprecated), they give the fields, and `res._headers = null` takes them all off, as before. Node 24 and 26
  have neither, and now a response has not either.

## Tried and dropped

- **A template in JavaScript for `req.headers`**: an object kept for each list of names, copied and filled. With `{ ...kept }`
  it took 235 ns instead of 411 for one kind of client on Node 26, but 672 instead of 618 for eight of them, too many
  for an inline cache; with `Object.assign()` 429 instead of 411 on Node 22. On Bun neither gains anything.
- **Lists of fields without values of their own for each response.** One field that differs each time, in front of the
  others, and none of the lists behind it were found again: 67,500 instructions for the thirteen fields behind a request
  id, 52,100 now.
- **Leaving the ETag to uWS when only `writeHead` is replaced.** It would save most of what that still costs, but `on-headers`
  replaces it to let a listener see the fields that go out, which would not have found `ETag` and `Content-Length`.
- **`'finish'` and `'close'` in one tick.** It moves `'close'` against the promises and ticks of the application.

## Method

One route, `GET /api/users/:id`, that answers 1.6 kB with `res.json()`, and one kind of middleware in front of it; requests
with nine header fields on 32 keep-alive connections, without pipelining. The server has a core to itself and the load
generator another. Every round starts each server anew and counts 2.5 s after the warm-up: 1.5 s, and 4 s where Express takes
part and for the three packages with the most code of their own. (Express's plain route takes 188,000 instructions per
request after 1.5 s and 155,000 after 4 s; this package's the same after both.) 7 rounds, in which the trees take turns; median
(min–max). CPU is user and system time of the server's process per response, instructions are those of its threads outside
the kernel. Other work ran on the rest of the machine, which the CPU times show and the instructions do not: a difference in CPU
time inside the spread says nothing. The standard scenarios are those of `benchmark/express` with their own load
(up to 100 connections).

The profiles sample the main thread every million instructions and take its stack; an instruction belongs to the nearest function
of JavaScript that is not Node's. V8 inlines small functions into their callers, across packages too, so a split by
function is good to some hundred instructions.
