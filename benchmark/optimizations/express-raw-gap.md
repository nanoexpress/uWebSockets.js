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

Not changed: each of those is something Express gives the application (`res.locals` an own property with no
prototype, `req.params` a fresh object, `req.next`), and a lighter form of any of them is one an application can
tell apart. `Object.setPrototypeOf({}, null)` stays in fast mode at half the size but takes 137 ns against 23.
