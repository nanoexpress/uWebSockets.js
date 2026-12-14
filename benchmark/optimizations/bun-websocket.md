# bun-websocket — the WebSocket side of `src/bun.js` on Bun

Area: `TemplatedApp.ws()`, `HttpResponse.upgrade`, the `WebSocket` wrapper, `websocketHandlers`, `frame`,
`app.publish`, `numSubscribers` in `src/bun.js`. Measured on Bun 1.4.5 only (the file runs only under Bun).

## Machine and method

- Intel Xeon E5-2696 v3 @ 2.30 GHz (Haswell, 18 cores / 36 threads), Linux 6.12, Bun 1.4.5.
- Every timing run went through `benchslot`: server pinned to one reserved physical core
  (`taskset -c $BENCH_SERVER_CPU`), load generator to the other (`$BENCH_CLIENT_CPU`).
- **A** = `.tools/base/dist/bun.js` (untouched base), **B** = `src/bun.js` of the worktree; one `benchslot`
  call runs A and B alternately (ABAB…), a fresh server process per run.
- Load generator (`gen.js`, written for this work): raw TCP sockets via `Bun.connect`, HTTP upgrade by hand,
  N connections each keeping K pre-built masked frames in flight; every frame received (parsed by length) is
  answered with a new one. 1.5 s warm-up, then a timed window. Server CPU is read from `/proc/<pid>/stat`
  (utime+stime) at the start and end of the window and divided by the messages received → **CPU ns/msg**.
  Server under test (`server.js`):

  ```js
  const uWS = require(process.argv[2]);           // A or B bun.js
  const app = uWS.App();
  app.ws('/*', {
    open(ws) { if (mode !== 'echo') ws.subscribe('room'); },
    message(ws, m, isBinary) {
      if (mode === 'echo') ws.send(m, isBinary);
      else if (mode === 'pub') app.publish('room', m, isBinary);
      else ws.publish('room', m, isBinary);
    },
  });
  app.listen('127.0.0.1', port, ...);
  ```

  End-to-end runs below: `bench.sh 7 echo 16 text <payload> 3 16 16` = 7 rounds ABAB, 16 connections,
  text frames, 3 s window, 16 frames in flight per connection.
- Ceiling for orientation (same generator, 64-byte text echo): plain `Bun.serve` echo
  (`message(ws, m) { ws.send(m) }`) ≈ 1.28 M msg/s, the base adapter ≈ 0.63 M msg/s. Binary: 1.39 M vs 1.03 M.
- Wire-level differential check used for every kept change (`wire_server.js` / `wire_client.js`): two Bun
  WebSocket clients against a base server and a new server; client A sends 303 messages from a seeded PRNG
  (text of 0–30 000 code units drawn from ASCII, 2/3/4-byte UTF-8, NUL, U+FFFF, U+FEFF/BOM at the start,
  lengths straddling 5461; binary of random bytes; empty text and empty binary), and per message the server
  handler logs what it saw (isBinary, `instanceof ArrayBuffer`, byteLength, hex of the bytes) and calls
  `send` (text and binary, ArrayBuffer, Uint8Array and string), `ws.publish`, `app.publish` (string and
  binary topic), `numSubscribers`, `cork`, `getUserData`; `getRemoteAddressAsText` on open; `end(4001,
  'bye ✓')` and the close handler with the client's close reason; send-after-close error. The SHA-256 of every
  frame (opcode + bytes, in order) received by each client and the server log must be byte-identical between
  base and new.

## Summary: base vs all three changes together

One `benchslot` call, 7 rounds ABAB each, A = base `bun.js`, B = final `src/bun.js`, 16 conn × 16 in flight, 64-byte frames:

| handler / frames | A msg/s median [min–max] | B msg/s median [min–max] | delta | A CPU ns/msg | B CPU ns/msg | delta |
| --- | --- | --- | --- | --- | --- | --- |
| `ws.send(m, isBinary)`, text | 660 893 [588 474–672 075] | 705 876 [599 161–742 509] | +6.8 % | 1510 | 1417 | −6.2 % |
| `ws.cork(() => ws.send(m, isBinary))`, text | 590 006 [564 741–603 857] | 733 764 [703 908–741 195] | +24.4 % | 1687 | 1363 | −19.2 % |
| `ws.send(m, isBinary)`, binary (not targeted) | 1 032 707 [941 891–1 063 653] | 1 041 390 [1 011 435–1 055 428] | +0.8 % (noise) | 965 | 954 | −1.1 % |

