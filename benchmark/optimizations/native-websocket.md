# Native WebSocket message path

Area: the frame parser, unmasking, UTF-8 validation, frame formatting and the hand-over of messages
between native code and JS (`uWebSockets/src/WebSocketProtocol.h`, `WebSocketContext.h`, `WebSocket.h`,
`WebSocketHandshake.h`, `src/WebSocketWrapper.h`, the WebSocket behaviour of `src/AppWrapper.h`).

## Summary

| # | change | micro-benchmark | end to end |
| --- | --- | --- | --- |
| 1 | SIMD UTF-8 validation of text messages | 1 KB of multi-byte text 4.3 µs → 0.35 µs (−84…−92%), ASCII −33…−63% | Cyrillic 1 KB text echo +57% msg/s, −45% user CPU; ASCII unchanged |
| 2 | parser fast path for whole small frames | small frames −20…−27% parser time | within noise |
| 3 | `ws.send(string)` without NativeString for short strings | ASCII −7…−34%, Latin-1 −14…−18%, two-byte −3…−8% per call | within noise (−3% user CPU) |
| 4 | vectorizable unmasking for large and split frames | 64 KB frames −15…−23% parser time | 64 KB binary echo +6.7% msg/s, −20% user CPU |

Passes: 1 kept (1), 2 dropped (per-message V8 allocations), 3 kept (2), 4 kept (3), 5 kept (4).

The combined C++ tree (see "As combined") contains 1, 2 and 4, the changes to `WebSocketProtocol.h`; 3 is a
change of the addon (`src/WebSocketWrapper.h`) and is not part of it.

## Machine and method

- Intel Xeon E5-2696 v3 (Haswell, 18 cores / 36 threads, AVX2, no SHA-NI), Linux 6.12, g++ 14.2,
  Node 26.15. The machine is shared and loaded (load average 50–60 during the runs), so the spread
  between rounds is wide; every comparison below is interleaved A/B inside one reserved pair of cores,
  and a result is only called a win when it is outside that spread.
- **Micro-benchmark**: a standalone C++ program that links the base header and the new header side by
  side (same translation unit compiled twice, `-DuWS=uWS_base` / `-DuWS=uWS_next`,
  `g++ -O3 -march=x86-64-v3 -std=c++20`). It drives `WebSocketProtocol<true, Impl>::consume` with an
  `Impl` that mirrors `WebSocketContext::handleFragment` (fragment buffer, UTF-8 check of text, a
  non-inlined message handler that reads the payload), on pre-built streams of masked frames. Every
  read is first copied into a scratch buffer, like the socket layer delivers it. Round 0 is a warm-up,
  the sides alternate order every round, the checksum of both sides has to match.
- **End to end**: `node echo.js` (`message: (ws, m, isBinary) => ws.send(m, isBinary)`) pinned to one
  core, an epoll load generator in C pinned to another: 16 connections, each sending 64 masked frames in
  one write and the next batch when the whole echo is back, so the server never idles. Base addon and
  new addon alternate, 3 s per run, the first quarter of a run is warm-up. Reported: messages/s seen by
  the client and user CPU ns per message of the server process (`process.cpuUsage()` over the measured
  window / messages handled).
- **Correctness**: `runtests all` before and after (identical result lines), plus a differential
  fuzzer that runs base and new parser on the same input and compares every event (message bytes,
  opcode, close reason, ping/pong, final parser state).

## 1. UTF-8 validation of text messages with a SIMD lookup validator

**What changed** — `uWebSockets/src/WebSocketProtocol.h`, `protocol::isValidUtf8` (new branch
`#elif defined(__AVX2__) && !defined(UWS_NO_SIMD)`, helpers `utf8CheckBlock` and `isValidUtf8Blocks`). The
scalar validator is untouched and is still what arm64, any x64 build without AVX2 and any build with
`-DUWS_NO_SIMD` (the one switch for all vector code of the combined tree) compile.

**How it works**

- ASCII is skipped 32 bytes per step with two 128-bit loads, an OR and a `movemask`; the last
  0–31 bytes are covered by two loads that overlap. Text that is all ASCII returns from here.
- From the first block that has a byte ≥ 0x80 on, the text goes through the lookup algorithm of
  Keiser and Lemire ("Validating UTF-8 In Less Than One Instruction Per Byte"), 32 bytes per step:
  three `pshufb` table lookups (high nibble and low nibble of the previous byte, high nibble of the
  current byte) classify each pair of adjacent bytes into the error classes too short, too long,
  overlong 2/3/4-byte, surrogate, above U+10FFFF, and a saturating subtraction marks where the 3rd
  and 4th byte of a character must be continuations. The errors of all blocks are OR-ed and tested
  once at the end. A final partial block is copied into a zero-padded block, which turns a character
  cut off by the end of the text into a "too short" error; a text that ends exactly on a block is
  checked for an unfinished last character with one more saturating subtraction.

**Why it is faster** — the scalar validator takes one to four data-dependent branches per character
and re-tests 16 bytes for ASCII after every multi-byte character; on text with multi-byte
characters that is 2–5 ns per byte here (mispredictions on the lead-byte class). The lookup version
has no branch that depends on the characters, only one "is this block ASCII" branch per 32 bytes,
and costs about 12 instructions per 32 bytes. The ASCII part got faster as well because short texts
no longer fall into the byte loop for their last `length % 16` bytes. The ASCII skip deliberately
uses 128-bit registers only: an all-ASCII message never executes a 256-bit instruction it did not
execute before (a first version that scanned ASCII with 256-bit loads measured +8–10% user CPU on
the ASCII echo, inside the spread but in both of two runs, so it was not kept).

**Micro-benchmark** — validator alone, 64 different strings per size at varying alignment,
ns per call, 15 rounds:

| input | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| ASCII 8 B | 21.7 [15.8–27.7] | 10.9 [5.1–11.5] | −50% |
| ASCII 20 B | 17.5 [13.7–25.6] | 11.7 [4.1–20.5] | −33% (ranges overlap) |
| ASCII 125 B | 21.5 [18.1–56.8] | 8.0 [7.6–39.9] | −63% (ranges overlap) |
| ASCII 1 KB | 79.9 [77.1–291.8] | 44.8 [44.3–259.1] | −44% (ranges overlap) |
| ASCII 64 KB | 4075 [4045–19827] | 3997 [2765–20996] | noise |
| mostly ASCII, 5% multi-byte, 125 B | 122.8 [121.0–152.0] | 57.1 [56.4–60.6] | −54% |
| mostly ASCII, 5% multi-byte, 1 KB | 2371 [2120–2558] | 338 [123–555] | −86% |
| mostly ASCII, 5% multi-byte, 64 KB | 173603 [162030–193608] | 28880 [12323–33006] | −83% |
| Cyrillic 125 B | 518.6 [476.2–681.8] | 57.6 [30.5–103.0] | −89% |
| Cyrillic 1 KB | 4271 [3894–6437] | 350 [138–575] | −92% |
| CJK 1 KB | 2183 [1993–3778] | 351 [139–434] | −84% |
| emoji mixed with ASCII 1 KB | 4248 [3971–4678] | 359 [139–572] | −92% |

