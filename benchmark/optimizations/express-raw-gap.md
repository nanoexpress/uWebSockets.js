# The layer against raw uWS, one plain answer

What the Express layer costs over a handler of raw uWS that sends the same bytes: kind 0 of
`tests/express/tier-up.js` (`res.type('text').send('Hello, world')`), and a raw handler that writes the same status,
the same six fields (the ETag fixed) and body. Node 26.15, one core each for server and load generator, 32
connections, `.tools/goal/ref-kinds/run3.js` with the raw handler as the second subject, 5 rounds each, three calls.

| | CPU µs per request | of it user | instructions (user) | allocated per request |
| --- | ---: | ---: | ---: | ---: |
| raw uWS | 13.2–13.6 | 6.5 | 15,680–15,730 | about 0.3 KB |
| the layer | 15.2–16.4 | 7.8 | 15,210–15,260 | about 1.8 KB |

(A first call gave raw uWS 10.1 µs and 11,943 instructions; the two after it, and a fourth, did not repeat that.)

The instructions are the same: the layer's router and response run no more of them than six `writeHeader()` calls
across into the addon do, as the head goes over in one `respondWithETag()` that also makes the tag. The difference
is memory: about 1.5 KB more per request in the young generation (sampled with `HeapProfiler.startSampling`,
objects collected by scavenges included). Of that, by allocating function: `_serve` 34 % (the request and the
response), `app.handle` 36 % (`res.locals`, an `Object.create(null)` that V8 makes as a dictionary of about 200
bytes, and the closure of finalhandler), the router's `visit` and `Walk` 18 % (`req.params`, the walk and its
`next`). The kernel time is 0.8 µs higher too, as a slower server reads fewer requests per wake-up.

Changed later, by the owner's choice to trade a little of what an application can see:

- `res.locals` is made when it is first read: an accessor on the response's prototype over a field `_locals`, so it
  is not an own property of the response (`Object.keys(res)` lacks it, `res.hasOwnProperty('locals')` is false). Its
  value is still an object without a prototype, and assigning it works as before. Responses of node:http (an
  application on a server that is not this package's) still get it at once, as Express gives it.
- finalhandler reads the `env` setting when it answers an error or a 404, not for every request.

Kinds 0, 1 and 2, 5 rounds, against the commit before: 15,249 → 14,638 instructions (−4.0 %), 17,168 → 16,440
(−4.2 %), 20,130 → 19,385 (−3.7 %); CPU per request 15.62 → 15.31, 16.94 → 16.67, 21.82 → 21.13 µs. Of that, the
`env` setting was about three quarters: `app.get('env')` costs some 450 instructions.

The rest was not changed: each of those is something Express gives the application (`res.locals` an own property with no
prototype, `req.params` a fresh object, `req.next`), and a lighter form of any of them is one an application can
tell apart. `Object.setPrototypeOf({}, null)` stays in fast mode at half the size but takes 137 ns against 23.

Sampled again after that (`.tools/goal/ref-alloc/sample.js`, kind 0, scavenged objects included): 1,384 bytes per
request. `_serve` 643 (the request with 28 fields, the response with 31, the URL), `Router.handle` 328 (the walk and
its `next`), `visit` 185 (`req.params`), the head and the body 128. The fields are those of node:http and Express or
flags the common path writes; making them prototype defaults would give the objects a second shape on the paths that
write them, and folding the eight flags of the response into one bit field saves some 60 bytes. Left as it is.