The binary echo was not changed on purpose: it is at the Bun floor. A plain `Bun.serve` echo with
`binaryType = 'arraybuffer'` (what the uWS API needs: the handler gets an ArrayBuffer) runs at ≈ 1.06 M msg/s
against ≈ 1.41 M with `'nodebuffer'`/`'uint8array'`, so the gap to raw Bun is Bun's own ArrayBuffer creation;
the adapter adds ≈ 20 ns per message (measured with a mock socket). The upgrade handshake rate (32
connections upgrading, closing, reconnecting) is ≈ 15.3 k/s for the adapter and for plain `Bun.serve`
alike, about 64 µs of server CPU per upgrade spent inside Bun's `upgrade`.

## Kept

### 1. Incoming text and other strings → ArrayBuffer through a reused scratch buffer (pass 1: copy/allocation)

**What changed** — `src/bun.js`: new helper `arrayBufferOf(string)`, used by `websocketHandlers.message`
(text frames: Bun hands over a string, the uWS API hands the handler an ArrayBuffer), `websocketHandlers.close`
(the reason) and `WebSocket.getRemoteAddressAsText`. They used `encoder.encode(string).buffer`.

*As combined:* `WebSocket.getRemoteAddressAsText()` returns a copy from the query/headers area's cache of encoded
addresses (281 ns per call against 1 260 ns for encoding on every call). On a miss, that cache encodes with this
`arrayBufferOf`.

```js
const scratch = new Uint8Array(16384);
const arrayBufferOf = (string) => {
    if (string.length > 5461) return encoder.encode(string).buffer;
    return scratch.buffer.slice(0, encoder.encodeInto(string, scratch).written);
};
```

**How it works** — the string is UTF-8 encoded into one module-level 16 KiB `Uint8Array` with `encodeInto`
(no allocation), then exactly the written bytes are copied out with `ArrayBuffer.prototype.slice`, which
yields a fresh, plain (non-resizable, non-shared) ArrayBuffer of exact length. A UTF-16 code unit becomes at
most 3 UTF-8 bytes (a surrogate pair: 2 units → 4 bytes), so 5461 units always fit 16384 bytes; longer
strings take the old path. Each call still returns its own buffer, as before.

**Why it is faster** — in JavaScriptCore `encode()` returns a small *fast* typed array whose bytes live in
the GC heap; reading `.buffer` forces JSC to "materialize" it (`slowDownAndWasteMemory`): allocate an
`ArrayBuffer` with malloc'd contents, copy the bytes over and re-point the view. That is a typed-array
object *and* an ArrayBuffer per message. `slice` from an already-materialized scratch buffer allocates only
the ArrayBuffer. Micro: `new Uint8Array(64)` 28 ns, `new ArrayBuffer(64)` 245 ns,
`new Uint8Array(64).buffer` 348 ns, `encoder.encode(s64).buffer` 405 ns. In the CPU profile of the base
server under 64-byte text echo, `get buffer` was the top self-time entry (37 %).

Alternatives measured (median ns, 7 rounds, 16 / 64 / 1024 / 64-byte-non-ASCII / 65536 units):
`encode().buffer` 368/407/610/517/7605; `new ArrayBuffer(Buffer.byteLength(s))` + `encodeInto` 385/419/581/623/12070;
`encodeInto` a `3·length` buffer + `transfer(written)` 632/700/1067/818/26823; same + `slice` 606/693/1213/801/26901;
`encode` + copy into `new ArrayBuffer` 407/458/804/565/18711; scratch + `slice` (kept) 291/286/463/414/7515.

**Benchmark**

Micro (`benchslot`, one pinned core, 9 rounds alternating before/after, result byteLength summed):