Whole parser (`consume` → unmask → validate → handler), ns per message, 11 rounds:

| stream | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| text 20 B ASCII, pipelined | 58.7 [47.8–71.2] | 60.2 [47.7–66.3] | noise |
| text 125 B ASCII, pipelined | 130.8 [111.1–222.1] | 115.8 [96.5–306.0] | noise |
| text 125 B mostly ASCII | 484.5 [465.1–516.1] | 161.8 [140.9–189.4] | −67% |
| text 1 KB ASCII, pipelined | 410.7 [370.0–486.9] | 338.1 [285.7–405.8] | −18% (ranges overlap) |
| text 1 KB mostly ASCII | 3165 [2981–4826] | 678 [570–1349] | −79% |
| text 1 KB Cyrillic | 4897 [4557–5461] | 545 [300–668] | −89% |
| text 1 KB CJK | 2810 [2633–4803] | 504 [235–631] | −82% |
| text 1 KB emoji mix | 4791 [4154–6189] | 582 [234–1115] | −88% |

**End to end** — text echo of 1 KB messages, 16 connections × 64 pipelined frames, 10 rounds:

| payload | metric | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- | --- |
| Cyrillic 1 KB | msg/s | 33424 [28714–37372] | 52405 [42308–56517] | **+57%** |
| Cyrillic 1 KB | user ns/msg | 3239 [2707–3526] | 1775 [1337–2249] | **−45%** |
| mixed (Latin, Cyrillic, CJK, emoji) 1 KB | msg/s | 43649 [37037–48622] | 52808 [41033–57770] | +21% (ranges overlap) |
| mixed 1 KB | user ns/msg | 2342 [2094–2552] | 1676 [1309–1967] | **−28%** |
| ASCII 1 KB | msg/s | 52192 [42893–59383] | 54326 [46541–57508] | within noise |
| ASCII 1 KB | user ns/msg | 1710 [1411–2663] | 1695 [1416–1964] | within noise |

(The absolute rates of this run are low because the differential fuzzer was running on other cores
at the same time; an earlier run on a quieter machine, with the first version of the validator, gave
120495 → 176470 msg/s on Cyrillic, +46%.) ASCII-only traffic is unchanged end to end: the win is for
text that contains multi-byte characters.

Reproduce:

```sh
# micro: side.cpp includes WebSocketProtocol.h and exports run()/utf8(); built once per header
g++ -O3 -march=x86-64-v3 -std=c++20 -DSIDE=base -DuWS=uWS_base -I <base>/uWebSockets/src -c side.cpp -o base.o
g++ -O3 -march=x86-64-v3 -std=c++20 -DSIDE=next -DuWS=uWS_next -I uWebSockets/src -c side.cpp -o next.o
# timing loop per side and round, round 0 dropped, sides alternate:
#   for (j < 64) ok += utf8(strings[j].data() + (j % 8), n);     -> ns per call
# end to end, base and new alternating:
taskset -c $A node echo.js <dist> 21501 &
taskset -c $B ./wsload 21501 16 64 cyr1k.txt 1 3     # port, connections, depth, payload, opcode, seconds
```

**Correctness** — the new validator returns the same verdict as the scalar one on:

- every 1-, 2- and 3-byte sequence (256 + 65,536 + 16,777,216), each placed at several positions
  relative to the 32-byte blocks (alone, after 30/31/61 ASCII bytes, with and without an ASCII tail);
- every 4-byte sequence, 4,294,967,296 inputs, at four positions (alone; after 12, 29 and 30 ASCII
  bytes, i.e. inside a block, across a block boundary, and in the padded tail): 17.2 billion
  comparisons, 0 mismatches;
- 80,000,000 random strings of 0–66,000 bytes (ASCII, boundary code points, random code points,
  mixed, raw random bytes; half of them mutated with truncations, bit flips and bytes such as
  C0/C1/ED/F4/F5/FF) at random alignment: 0 mismatches; 1,500,000 more under ASan + UBSan, clean;
- as part of the parser: 240,000 random frame streams (12 GB; valid, malformed and truncated frames,
  random split points from 1 byte up to 512 KB reads, compression bit, small `maxPayloadLength`,
  close from inside the handler), every event equal; 12,000 more streams under ASan + UBSan with the
  exact padding the socket layer guarantees, clean.
- `runtests all`: same three lines as before the change.

## 2. Fast path for whole small frames in the parser, word-wise unmasking of short frames

**What changed** — `uWebSockets/src/WebSocketProtocol.h`: `WebSocketProtocol::consume` (new block at
the top of the frame loop, server side only) and `unmaskImpreciseCopyMask` (the short-header branch).

**How it works**

- `consume` first tests for the frame almost every message is: first byte exactly `0x81` or `0x82`
  (FIN, no reserved bits, text or binary), a 7-bit length below 126, the whole frame inside the
  bytes at hand, and no fragmented message under way (`opStack == -1 && lastFin`). Such a frame has
  nothing left to validate in its header, so the chain of reserved-bit, opcode and control-frame
  checks is skipped, and so is the opcode stack: the general path pushes the opcode, stores
  `lastFin`, pops again and clears `spillLength`, four read-modify-write cycles on the same bit-field
  byte that end where they started. The fast path writes `opCode[0]` (as the general path would
  leave it) and clears `spillLength` only when it is set. `maxPayloadLength` is still checked, the
  payload is unmasked by the same routine and handed to the same `handleFragment`. On the two exits
  that end parsing (too big, handler closed the socket) the state is written exactly as the general
  path leaves it. Every other frame (fragments, continuation, control, compressed, 16/64-bit
  lengths, incomplete, anything invalid) falls through to the unchanged code.
