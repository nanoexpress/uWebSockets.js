# A body behind a middleware that calls `next()` later (`src/express/http.js`)

Area: requests with a body that nobody reads while the handler of uWS runs, because a middleware in front of the body
parser calls `next()` in a later turn of the event loop: express-session and connect-redis, passport, express-jwt with a
key set, anything that asks a database or the file system first.

## What there was

The layer reads a body without a stream where body-parser asks for it before the handler returns (`_takeBody()`,
`_awaitBody()`). When the handler returned and nobody had asked, the parts were pushed into a stream as they came: the
request became a `Readable`, and body-parser read it as one. Behind such a middleware a JSON POST took 69,000
instructions where the same request without it takes 39,000.

## What changed

A body that nobody has asked for when the handler returns is kept as its parts (`park()`), up to the high-water mark of a
stream (64 KiB on Node 22 and later), without a stream. body-parser then takes it whole (`takeParked()`) or awaits the
rest (`_awaitBody()` with the parts that came). Whoever else looks first, or the response that ends, gets the stream as
it would have been by then (`unpark()`): the parts pushed as they came, outside the AsyncLocalStorage of the request, with
`Readable.prototype.push` (not one that a tool has put there since), what the tick after them did (`maybeReadMore()`, and
before Node 24 the `'readable'` of the end), and the listeners of a `Readable` in their places. A larger body, trailers,
a response that has ended, a request whose methods a tool has replaced, and Bun go the way they went.

## Measured

Node 26.15, 32 connections, three rounds, base and new in turn; medians (`tests/express/tier-up.js`, kinds 96 to 99 are
new; `express.multipart()` takes a parked form whole through `_takeBody()` as well):

| Kind of request | instructions per request | server CPU, µs per request | requests per second |
| --- | ---: | ---: | ---: |
| 96: `express.json()` behind `setImmediate(next)` | 69,435 → 51,764 (−25 %) | 41.4 → 34.3 | 23,461–24,441 → 27,410–29,851 |
| 97: `express.urlencoded()` behind `fs.stat()` | 120,941 → 99,174 (−18 %) | 108.1 → 95.0 | 9,008–9,494 → 10,155–10,801 |
| 99: `express.multipart().none()` behind `setImmediate(next)` | 155,045 → 86,368 (−44 %) | 81.4 → 55.8 | 11,825–12,327 → 17,575–18,103 |
| 98: the same form in the handler's turn | 70,119 → 69,427 | 53.3 → 54.6 | |
| 56: an answer after the handler, to a body that nobody reads | 45,746 → 46,678 (+2 %) | 27.6 → 28.4 | |
| 0: text | 15,237 → 15,211 | 15.9 → 16.8 | |
| 9, 12, 14: `json()`, `urlencoded()`, `text()` in the handler's turn | within 0.0 to +0.6 % | | |

Kind 56 pays for keeping the parts and then making the stream when the response ends, as before.

## Checked

`tests/express/body-after-head.js`, which compares every event and the state of the stream with those of a request that
is a stream from the start: 0 differences in 4,000 requests each with seeds 11, 21, 22, 23, 31 and 336486760 on Node 26,
24 on Node 24, 25 and 33 on Node 22, 26 and 32 over TLS, and on Bun. Express's suite 1,261 of 1,261 on Node 26 and 22,
1,251 on Bun as before; 323 of 326 scenarios and the 3 known; `response-random.js`, `compression.js`, `tier-up.js` (98
kinds), `garbage.js`, `multipart.js`, `multipart-forms.js`, `tests/uploads.js`, `tests/request.js`.