| string | before median [min–max] | after median [min–max] | delta |
| --- | --- | --- | --- |
| 64 ASCII | 384 ns [353–567] | 305 ns [284–363] | −20.6 % |
| 1024 ASCII | 553 ns [535–735] | 431 ns [406–695] | −22.0 % |
| 64 units, mixed 2/3/4-byte UTF-8 | 496 ns [486–725] | 416 ns [402–422] | −16.1 % |
| 65536 ASCII (old path) | 7324 ns [7008–8484] | 7384 ns [7138–7710] | +0.8 % (same code) |

End-to-end, text echo, 7 rounds ABAB (B won every one of the 14 pairs):

| payload | A msg/s median [min–max] | B msg/s median [min–max] | delta | A CPU ns/msg | B CPU ns/msg | delta |
| --- | --- | --- | --- | --- | --- | --- |
| 64 B | 633 972 [613 907–653 285] | 662 325 [633 246–693 208] | +4.5 % | 1567 | 1495 | −4.6 % |
| 1 KiB | 346 448 [331 259–352 897] | 370 633 [353 268–374 276] | +7.0 % | 2867 | 2689 | −6.2 % |

**Correctness** — `runtests all` equals the baseline. Differential: 200 301 strings (random code units incl.
lone surrogates, pools of 1–4-byte characters, BOM, NUL; lengths 0–20 000 with extra weight on 5450–5475, every
pool character repeated at each length 5450–5474, the empty string) — `arrayBufferOf` byte-identical to
`encoder.encode(s)`, always a plain non-resizable ArrayBuffer of exact length, buffers independent of each
other. Wire check (above) identical for seeds 1, 2, 3.

### 2. `WebSocket.cork` inside the socket's own message handler calls back directly (pass 2: redundant-work elimination)

**What changed** — `src/bun.js`: a module variable `corked` holds the Bun socket whose `message` handler is
running (`websocketHandlers.message` sets it around the handler call in `try … finally`). `WebSocket.cork(cb)`
calls `cb()` directly when its socket is that one; otherwise it calls Bun's `socket.cork(cb)` as before and
clears `corked`, since corking another socket uncorks the handler's socket in uWS (`AsyncSocket::cork` uncorks
the previous owner and does not re-cork it), so a later `cork` of the handler's socket goes through Bun again.

**How it works / why it is faster** — Bun runs the WebSocket `message` callback with the socket already
corked (verified below: two `send`s 0.3 ms apart inside the handler reach the peer in one TCP read, the same
two sends in a `setTimeout` arrive in two). Bun's `ServerWebSocket.cork` is a native call that builds a
corker, calls back into JS and checks the result; when the socket already owns the cork, uWS's `cork()`
returns at once, so all of that is pure overhead: crossing JS → Zig/C++ → JS per call. `cork` is the uWS.js
idiom for sending (the addon docs recommend it everywhere), so handlers ported from the addon often wrap every
send in it. The plain echo pays only the `try … finally` and two stores (no measurable cost, below).

**Benchmark**

Micro (`micro_cork.js`: base and new app in one Bun process on the reserved core; inside a message handler
`for (20000×) ws.cork(inc)`; 12 rounds alternating, first 3 dropped as warm-up):

| | median per `cork` [min–max] | rounds |
| --- | --- | --- |
| before | 77.3 ns [70.1–88.1] | 9 |
| after | 12.6 ns [4.0–176.5] (one outlier round) | 9 |

End-to-end, 7 rounds ABAB, A = state after optimization 1, B = with this change, 16 connections × 16 in
flight, 64-byte binary frames:

| server handler | A msg/s median [min–max] | B msg/s median [min–max] | delta | A CPU ns/msg | B CPU ns/msg | delta |
| --- | --- | --- | --- | --- | --- | --- |
| `ws.cork(() => ws.send(m, isBinary))` | 848 510 [824 407–857 337] | 999 215 [946 726–1 001 785] | +17.8 % | 1181 | 1001 | −15.2 % |
| `ws.send(m, isBinary)` (no cork, cost of the bookkeeping) | 1 030 006 [1 024 614–1 033 201] | 1 029 163 [1 020 975–1 036 263] | −0.1 % (noise) | 967 | 968 | +0.1 % |