- Unmasking a short-header frame moves the payload down by the 6 header bytes while XOR-ing it,
  4 bytes per step. It now takes 8 bytes per step for `length / 8` words and leaves only the last
  0–7 bytes to the 4-byte loop. The split is chosen so the bytes read and the bytes written are the
  same set as before (a plain 8-byte loop would write up to 2 bytes into the next frame's header).

**Why it is faster** — per small frame the general path executes about ten data-dependent compares
and a serial chain of store-then-load on one byte of state (each bit-field write has to wait for
the previous store to forward, ~5 cycles a link). The fast path is two compares on the header, one
on the state and no store to the bit-field. For a 125-byte payload the unmask loop goes from 32 to
17 iterations.

**Micro-benchmark** — whole parser, ns per message, against the state after optimization 1 (so
only this change is measured), 31 rounds. The machine showed two states during the run (a neighbour
on the sibling hyper-thread); min–max therefore overlap while median, minimum and the p10–p90 band
all move together:

| stream | before median [min–max] (p10–p90) | after median [min–max] (p10–p90) | delta |
| --- | --- | --- | --- |
| binary 20 B, pipelined | 23.69 [22.76–36.29] (22.87–34.00) | 17.85 [17.12–32.99] (17.16–30.91) | −25% |
| text 20 B ASCII, pipelined | 26.62 [25.56–38.29] (25.65–34.08) | 21.41 [20.47–36.52] (20.51–31.80) | −20% |
| text 125 B ASCII, pipelined | 45.73 [44.97–95.09] (45.08–73.91) | 33.30 [32.67–61.28] (32.71–59.59) | −27% |
| text 125 B mostly ASCII, pipelined | 68.76 [68.10–96.15] (68.21–76.69) | 57.65 [56.67–63.40] (56.97–60.87) | −16% (ranges do not overlap) |
| text 20 B ASCII, one frame per read | 38.14 [37.92–40.49] (37.96–38.85) | 36.36 [36.07–41.29] (36.20–37.01) | −5% |
| binary 1 KB, pipelined (not on the fast path) | 107.34 [106.31–150.35] | 107.25 [106.77–149.36] | unchanged |
| text 1 KB ASCII, pipelined (not on the fast path) | 131.95 [130.80–200.02] | 133.13 [130.75–199.79] | unchanged |

An earlier quiet run against the untouched base gave binary 20 B 23.83 [23.48–29.60] →
16.26 [15.95–17.68] with the fast path alone (ranges do not overlap).

**End to end** — echo of small messages, 16 connections × 64 pipelined frames, 10 rounds, untouched
base against the tree with optimizations 1 and 2:

| payload | metric | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- | --- |
| binary 20 B | msg/s | 912297 [664849–973887] | 906932 [730926–942416] | within noise |
| binary 20 B | user ns/msg | 969 [890–1233] | 959 [884–1113] | within noise |
| text 125 B ASCII | msg/s | 773654 [653172–874184] | 769074 [705526–901584] | within noise |
| text 125 B ASCII | user ns/msg | 1063 [948–1238] | 1087 [898–1177] | within noise |

**The end-to-end effect is within noise**, and it has to be: the parser's share of a small echoed
message is about 20 ns of roughly 950 ns of user CPU, the rest is V8 and Node (see "Tried and
rejected"). The change is kept for what it is: 6–12 ns less per small message in the parser, which
is a quarter of the parser's own cost and matters to the C++ library used without a JS callback.

**Correctness** — differential fuzz of the untouched base parser against the new one, comparing
every event and, after every read, the whole parser state (`wantsHead`, `spillLength`, `opStack`,
`lastFin`, both `opCode` slots, `remainingBytes`, `mask`, the spilled bytes): 360,000 random frame
streams (10.6 GB, 1.9 million delivered messages, 235,000 streams ending in a protocol error, an
invalid text, a too big message, a close frame or a close from inside the handler). Half of the
streams are long runs of small frames (up to 400 frames of 0–130 bytes, mixing whole messages,
fragments, control frames and corrupted headers), the others mix lengths up to 1.3 MB; reads are
split at random from 1 byte to 512 KB; one stream in eight runs with a small `maxPayloadLength`.
0 mismatches. 12,000 more streams under ASan + UBSan, with each read in its own allocation that has
exactly the padding the socket layer provides: clean. `runtests all`: same three lines as before.

## 3. `ws.send(string)`: short strings are read without NativeString

(Not in the combined C++ tree: this is a change of the addon, outside the submodule.)

**What changed** — `src/WebSocketWrapper.h`: new `sendShortString`, called from
`uWS_WebSocket_send` when the message is a string. Buffers, long strings and every other method
still go through `NativeString`.

**How it works** — the string is written into a 4 KB buffer on the stack and sent from there:

- a one-byte string (V8's Latin-1 representation, which is what `JSON.stringify` and most string
  building produce for Western text) of up to 4096 characters is copied out with
  `String::WriteOneByteV2` (`WriteOneByte` before V8 14). If no byte is above 127, tested 8 bytes at
  a time, those bytes already are the UTF-8. Otherwise the bytes above 127 are counted and widened
  to two bytes each (`0xC0 | c >> 6`, `0x80 | c & 0x3F`) in place, from the end of the buffer
  backwards; if the result would not fit, the string is left to `NativeString`;
- any other string of up to 1365 UTF-16 units (three bytes each at most, so it always fits) is
  encoded by `WriteUtf8V2` / `WriteUtf8` with the same flags `NativeString` uses;
- longer strings return to the old path.

**Why it is faster** — for a one-byte string `WriteUtf8` is a transcoder that has to look at every
character and track how many it processed; `WriteOneByte` is a `memcpy` out of the string, and the
ASCII test on the copy is one OR per 8 bytes. A Latin-1 string with accents was the worst case of
the old path: `NativeString` sizes its first attempt for one byte per character, the write stops
short, and the string is measured and encoded a second time; here it is copied once and widened.
All strings also skip `NativeString`'s thread-local pool, which in an addon is a call into the
dynamic linker per access.

**Micro-benchmark** — ns per `ws.send()` call from JS, measured on a socket whose backpressure is
over `maxBackpressure`, so `send` returns right after reading its arguments and nothing is
formatted or written: this isolates the cost of getting the arguments into native code.
`sendmicro.js`: 400,000 calls per case after 200,000 warm-up calls, median of 5 repetitions per
process, base and new process alternating, 7 rounds. (The machine was in its slower state for this
run; a run in the faster state gave the same ratios at half the absolute times, e.g. ASCII 20:
102.4 [94.8–103.5] → 62.0 [61.7–68.2].)

| argument | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| ASCII string, 20 chars | 194.6 [187.5–201.9] | 128.9 [122.7–141.7] | **−34%** |
| ASCII string, 20 chars, `ws.send(s)` | 192.2 [187.0–202.1] | 129.0 [122.5–139.4] | **−33%** |
| ASCII string, 200 chars | 173.4 [168.7–176.2] | 136.9 [127.8–160.5] | **−21%** |
| ASCII string, 1000 chars | 223.2 [221.1–239.7] | 195.6 [185.6–210.2] | **−12%** |
| ASCII string, 4000 chars | 406.5 [400.7–426.8] | 378.8 [377.1–390.2] | **−7%** |
| Latin-1 with accents, 20 chars | 197.0 [186.2–200.7] | 195.6 [188.9–198.8] | within noise |
| Latin-1 with accents (French text), 200 chars | 715.1 [698.4–725.2] | 600.8 [591.8–619.7] | **−16%** |
| Latin-1 with accents (French text), 1000 chars | 2836.5 [2813.2–3021.3] | 2332.5 [2310.0–2506.1] | **−18%** |
| Latin-1, every char above 127, 1000 chars | 4170.8 [4136.6–4319.5] | 3575.3 [3570.1–3711.1] | **−14%** |
| two-byte string (Cyrillic), 20 chars | 254.4 [247.2–261.8] | 233.4 [230.0–240.7] | **−8%** |
| two-byte string (Cyrillic), 200 chars | 1376.0 [1370.3–1405.5] | 1339.5 [1327.5–1373.0] | −3% (ranges touch) |
| `ArrayBuffer`, 20 bytes | 100.4 [98.1–107.9] | 104.4 [102.5–109.9] | +4% (inside the spread) |
| `Uint8Array`, 20 bytes | 119.9 [118.7–131.5] | 122.0 [121.4–131.4] | +2% (inside the spread) |

The buffer rows are inside the spread, but they came out 2–4% (1–3 ns) slower in every build of
this change, so read them as a real, small cost of the added "is it a string" test on the buffer
path.

**End to end** — the server answers every message with a constant 125-character ASCII string
(`ws.send(reply, false)`), 16 connections × 64 pipelined frames, 12 rounds, untouched base against
the tree with optimizations 1–3:

| metric | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| msg/s | 398930 [382148–420112] | 414162 [364322–437808] | +3.8%, **within noise** |
| user ns/msg | 1008 [888–1145] | 976 [851–1092] | −3.2%, **within noise** |

The direction and size match the micro-benchmark (about 30 ns less out of 1000 per message), but the
spread between rounds is larger than that: end to end this is not a measured win.

Reproduce: `node sendmicro.js <dist> <port>` — opens one WebSocket to itself over `net`, the client
stops reading, the handler sends 32 MB once to pass `maxBackpressure: 1024`, then times
`for (i < N) acc += ws.send(arg, ...)` per argument kind and checks that every call returned 2
(dropped).

**Correctness** — `sendcheck.js`: the handler sends generated strings, a raw `net` client parses
the frames and compares each payload with the expected UTF-8 (lone surrogates as the addon wrote
them then, 3 bytes; since the fix in `portability.md` it sends U+FFFD, `EF BF BD`, as `Buffer.from`
writes it, and a two-byte reply on Node 26 measured 8784 → 9025 ns of server CPU per message, inside
the spread of the rounds). 900,000 strings per addon (6 seeds × 150,000): ASCII, ASCII with control
characters and NUL, Latin-1 over all 256 code points, mostly-ASCII with accents, all-high Latin-1,
two-byte strings with and without lone surrogates; lengths 0–5000 with the edges 2047/2048/2049 and
4094–4097 (where widening stops fitting); flat, concatenated (cons) and sliced strings; called as
`send(s)`, `send(s, false)` and `send(s, false, false)`. All payloads as expected, and the SHA-1 of
everything on the wire is identical between the base addon and the new one for every seed.
`runtests all`: same three lines as before. The addon source also compiles against the Node 22 and
Node 24 headers (`WriteOneByte` / `WriteUtf8` branch).

## 4. Unmasking loops the compiler could not vectorize: large frames and messages split over reads

**What changed** — `uWebSockets/src/WebSocketProtocol.h`: `unmaskInplace` (used by
`consumeContinuation` for every read that continues a frame) and `unmaskImprecise8` for the long
header (`DESTINATION == 14`, a whole frame of 64 KB or more inside one read).

**How it works**

- `unmaskInplace` was a loop of four single-byte XORs through `char *`. A `char` store may alias
  anything, the 4-byte mask included, so the compiler had to reload the mask after every store and
  emitted exactly that: one byte at a time. It now XORs 8-byte words (the mask repeated twice, read
  once into a local) while at least 8 bytes are left and keeps the old loop for the rest. Callers
  pass ranges that are multiples of 4, so the same bytes are written, up to the same last byte.
- `unmaskImprecise8<14>` moves a long-header frame down by 14 bytes while unmasking, one 8-byte word
  per step. Source and destination overlap at a distance of 14 bytes, which is not a multiple of the
  word, and g++ does not vectorize that loop (it does vectorize the 8-byte distance of the medium
  header, which is why only this one changed). The loop now reads four words into locals, XORs
  them and stores four words: the 32 bytes are read before any of them is overwritten, exactly as in
  the word-by-word order, and the compiler turns the block into one 256-bit load, XOR and store. The
  word count is unchanged, the last 0–3 words go through the old loop.

**Why it is faster** — both loops went from scalar (1 byte or 8 bytes per iteration, each iteration
a load, XOR and store) to 32 bytes per vector operation; for the continuation loop also the reload
of the mask from memory in every iteration is gone.

**Micro-benchmark** — whole parser on binary and text messages of 64 KB, ns per message, against
the state after optimization 3, 21 rounds (a quiet run; ranges do not overlap):

| stream | before median [min–max] | after median [min–max] | delta |
| --- | --- | --- | --- |
| binary 64 KB, split over 16 KB reads | 12961.9 [12866.8–13200.3] | 10837.8 [10720.1–10912.7] | **−16%** |
| binary 64 KB, split over 1460 B reads | 13396.5 [13376.5–13626.8] | 10282.7 [10265.6–10400.7] | **−23%** |
| text 64 KB ASCII, split over 16 KB reads | 13513.7 [13501.1–13591.5] | 11436.6 [11419.8–11468.8] | **−15%** |
| binary 64 KB, whole frames in 512 KB reads | 11351.9 [11344.5–11370.2] | 9533.5 [9523.7–9556.9] | **−16%** |
| binary 4 MB, split over 512 KB reads (`unmaskAll`, untouched) | 1558495 [1555594–1572553] | 1556885 [1552711–1564259] | unchanged |

Each of these numbers includes copying every read into the scratch buffer (and, for split
messages, into the fragment buffer), which the change does not touch. Frames below 64 KB that are
complete in one read are unchanged (binary 1 KB 106.0 → 106.1, 16 KB 958.1 → 955.6, 20 B 17.11 →
17.14 ns).

**End to end** — binary echo, untouched base against the final tree, 12 rounds:

| workload | metric | base median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- | --- |
| 64 KB messages, 16 connections × 4 pipelined | msg/s | 28692 [28375–29424] | 30628 [29799–31191] | **+6.7%** |
| 64 KB messages, 16 connections × 4 pipelined | user ns/msg | 9582 [8363–10488] | 7618 [6339–7785] | **−20.5%** |
| 200 KB messages, 16 connections × 2 pipelined | msg/s | 4762 [4640–4908] | 5140 [4943–5219] | **+7.9%** |
| 200 KB messages, 16 connections × 2 pipelined | user ns/msg | 21204 [9200–28888] | 14633 [10985–17177] | −31% (ranges overlap) |
| 200 KB messages written 4 KB at a time, 4 connections | msg/s | 3959 [3855–3987] | 3960 [3938–3975] | within noise |
| 200 KB messages written 4 KB at a time, 4 connections | user ns/msg | 67650 [63307–78318] | 67068 [58729–74393] | within noise |

Pipelined large messages arrive as whole long-header frames inside big reads, which is the second
loop: that is the measured end-to-end win. When the same message arrives in many small reads (the
first loop), the server's time is dominated by the per-read cost (about 50 reads of 4 KB per
message, each a poll, a `recv` and a pass through libuv), and the 2–3 µs saved per message stay
inside the spread; four runs of that kind gave −0.8% to −4% user CPU, never positive, never
outside the noise.

Reproduce: the micro-benchmark of section "Machine and method" with streams of 64 KB frames fed in
reads of 1460, 16384 and 524288 bytes; end to end
`./wsload <port> 16 4 bin64k.bin 2 3` against `node echo.js <dist> <port>`, and
`WS_CHUNK=4096 ./wsload <port> 4 1 bin200k.bin 2 3` for the small reads.

**Correctness** — differential fuzz of the untouched base parser against the final one (events and
full parser state after every read, as for optimization 2): 360,000 streams (10.5 GB, 1.9 million
messages), read sizes from 1 byte to 512 KB including reads of exactly 512 KB and frames of
64 KB–1.3 MB both whole and split, 0 mismatches; 12,000 streams under ASan + UBSan with exact
padding, clean (the continuation loop is allowed to touch up to 4 bytes past the read, as before,
and touches the same ones). `runtests all`: same three lines as before.

## Benchmark code

The harness files were scratch and are not part of the change; these are their essential parts.

Micro-benchmark, one side (`side.cpp`, compiled once per header with `-DSIDE=base -DuWS=uWS_base`
and `-DSIDE=next -DuWS=uWS_next` so both parsers link into one program):

```cpp
#include "WebSocketProtocol.h"
struct Sock {                       // stands in for the socket: WebSocketState first, as in WebSocketData
    uWS::WebSocketState<true> st;
    std::string fragmentBuffer; unsigned controlTipLength = 0;
    uint64_t maxPayloadLength = 16 << 20, sum = 0, messages = 0; bool closed = false;
};
struct Impl {                       // same decisions as WebSocketContext::handleFragment, without inflate
    static bool setCompressed(uWS::WebSocketState<true> *, void *) { return false; }
    static void forceClose(uWS::WebSocketState<true> *, void *s, std::string_view = {}) { ((Sock *) s)->closed = true; }
    static bool refusePayloadLength(uint64_t n, uWS::WebSocketState<true> *, void *s) { return ((Sock *) s)->maxPayloadLength < n; }
    __attribute__((noinline)) static void onMessage(Sock *k, const char *d, size_t n, int op) {
        k->messages++;              // the result is consumed: length and three payload bytes
        k->sum += n + (n ? (unsigned char) d[0] + (unsigned char) d[n - 1] + (unsigned char) d[n / 2] : 0) + op;
    }
    static bool handleFragment(char *data, size_t length, unsigned remainingBytes, int opCode, bool fin, uWS::WebSocketState<true> *w, void *s) {
        Sock *k = (Sock *) s;       // data frames only shown; control frames as in WebSocketContext
        if (!remainingBytes && fin && !k->fragmentBuffer.length()) {
            if (opCode == 1 && !uWS::protocol::isValidUtf8((unsigned char *) data, length)) { forceClose(w, s); return true; }
            onMessage(k, data, length, opCode);
        } else {
            if (!k->fragmentBuffer.length()) k->fragmentBuffer.reserve(length + remainingBytes);
            k->fragmentBuffer.append(data, length);
            if (!remainingBytes && fin) {
                if (opCode == 1 && !uWS::protocol::isValidUtf8((unsigned char *) k->fragmentBuffer.data(), k->fragmentBuffer.length())) { forceClose(w, s); return true; }
                onMessage(k, k->fragmentBuffer.data(), k->fragmentBuffer.length(), opCode);
                k->fragmentBuffer.clear();
            }
        }
        return k->closed;
    }
};
// one pass over a stream of masked frames, read by read; scratch has 32 bytes of padding on both sides
uint64_t run(const char *stream, size_t length, unsigned chunk, char *scratch) {
    Sock k;
    for (size_t off = 0; off < length && !k.closed; ) {
        size_t n = std::min<size_t>(chunk, length - off);
        memcpy(scratch + 32, stream + off, n);
        uWS::WebSocketProtocol<true, Impl>::consume(scratch + 32, (unsigned) n, &k.st, &k);
        off += n;
    }
    return k.sum;
}
```

Driver (`bench.cpp`): streams of 1–8 MB of frames with random masks (payload kinds: JSON-like ASCII,
ASCII with 5% multi-byte characters, Cyrillic words, CJK, emoji mixed with ASCII, random bytes),
then per workload

```cpp
for (int r = 0; r < rounds + 1; r++)            // round 0 is the warm-up
    for (int k = 0; k < 2; k++) {
        int side = (r + k) & 1;                 // the sides swap order every round
        double t0 = now(); uint64_t s = 0;
        for (int i = 0; i < iters; i++) s += fns[side](stream, length, chunk, scratch);   // ~40 ms
        if (r) t[side].push_back((now() - t0) / (iters * messages));
        sums[side] = s;
    }
if (sums[0] != sums[1]) fail();                 // both sides delivered the same messages
```

run as `taskset -c <core> ./bench 21` inside one reserved pair of cores.

End to end, server (`echo.js <dist> <port> [mode]`):

```js
const uWS = require(require('path').resolve(process.argv[2]));
let msgs = 0, start = null, reply = null;
const mode = process.argv[4] || 'echo';
uWS.App().ws('/*', {
  maxPayloadLength: 64 * 1024 * 1024, maxBackpressure: 256 * 1024 * 1024, idleTimeout: 0,
  message: mode === 'str' ? (ws, m) => { msgs++; ws.send(reply || (reply = Buffer.from(m).toString('latin1')), false); }
    : (ws, m, isBinary) => { msgs++; ws.send(m, isBinary); },
}).listen('127.0.0.1', +process.argv[3], () => console.error('listening'));
process.on('SIGUSR2', () => { start = { cpu: process.cpuUsage(), msgs }; });   // end of warm-up
process.on('SIGINT', () => {
  const cpu = process.cpuUsage(start.cpu), n = msgs - start.msgs;
  console.log(JSON.stringify({ msgs: n, userNsPerMsg: cpu.user * 1000 / n }));
  process.exit(0);
});
```

Client (`wsload <port> <connections> <depth> <payload file> <opcode> <seconds>`, C, epoll, one
thread): upgrades every connection, builds one batch of `depth` masked frames of the payload,
writes it with a single `send`, counts echoed bytes and writes the next batch when
`depth × (header + payload)` bytes are back; prints messages per second over the last three
quarters of the run. `WS_CHUNK=n` limits every `send` to n bytes. One comparison is

```sh
for round in 0..R:   # round 0 dropped; base first on even rounds, new first on odd rounds
  taskset -c $BENCH_SERVER_CPU node echo.js <base dist | new dist> $port &
  (sleep 0.75; kill -USR2 $server) &
  taskset -c $BENCH_CLIENT_CPU ./wsload $port 16 64 payload 1 3
  kill -INT $server
```

`ws.send` boundary (`sendmicro.js <dist> <port>`):

```js
const N = 4e5, small = new Uint8Array(20).buffer, str = 'hello world, how are';
function run(ws, f) {
  let acc = 0;
  for (let i = 0; i < 2e5; i++) acc += f(ws);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < N; i++) acc += f(ws);
  const ns = Number(process.hrtime.bigint() - t0) / N;
  if (acc !== 2 * (N + 2e5)) throw new Error('not dropped');   // every call returned 2
  return ns;
}
uWS.App().ws('/*', { maxBackpressure: 1024, message: (ws) => {
  ws.send(new Uint8Array(32 * 1024 * 1024), true);   // the client has stopped reading
  // 5 repetitions of each case, the median is reported
  run(ws, (ws) => ws.send(small, true)); run(ws, (ws) => ws.send(str, false)); /* ... */
} }).listen('127.0.0.1', port, () => { /* net.connect, upgrade, send one frame, socket.pause() */ });
```

## Tried and rejected

- **Word-wise unmasking of continuation reads, first attempt** (pass 1): measured on a busy
  machine, 64 KB binary messages split over 16 KB reads 39352 [33458–46077] → 40751 [28997–43140]
  ns/msg, split over 1460-byte reads 52873 [45344–56720] → 48360 [34128–60436]: inside the spread,
  so it was reverted then. Measured again in pass 5 on a quiet machine the same change is outside
  the spread (12962 [12867–13200] → 10838 [10720–10913]) and is kept as optimization 4.
- **Blocked unmasking for the medium header too** (pass 5): frames of 126–65535 bytes already
  vectorize with g++ (destination 8 bytes back): 1 KB 106.6 → 110.2, 4 KB 262.1 → 263.7,
  16 KB 930.7 → 928.1 ns. Limited to the long header.
- **256-bit ASCII scan in the UTF-8 validator** (first version, pass 1): fastest in the
  micro-benchmark, but the ASCII echo measured 1647 → 1787 and 1408 → 1551 user ns/msg (+8–10%,
  inside the spread, both runs in the same direction). Replaced by the 128-bit ASCII skip above,
  which measures 1710 → 1695.
- **128-bit (SSSE3) version of the lookup validator**: 430–500 ns for 1 KB of multi-byte text
  against 140–350 ns with AVX2, and slower than base on ASCII without an extra fast path
  (20 B: 17.7 → 30.2 ns). Not kept; the release build targets x86-64-v3.
- **Dropped pass: per-message V8 allocations on the way into JS** (`behavior.message` in
  `src/AppWrapper.h`; pass 2, no change kept). Measured by switching parts of the handler off in a
  throw-away build, 20-byte text frames flooding a handler that does not reply, user ns per message,
  7 rounds each: as is 870 [739–…]; without creating the `ArrayBuffer` (passing `undefined`) 408;
  with `f->Call` instead of `node::MakeCallback` 589; creating the `ArrayBuffer` but not passing or
  detaching it 844. So one message costs about 430 ns for the `ArrayBuffer` and 280 ns for
  `MakeCallback`, out of 870. Splitting the first: `NewBackingStore` alone 478, plus the
  `shared_ptr` 396 (both equal to "no ArrayBuffer" within the spread), `ArrayBuffer::New` on a
  backing store made once and reused 671, `ArrayBuffer::New(isolate, length)` 783. The cost is
  inside `ArrayBuffer::New` itself (the JS object, its `ArrayBufferExtension` and the sweeper), not
  in anything the addon allocates, and a detached `ArrayBuffer` cannot be attached again, so there
  is nothing to reuse. `MakeCallback` is what runs `process.nextTick` and promise reactions after
  each message; calling without it would change ordering, so it stays. Nothing kept.
- **Inline boolean arguments in `ws.send`** (pass 4): `IsTrue() || (!IsFalse() && !IsUndefined() &&
  BooleanValue())` to skip the call into V8. `Value::IsTrue`/`IsFalse` are only inline in builds
  with static roots (pointer compression), which Node is not, so this made up to three calls out of
  one: `ArrayBuffer` send 51.1 [49.9–54.3] → 61.2 [59.9–62.5] ns. A version that only short-cuts
  `undefined` (`!IsUndefined() && BooleanValue()`) measured `Uint8Array` send 60.7 [59.6–61.7] →
  69.2 [65.8–70.1]. Both removed.
- **One `ws->send` call site for both string paths** (constructing `NativeString` on `undefined`
  when the short path had read the string): string send 74.4 [73.4–99.3] against 64.3 [63.5–80.4]
  for the version with its own call. Not kept. Forcing the short path out of line
  (`[[gnu::noinline]]`) changed nothing (buffers 53.3 vs 55.5, strings 64.7 vs 65.2) and was removed.
- **ASCII-only short path** (first version of optimization 3): a Latin-1 string with one accent
  paid for both paths, 103.8 [96.9–199.5] → 140.7 [138.3–145.1] ns, and a two-byte string for an
  extra `IsOneByte` call, 124.6 → 136.8. Replaced by widening in place and by encoding short
  two-byte strings in the same function. Counting the wide bytes with a byte loop on every string
  made long ASCII strings 5× slower (4000 chars: 416.7 → 2159.5 ns, the loop did not vectorize);
  the count now only runs after the 8-byte ASCII test found a high bit.

## As combined

The combined C++ tree (`combined-cpp.md` next to this file) has optimizations 1, 2 and 4 (`WebSocketProtocol.h`)
unchanged, except that the two AVX2 gates read `defined(__AVX2__) && !defined(UWS_NO_SIMD)`: the one switch of the
combined tree also selects the scalar validator. Optimization 3 (`src/WebSocketWrapper.h`) is a change of the addon
and not part of it, so the end-to-end numbers below are without it.

**Micro**, this write-up's benchmark rebuilt for the combined tree (base and combined header in one binary,
namespaces renamed; `UTF-8` rows: the validator alone, ns per call; `ws` rows: the whole parser with an `Impl` like
`WebSocketContext::handleFragment`, every read copied first, ns per message), 11 interleaved rounds, median
[min–max]; gcc 14.2 `-O3 -march=x86-64-v3`, clang 18.1 (`zig c++`) `-O3 -mcpu=x86_64_v3`:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| UTF-8 ASCII 8 B | 10.81 [10.26–11.27] | 4.76 [4.75–5.03] | −56.0 % | 14.41 [14.39–17.34] | 5.57 [5.55–5.90] | −61.3 % |
| UTF-8 ASCII 20 B | 10.58 [9.95–10.62] | 3.68 [3.68–3.70] | −65.2 % | 12.32 [12.26–12.45] | 4.41 [4.40–4.45] | −64.2 % |
| UTF-8 ASCII 125 B | 14.75 [14.55–17.32] | 8.55 [8.41–9.19] | −42.0 % | 19.50 [19.49–19.64] | 7.72 [7.59–7.84] | −60.4 % |
| UTF-8 ASCII 1 KB | 77.54 [77.46–78.96] | 31.69 [31.49–32.12] | −59.1 % | 71.02 [69.71–71.47] | 34.40 [34.00–34.55] | −51.6 % |
| UTF-8 ASCII 64 KB | 3755 [3749–4204] | 2678 [2671–2888] | −28.7 % | 3536 [3528–4031] | 2682 [2677–3033] | −24.2 % |
| UTF-8 5% multi-byte 125 B | 55.52 [54.75–56.01] | 26.14 [26.13–26.22] | −52.9 % | 65.98 [65.73–66.57] | 27.61 [27.61–27.64] | −58.2 % |
| UTF-8 5% multi-byte 1 KB | 1126 [1125–1133] | 123.0 [122.0–123.6] | −89.1 % | 1126 [1120–1127] | 118.7 [118.4–120.2] | −89.5 % |
| UTF-8 Cyrillic 125 B | 267.0 [259.4–272.7] | 27.81 [26.88–27.89] | −89.6 % | 205.9 [204.4–218.2] | 27.75 [27.49–29.89] | −86.5 % |
| UTF-8 Cyrillic 1 KB | 1994 [1991–2016] | 143.4 [139.1–144.2] | −92.8 % | 1904 [1879–2057] | 133.0 [132.1–133.3] | −93.0 % |
| UTF-8 CJK 1 KB | 1014 [1014–1196] | 137.0 [136.6–146.6] | −86.5 % | 1135 [1130–1144] | 129.1 [128.7–129.7] | −88.6 % |
| UTF-8 emoji mix 1 KB | 1884 [1879–1886] | 140.6 [139.8–141.7] | −92.5 % | 2155 [2152–2169] | 135.2 [133.9–141.1] | −93.7 % |
| ws binary 20 B, pipelined | 19.15 [19.13–29.05] | 15.12 [15.06–24.59] | −21.0 % | 26.56 [26.25–28.00] | 18.55 [18.40–22.96] | −30.2 % |
| ws text 20 B ASCII, pipelined | 23.95 [23.91–24.21] | 20.25 [20.20–21.83] | −15.4 % | 32.78 [32.69–34.20] | 21.61 [21.54–22.26] | −34.1 % |
| ws text 125 B ASCII, pipelined | 56.29 [56.18–56.69] | 36.57 [36.51–36.64] | −35.0 % | 52.15 [51.88–53.66] | 39.08 [38.98–39.28] | −25.1 % |
| ws text 125 B 5% multi-byte, pipelined | 200.9 [200.7–203.9] | 62.52 [62.35–63.11] | −68.9 % | 193.4 [191.7–194.6] | 63.76 [62.93–64.67] | −67.0 % |
| ws text 20 B ASCII, one frame per read | 27.31 [27.29–27.49] | 24.88 [24.80–25.84] | −8.9 % | 37.61 [37.25–43.23] | 25.22 [25.17–26.51] | −32.9 % |
| ws binary 1 KB, pipelined | 151.4 [151.0–164.9] | 152.4 [152.1–159.7] | +0.6 % | 154.7 [154.4–154.9] | 154.9 [154.4–156.1] | +0.2 % |
| ws text 1 KB ASCII, pipelined | 208.8 [208.4–211.2] | 178.6 [178.0–235.8] | −14.5 % | 204.2 [203.6–207.4] | 173.7 [173.2–175.9] | −14.9 % |
| ws text 1 KB 5% multi-byte | 1286 [1285–1295] | 318.4 [316.6–327.8] | −75.2 % | 1300 [1295–1635] | 325.4 [323.9–447.9] | −75.0 % |
| ws text 1 KB Cyrillic | 2087 [2061–2181] | 281.2 [277.4–316.8] | −86.5 % | 2012 [2008–2115] | 275.3 [274.4–279.7] | −86.3 % |
| ws text 1 KB CJK | 1164 [1154–1190] | 279.1 [274.1–286.3] | −76.0 % | 1286 [1279–1314] | 274.5 [272.6–284.0] | −78.6 % |
| ws binary 64 KB, 16 KB reads | 12638 [12546–12867] | 10352 [10226–10624] | −18.1 % | 15686 [15438–15880] | 7950 [7780–8500] | −49.3 % |
| ws binary 64 KB, 1460 B reads | 13209 [13160–13368] | 10102 [10068–12007] | −23.5 % | 17034 [16949–21502] | 6753 [6673–9585] | −60.4 % |
| ws text 64 KB ASCII, 16 KB reads | 15202 [15116–15367] | 11042 [10970–11204] | −27.4 % | 17138 [16838–20997] | 8028 [7990–8154] | −53.2 % |
| ws binary 64 KB, whole frames in 512 KB reads | 11409 [11394–11471] | 9686 [9671–9771] | −15.1 % | 9672 [9609–11004] | 9753 [9603–11215] | +0.8 % |
| ws binary 4 MB, 512 KB reads | 1565986 [1560871–1578428] | 1578294 [1570275–1589286] | +0.8 % | 962391 [952499–969638] | 954803 [949275–964661] | −0.8 % |