B won all 7 pairs of the cork run (`SERVER=server2.js bench.sh 7 cork 16 binary 64 3 16 16`).

**Correctness** — `runtests all` equals the baseline. Behaviour probe, base vs new identical output: cork in
`open`, a throwing callback (the error reaches the caller), return value is the WebSocket, cork after
`close()` and after `end()` inside the handler (both throw "Invalid access of closed …", since Bun runs the
close callback synchronously). TCP batching identical (`seg.js`: one connection, one message in flight, 300
rounds, reads per reply): send/spin/send in the handler 1 read both; the same inside `cork` 1 read both;
`cork(send)`, spin, `cork(send)` 1 read both; in a timer uncorked 2 reads both, corked 1 read both. Wire
check identical for seeds 4, 5, 6 (its handler sends inside `cork`).

### 3. `WebSocket.unsubscribe` uses the boolean Bun's `unsubscribe` returns (pass 3: engine-API fast path)

**What changed** — `src/bun.js`, `WebSocket.unsubscribe`. Before: `isSubscribed(text(topic))`, then
`unsubscribe(text(topic))`, return the first result (two native calls, and two decodes for a binary topic).
After: one `text(topic)` and `return socket.unsubscribe(name)` — Bun's `ServerWebSocket.unsubscribe` returns
uWS's "was subscribed" boolean (checked: `true` when subscribed, `false` when not and for a topic never seen).
The empty topic still goes through `isSubscribed`, because Bun rejects it in both methods but with a message
naming the method ("isSubscribed requires a non-empty topic name"), and that error text must stay the same.

**Why it is faster** — each `ServerWebSocket` method call crosses from JS into Zig, converts the topic string
to UTF-8 and walks uWS's topic tree; the old code paid that twice per unsubscribe. Subscription churn (room
join/leave, per-message topic switching) is the case that sees it.

**Benchmark**

Micro (`micro_sub.js`, same two-app setup as for cork; inside a message handler 20000×
`ws.subscribe('room/42'); ws.unsubscribe('room/42')`, 12 rounds alternating, first 3 dropped):

| | median per subscribe+unsubscribe pair [min–max] | rounds |
| --- | --- | --- |
| before | 403.0 ns [396.5–495.3] | 9 |
| after | 352.0 ns [338.1–451.4] | 9 |

End-to-end, 7 rounds ABAB, A = state after optimization 2, B = with this change, handler
`ws.subscribe('room/42'); ws.unsubscribe('room/42'); ws.send(m, isBinary)`, 16 conn × 16 in flight, 64-byte
binary (`SERVER=server2.js bench.sh 7 churn 16 binary 64 3 16 16`), B won all 7 pairs:

| A msg/s median [min–max] | B msg/s median [min–max] | delta | A CPU ns/msg | B CPU ns/msg | delta |
| --- | --- | --- | --- | --- | --- |
| 650 118 [619 595–666 274] | 688 301 [660 195–704 373] | +5.9 % | 1523 | 1443 | −5.3 % |

**Correctness** — `runtests all` equals the baseline. Differential (`subprobe.js`): 8 seeds × 5000 random
`subscribe` / `unsubscribe` / `isSubscribed` calls over 14 topics (empty string, ASCII, multi-byte UTF-8,
emoji, 300 chars, `+`/`#` wildcards, NUL, and Uint8Array topics including an empty one), return values and
thrown error messages compared line by line — identical (≈ 700–730 thrown errors per seed, all identical);
`numSubscribers` identical; use after close throws the same error. `getTopics()` lists the same set; its
order follows uWS's pointer-ordered set and already differs between two runs of the base, so it was compared
as a set. Wire check identical for seed 7.

## Tried and rejected

- **Pass 4 (caching / memoization) — dropped, nothing kept.**
  - *Reuse the incoming string when the handler sends its text ArrayBuffer back as text* (skip
    `TextDecoder.decode` in `send`/`publish`). Upper bound without any check (unsafe, the handler may have
    written into the buffer): +12.8 % on 64-byte text echo (5 rounds). With the needed check that the bytes
    are unchanged (compared with the scratch buffer that still holds them; a leading BOM excluded, which
    `decode` would drop): `Buffer.compare` on a `new Uint8Array(view)` −13.3 % (64 B) and −6.0 % (1 KiB), a JS
    byte loop on a view −5.6 % (64 B). In JSC a view on an existing ArrayBuffer costs ≈ 56 ns plus GC work,
    more than the decode it saves (micro: decode 64 B 99 ns, view 56 ns, view + compare 155 ns).
  - *Convert topic and message once in `app.publish` for all servers* — with 2 listening servers, 32
    subscribers, 256-byte text: −2.6 % / with 1 server −1.6 %, both inside the spread (the fan-out in Bun
    costs ≈ 22 µs per publish, the decode ≈ 0.3 µs).
  - *Cache the remote address text per WebSocket* — a `getRemoteAddressAsText` call costs ≈ 300 ns, almost
    all of it the ArrayBuffer the API must return fresh; usually called once per connection. Not pursued.
  - Other ways to make an ArrayBuffer (64 bytes, median): `scratch.buffer.slice` 250 ns, `new ArrayBuffer`
    230 ns, `Bun.allocUnsafe(n).buffer` 336 ns, `Buffer.allocUnsafeSlow(n).buffer` 355 ns,
    `new Uint8Array(n)` + `set` + `.buffer` 422 ns, `structuredClone` 873 ns. Receiving binary frames as
    `uint8array` and copying into an ArrayBuffer ourselves: 0.64–0.87 M msg/s against 0.94–1.06 M for Bun's
    own `arraybuffer` (raw Bun, 4 rounds).
- **Pass 5 (inlining / monomorphism) — dropped, nothing kept.** `send` with `#live()` and `#sent()` written
  inline: mock-socket micro (2 M messages × 9 rounds, median) 21.1 / 20.1 ns before vs 20.4 / 20.4 ns after,
  cork path 37.8 vs 38.3 ns — JSC already inlines the private methods. `socket.data` read once instead of
  twice in `message`: binary echo +0.9 % (7 rounds, inside the spread); Bun's `data` getter costs ≈ 5 ns.
- Pass 2 side results: hoisting `scratch.buffer` into a constant: +1.7 % (64 B) / −0.4 % (1 KiB), noise,
  not kept. `ServerWebSocket.sendText` with a Uint8Array/ArrayBuffer (to skip the decode) throws
  "sendText expects a string"; Bun has no option to deliver text frames as bytes.
- `TextDecoder.decode` alternatives (64 B ASCII / 1 KiB / 64 units non-ASCII): `decode(ab)` 100/221/288 ns,
  `decode(u8)` 101/222/289, `Buffer#toString` 94/235/295 (and it keeps a BOM, unlike `decode`),
  `Buffer#utf8Slice` 101/244/307, `Buffer.from(ab).toString()` 177/320/383. Nothing faster that is also
  equivalent.

Batching check added for optimization 2: `app.publish` and `ws.publish` inside the handler do not uncork the
handler's socket (publish, then `cork(send, spin 0.3 ms, send)`: 1 read per reply in base and new).

## Appendix: load generator and micro-benchmark code

`gen.js` (run as `bun gen.js <port> <conns> <text|binary> <payload> <seconds> <inflight> [senders]`, pinned with
`taskset -c $BENCH_CLIENT_CPU`; the server with `taskset -c $BENCH_SERVER_CPU bun server.js <bun.js> <port> echo`):