Every row is faster or unchanged with both compilers. The one place where clang gains nothing is the long-header
loop of optimization 4 (whole 64 KB frames, +0.8 %, inside the spread; e2e below): clang already vectorized the
base's loop there (9672 ns against gcc's 11409); split frames gain more with clang than with gcc.

With `-DUWS_NO_SIMD` (the scalar validator; what arm64 compiles), same benchmark, 11 rounds:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| UTF-8 ASCII 8 B | 10.92 [10.46–11.50] | 9.01 [8.65–9.97] | −17.5 % | 14.11 [14.06–14.80] | 12.66 [12.53–13.53] | −10.3 % |
| UTF-8 ASCII 20 B | 11.38 [10.46–11.46] | 9.89 [9.41–10.22] | −13.1 % | 12.03 [11.90–14.76] | 11.01 [10.81–14.73] | −8.5 % |
| UTF-8 ASCII 125 B | 14.81 [14.54–15.23] | 14.44 [14.25–15.31] | −2.5 % | 19.16 [19.14–20.23] | 17.17 [17.09–20.95] | −10.4 % |
| UTF-8 ASCII 1 KB | 77.65 [77.57–77.97] | 77.28 [77.20–78.48] | −0.5 % | 70.84 [69.42–71.19] | 69.32 [69.20–78.61] | −2.1 % |
| UTF-8 ASCII 64 KB | 3823 [3757–4363] | 3765 [3757–6212] | −1.5 % | 3535 [3523–3896] | 3532 [3524–3662] | −0.1 % |
| UTF-8 5% multi-byte 125 B | 56.79 [55.65–70.89] | 55.13 [54.26–59.45] | −2.9 % | 65.62 [64.85–66.04] | 58.86 [58.04–59.50] | −10.3 % |
| UTF-8 5% multi-byte 1 KB | 1126 [1124–1413] | 1126 [1124–1377] | −0.0 % | 1129 [1127–1134] | 1141 [1139–1155] | +1.0 % |
| UTF-8 Cyrillic 125 B | 262.1 [250.7–269.1] | 264.6 [263.7–272.5] | +0.9 % | 199.7 [199.2–200.8] | 201.4 [200.6–206.4] | +0.9 % |
| UTF-8 Cyrillic 1 KB | 1996 [1948–2148] | 1991 [1985–2798] | −0.2 % | 1876 [1875–1877] | 1864 [1863–1867] | −0.6 % |
| UTF-8 CJK 1 KB | 1015 [1014–1049] | 1018 [1014–1035] | +0.3 % | 1132 [1131–1272] | 1131 [1131–1133] | −0.1 % |
| UTF-8 emoji mix 1 KB | 1878 [1876–1898] | 1913 [1900–1920] | +1.9 % | 2163 [2155–2169] | 2164 [2157–2177] | +0.0 % |
| ws binary 20 B, pipelined | 19.21 [19.16–21.95] | 14.74 [14.71–16.42] | −23.3 % | 26.25 [26.20–26.41] | 18.42 [18.40–22.06] | −29.8 % |
| ws text 20 B ASCII, pipelined | 24.10 [23.96–24.74] | 21.37 [21.27–23.81] | −11.3 % | 33.21 [32.82–35.07] | 23.59 [23.37–24.87] | −29.0 % |
| ws text 125 B ASCII, pipelined | 56.38 [56.25–63.80] | 43.84 [43.75–44.71] | −22.2 % | 52.48 [51.64–55.09] | 51.53 [50.68–58.53] | −1.8 % |
| ws text 125 B 5% multi-byte, pipelined | 201.0 [200.7–201.3] | 181.5 [181.3–183.7] | −9.7 % | 192.2 [191.8–206.3] | 189.8 [189.1–195.4] | −1.3 % |
| ws text 20 B ASCII, one frame per read | 27.31 [27.28–27.41] | 25.21 [25.20–27.46] | −7.7 % | 37.79 [37.21–39.49] | 28.06 [27.96–32.89] | −25.7 % |
| ws binary 1 KB, pipelined | 152.5 [151.8–196.4] | 152.6 [151.9–196.7] | +0.0 % | 154.2 [153.8–155.5] | 154.7 [154.4–155.3] | +0.3 % |
| ws text 1 KB ASCII, pipelined | 209.6 [209.0–211.9] | 210.2 [209.6–224.9] | +0.3 % | 207.3 [206.9–246.2] | 207.7 [203.6–301.3] | +0.2 % |
| ws text 1 KB 5% multi-byte | 1291 [1284–1653] | 1288 [1285–1307] | −0.3 % | 1300 [1297–1734] | 1311 [1306–1713] | +0.8 % |
| ws text 1 KB Cyrillic | 2082 [2058–2104] | 2062 [2057–2127] | −1.0 % | 2043 [2042–2052] | 2009 [2008–2018] | −1.7 % |
| ws text 1 KB CJK | 1159 [1153–1340] | 1162 [1157–2110] | +0.3 % | 1278 [1278–1281] | 1278 [1277–1293] | −0.0 % |
| ws binary 64 KB, 16 KB reads | 12757 [12651–13008] | 10451 [10357–12375] | −18.1 % | 15543 [15470–16012] | 7884 [7766–7960] | −49.3 % |
| ws binary 64 KB, 1460 B reads | 13126 [13118–13252] | 10037 [10026–10083] | −23.5 % | 17041 [17028–17410] | 6668 [6659–6689] | −60.9 % |
| ws text 64 KB ASCII, 16 KB reads | 15067 [15057–16259] | 12638 [12633–12713] | −16.1 % | 17006 [16833–17923] | 9322 [9214–22125] | −45.2 % |
| ws binary 64 KB, whole frames in 512 KB reads | 11426 [11404–11629] | 9652 [9639–10335] | −15.5 % | 9616 [9604–9831] | 9626 [9601–9873] | +0.1 % |
| ws binary 4 MB, 512 KB reads | 1564183 [1560601–1572146] | 1566374 [1564263–1579971] | +0.1 % | 951863 [950151–954625] | 950754 [948423–954825] | −0.1 % |