```js
// raw-socket WebSocket load generator.
// usage: bun gen.js <port> <conns> <text|binary> <payload> <seconds> <inflight> [senders]
// echo: every conn sends; counts frames received. pub: only first <senders> conns send, all count.
const [port, conns, kind, payload, seconds, inflight, sendersArg] = process.argv.slice(2);
const N = +conns, P = +payload, K = +inflight, senders = sendersArg === undefined ? N : +sendersArg;
const opcode = kind === 'text' ? 0x81 : 0x82;
const body = Buffer.alloc(P); for (let i = 0; i < P; i++) body[i] = 97 + (i % 26);
function frame() {
  const hdr = P < 126 ? 2 : 4;
  const f = Buffer.alloc(hdr + 4 + P);
  f[0] = opcode;
  if (P < 126) f[1] = 0x80 | P; else { f[1] = 0x80 | 126; f.writeUInt16BE(P, 2); }
  // zero mask key: payload stays as is
  body.copy(f, hdr + 4);
  return f;
}
const one = frame();
const burst = Buffer.concat(Array(K).fill(one));
const req = `GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
let received = 0, opened = 0; const starters = [];
for (let i = 0; i < N; i++) {
  const sends = i < senders;
  Bun.connect({ hostname: '127.0.0.1', port: +port, socket: {
    open(s) { s.data = { up: false, buf: null, pend: 0 }; s.write(req); },
    data(s, chunk) {
      const d = s.data;
      let buf = d.buf ? Buffer.concat([d.buf, chunk]) : chunk;
      let off = 0;
      if (!d.up) {
        const e = buf.indexOf('\r\n\r\n');
        if (e < 0) { d.buf = buf; return; }
        d.up = true; off = e + 4; opened++;
        if (sends) starters.push(s);
        /* start once every connection is upgraded (and subscribed, for pub) */
        if (opened === N) setTimeout(() => { for (const t of starters) t.write(burst); }, 50);
      }
      let got = 0;
      while (buf.length - off >= 2) {
        let len = buf[off + 1] & 127, h = 2;
        if (len === 126) { if (buf.length - off < 4) break; len = buf.readUInt16BE(off + 2); h = 4; }
        else if (len === 127) { if (buf.length - off < 10) break; len = Number(buf.readBigUInt64BE(off + 2)); h = 10; }
        if (buf.length - off < h + len) break;
        off += h + len; got++;
      }
      d.buf = off < buf.length ? buf.subarray(off) : null;
      received += got;
      if (sends && got) {
        s.write(got === K ? burst : Buffer.concat(Array(got).fill(one)));
      }
    },
    close() {},
  } }).catch((e) => { console.log('connect err', e.message); process.exit(1); });
}
// warmup 1s then measure
setTimeout(() => {
  const r0 = received, t0 = performance.now();
  console.log('START', opened);
  setTimeout(() => {
    const r = received - r0, dt = (performance.now() - t0) / 1000;
    console.log('RESULT', Math.round(r / dt));
    process.exit(0);
  }, +seconds * 1000);
}, 1500);
```

Micro-benchmark of optimization 1 (`micro_p1.js`):

```js
const encoder = new TextEncoder();
const scratch = new Uint8Array(16384);
const before = (s) => encoder.encode(s).buffer;
const after = (s) => (s.length > 5461 ? encoder.encode(s).buffer : scratch.buffer.slice(0, encoder.encodeInto(s, scratch).written));
for (const s of ['a'.repeat(64), 'x'.repeat(1024), 'héllo wörld ✓ 😀'.repeat(4), 'z'.repeat(65536)]) {
  const iters = Math.max(5000, Math.floor(2e7 / (s.length + 64))); const r = { before: [], after: [] };
  for (let round = 0; round < 9; round++) for (const [n, f] of [['before', before], ['after', after]]) {
    let sum = 0; const t = Bun.nanoseconds();
    for (let i = 0; i < iters; i++) sum += f(s).byteLength;
    r[n].push((Bun.nanoseconds() - t) / iters); if (!sum) throw 0;
  }
  const f = (a) => { a.sort((x, y) => x - y); return `${a[4].toFixed(0)} [${a[0].toFixed(0)}-${a[8].toFixed(0)}]`; };
  console.log(`len ${s.length}: before ${f(r.before)} ns  after ${f(r.after)} ns  delta ${(100 * (r.after[4] / r.before[4] - 1)).toFixed(1)}%`);
}
```

Micro-benchmark of optimizations 2 and 3: both apps in one process, the loop inside a message handler,
alternating rounds (`micro_cork.js`; `micro_sub.js` is the same with the subscribe/unsubscribe loop):

```js
// time of ws.cork(cb) called inside a message handler: base vs new, both apps in one process, alternating
const libs = { before: require('../base/dist/bun.js'), after: require('../../src/bun.js') };
const res = { before: [], after: [] };
let sum = 0;
const inc = () => { sum++; };
const start = (name, port) => new Promise((resolve) => {
  const app = libs[name].App();
  app.ws('/*', { message(ws) {
    const n = 20000, t = Bun.nanoseconds();
    for (let i = 0; i < n; i++) ws.cork(inc);
    res[name].push((Bun.nanoseconds() - t) / n);
    ws.send('ok');
  } });
  app.listen('127.0.0.1', port, () => { const c = new WebSocket(`ws://127.0.0.1:${port}`); c.onopen = () => resolve(c); });
});
(async () => {
  const cs = { before: await start('before', 20740), after: await start('after', 20741) };
  for (let r = 0; r < 12; r++) for (const name of ['before', 'after']) {
    await new Promise((ok) => { cs[name].onmessage = ok; cs[name].send('x'); });
  }
  for (const k in res) { const a = res[k].slice(3).sort((x, y) => x - y); console.log(`${k}: median ${a[4].toFixed(1)} ns [${a[0].toFixed(1)}-${a[8].toFixed(1)}] rounds ${a.length}`); }
  if (sum === 0) throw 0; process.exit(0);
})();
```

## As combined

All three changes are in the combined `src/bun.js` (`combined-bun.md`). The remote address is the one exception
(end of 1). Changes 1 and 3 are as described.

The comment on `cork` names the Bun behaviour it relies on: Bun calls the message handler with that socket corked,
and uWS's `cork()` of the socket that holds the cork only runs the callback.

**If Bun stops corking during the message handler,** `cork(cb)` there still calls `cb()`, now uncorked. Every
frame is still sent, complete and in order. What is lost is the batching: one write per `send` instead of one per
handler. That costs speed (more syscalls and segments), never a wrong answer. The probe of 2 (two sends 0.3 ms
apart inside the handler must arrive in one read) would show the change.

End to end, combined file against the untouched base: 8 interleaved rounds, a fresh server per run. The load
generator here is a C epoll client (`lg`): 16 connections, 16 frames of 64 bytes in flight each, an echo counted by
its size, the next frames sent in one write per read. 1.5 s warm-up, then 3 s; CPU = server utime+stime per
message; median (min–max).

| server handler, frames | msg/s base | msg/s combined | CPU ns/msg base | CPU ns/msg combined | CPU per round |
| --- | --- | --- | --- | --- | --- |
| `ws.send(m, isBinary)`, text | 612 215 (534 892–656 632) | 688 973 (597 929–715 110) | 1 634 (1 523–1 863) | 1 451 (1 394–1 667) | −9.4 % (−19.9 % … −6.3 %), lower in 8 of 8 |
| `ws.cork(() => ws.send(m, isBinary))`, text | 545 492 (480 655–591 476) | 674 657 (543 491–709 141) | 1 833 (1 691–2 080) | 1 483 (1 415–1 840) | −14.6 % (−26.6 % … −5.2 %), lower in 8 of 8 |
| `subscribe` + `unsubscribe` + `send`, binary | 661 737 (618 468–677 092) | 688 287 (630 750–700 695) | 1 512 (1 472–1 617) | 1 449 (1 427–1 585) | −3.9 % (−6.7 % … −1.7 %), lower in 8 of 8 |
| `ws.send(m, isBinary)`, binary (control) | 986 409 (918 215–1 030 652) | 981 271 (893 040–1 018 878) | 1 012 (970–1 088) | 1 019 (978–1 120) | −0.3 % (−5.1 % … +6.7 %), lower in 5 of 8 |

- `cork`: −14.6 % CPU per message, lower in 8 of 8 rounds; +17.5 % msg/s.
- Text echo: −9.4 %, lower in 8 of 8, but the ranges overlap. An earlier block of 8 rounds gave −4.9 % (6 of 8), so
  call it a gain of 5–9 %.
- `subscribe`/`unsubscribe`: −3.9 % (8 of 8, ranges overlapping; the earlier block gave −1.7 %).
- The binary control: −0.3 %, no bias.