Without vector code the validator is the base's function, unchanged; its rows move by −18…+2 % from code placement
in the benchmark binary only (the short ASCII rows came out faster, the emoji row with gcc 1.9 % slower). The
parser rows keep the gains of optimizations 2 and 4, which are plain C++.

**End to end**, Node 26 addon, base against the combined tree (all five areas), release builds with each compiler:
`message: (ws, m, isBinary) => ws.send(m, isBinary)`, an epoll client with 16 connections that sends a batch of
masked frames and the next one when the whole echo is back, 9 interleaved rounds, 0.5 s warm-up + 2 s per run;
server CPU = all threads' `schedstat` per message:

| scenario | compiler | msg/s base | msg/s combined | Δ | server CPU ns/msg base | combined | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| WS echo 1 KB ASCII text, 16 conns × 64 | gcc | 512 351 [479 003–529 243] | 529 782 [509 850–550 011] | +3.4 % | 1 933 [1 889–2 087] | 1 887 [1 817–1 960] | −2.4 % |
|  | clang | 535 710 [497 779–579 030] | 549 787 [515 903–572 411] | +2.6 % | 1 862 [1 726–1 995] | 1 818 [1 746–1 937] | −2.4 % |
| WS echo 1 KB Cyrillic text, 16 conns × 64 | gcc | 312 158 [291 388–317 660] | 486 394 [449 307–517 918] | +55.8 % | 3 203 [3 128–3 431] | 2 053 [1 926–2 225] | −35.9 % |
|  | clang | 333 021 [308 571–342 585] | 525 755 [496 982–547 803] | +57.9 % | 2 998 [2 918–3 236] | 1 901 [1 823–2 007] | −36.6 % |
| WS echo 64 KB binary, 16 conns × 4 | gcc | 27 436 [26 887–28 047] | 29 364 [27 518–29 945] | +7.0 % | 36 439 [35 643–37 184] | 34 043 [33 385–35 876] | −6.6 % |
|  | clang | 29 486 [25 033–29 793] | 29 249 [27 624–29 901] | −0.8 % | 33 898 [33 535–39 846] | 34 152 [33 422–36 184] | +0.7 % |

ASCII text: within noise (ranges overlap), as in the write-up. Cyrillic text: +56…+58 % messages/s with both
compilers. 64 KB binary: +7.0 % with gcc; with clang unchanged (−0.8 %, inside the spread), for the reason given
above.

**Correctness** — this write-up's differential (valid, malformed and truncated frames, fragmented messages with
control frames between, close frames with valid and invalid codes and payloads, random reads from 1 byte to 512 KB,
compression bit, small `maxPayloadLength`; every event and the parser state after every read compared; plus the
validator alone on generated strings: ASCII, mostly ASCII, Cyrillic, CJK, emoji, boundary code points, raw bytes),
rebuilt for the combined tree, base against combined, 32 bytes of padding before and after each read, 0 mismatches
in every build:

| build | streams | bytes | messages | UTF-8 strings |
| --- | --- | --- | --- | --- |
| gcc, AVX2 | 200 000 | 16.7 GB | 2.34 M | 4.0 M |
| gcc, `-DUWS_NO_SIMD` | 100 000 | 8.4 GB | 1.18 M | 2.0 M |
| clang 18, AVX2 | 100 000 | 8.3 GB | 1.19 M | 2.0 M |
| gcc, AVX2, ASan + UBSan | 20 000 | 1.7 GB | 0.24 M | 0.4 M |
| gcc, `-DUWS_NO_SIMD`, ASan + UBSan | 12 000 | 1.0 GB | 0.14 M | 0.24 M |
| clang 18, aarch64 (static, under `qemu-aarch64`) | 12 000 | 1.0 GB | 0.14 M | 0.24 M |
