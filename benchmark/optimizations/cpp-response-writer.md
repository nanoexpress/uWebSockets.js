# HTTP response writer (C++): what was optimized and why

Area: how `uWebSockets/src` serialises and sends an HTTP response (`HttpResponse.h`, `AsyncSocket.h`,
`AsyncSocketData.h`, `LoopData.h`, response side of `HttpContext.h`). The bytes on the wire are unchanged.

| # | optimization | file | headline |
| - | ------------ | ---- | -------- |
| 1 | one cork-buffer reservation per line instead of one `write` per fragment | `HttpResponse.h`, `AsyncSocket.h` | response assembly −57…−80 % (micro); `/json` ×16 pipelined −17 % server CPU |
| 2 | pipelined responses take the cork again after the cork buffer overflowed | `HttpContext.h` | 17.2 → 0.6 `send`s per response; `/json` ×64 pipelined −91 % server CPU |
| 3 | head + large body in one `sendmsg` instead of two `send`s (Linux, non-SSL) | `AsyncSocket.h` | 2 → 1 syscall for every body > 16 kB; `/16k` ×4 −8 % server CPU |
| 4 | `Content-Length` formatted in place, two digits per division | `HttpResponse.h` | formatting −23…−32 %, hello response −17 % (micro); end-to-end within noise |
| 5 | backpressure buffer compacted in place instead of reallocated | `AsyncSocketData.h` | drain −8…−61 % (micro); end-to-end within noise |

The combined end-to-end table is in "Final state" near the end.

The combined C++ tree contains 1 and 5 only (see "As combined" at the end): 4 stays out (no end-to-end gain),
2 (changes what `write()`/`tryEnd()` return in a rare case and arms a timeout) and 3 (`sendmsg` on the raw
descriptor, past the uSockets API) stay out as well. Without 4 the digits of `Content-Length` and of
`writeHeader(key, uint64_t)` come from the existing `utils::u64toa`.

## Machine and method

- Intel Xeon E5-2696 v3 @ 2.30 GHz (18 cores / 36 threads, shared box, frequency scaling active), Linux 6.12,
  gcc 14.2 `-O3 -flto -march=x86-64-v3` (the flags of the release build), Node 26.15.
- No `perf` / `strace` on the box; syscalls are counted by the mock socket layer (below) and, on the real
  addon, by an `LD_PRELOAD` shim that wraps `send()` and `sendmsg()` and prints its counters at exit.
- The reserved core pair differs from one benchmark call to the next and the cores are not equally fast,
  so absolute numbers are only comparable within one table row (A and B always share the call).
- The harnesses (mock socket layer, load generator, differential drivers) were scratch files and are not
  part of the change; what they do is described here, with the essential code inline.
- Every timing ran alone on two reserved physical cores, server pinned to one, load generator
  to the other. A = base addon / base headers, B = this tree; A and B interleaved in the same run
  (ABBA…), warmed up, median and [min–max] reported.
- **Micro-benchmark**: `HttpResponse<false>` compiled against a mock socket layer (the handful of
  `us_socket_*` accessors as in uSockets; `us_socket_write` counts calls, folds first/last byte and length
  into a checksum so nothing is dead code, and accepts everything). One "request" is what
  `HttpContext` does around a handler: `cork()`, reset state, respond, `uncork()`. The same file is compiled
  twice, once with `-I <base>/uWebSockets/src` and once with `-I uWebSockets/src`.

  ```cpp
  // scenario "hello":  res->end(body12);
  // scenario "json" :  res->writeStatus("200 OK"); 7 x res->writeHeader(k, v); res->end(body120);
  for (it = 0; it < 1000000; it++) {
      ((AsyncSocket<false> *) s)->cork();
      for (p = 0; p < pipeline; p++) { d->offset = 0; d->state = HTTP_RESPONSE_PENDING; scenario(res); }
      ((AsyncSocket<false> *) s)->uncork();          // -> mock us_socket_write
  }
  ```
- **End-to-end**: a Node server (`uWS.App()`, routes `/hello` = `res.end('Hello World!')`, `/json` =
  `writeStatus` + 7 `writeHeader` + `end(120 B JSON)`, `/16k`, `/1m`) loaded once from the base `dist/` and
  once from the new one, driven by a small epoll load generator that sends `depth` pipelined
  `GET` requests per connection per round trip (16 connections). Server CPU per request is
  `sum(/proc/<pid>/task/*/schedstat)` delta / requests; user CPU from `/proc/<pid>/stat`.
  Syscalls are unusually expensive on this box (a non-pipelined hello-world costs 8–10 µs of server CPU,
  about two thirds of it kernel time), so the non-pipelined numbers mostly measure the kernel; the
  pipelined ones show the user-space work.
- **Correctness** for every kept change:
  1. `runtests all` identical to the baseline taken before any edit:
     `node: PASS 130 lines "All ESM tests passed"`, `bun: PASS 82 lines "All engine tests passed"`,
     `cpp: FAIL (exit 2) 8495 lines` (fails the same way on the untouched base).
  2. Mock differential: the harness drives base and new headers with the same seeded random script
     (status / headers / numeric headers / 16 kB-long headers / `write` / `beginWrite` / `writeContinue` /
     `end` / `tryEnd` with partial totals / `endWithoutBody` / nested `cork`, 1–40 pipelined responses,
     corked and uncorked, `Connection: close`, body sizes 0 … 300 kB incl. ±200 B around the cork size, and a
     send buffer that accepts everything / nothing / a random amount, plus drain events) and hashes every
     byte accepted by the "kernel", every return value, every `timeout` / `shutdown` / `close` call, the
     response state, the buffered amount and the cork state.
  3. Raw-socket differential on the real addons: random pipelines (depth 1–120, up to 3 bursts per
     connection, HTTP/1.0 and `Connection: close` variants, chunked, HEAD-style, async with and without
     cork, 1 MB body, unrouted URL) sent to base and new server; the complete byte streams must be equal
     (when the two servers' clocks differ by a tick the `Date` value is masked, its format still checked).

## 1. One reservation per line instead of one `write` per fragment

**Where**: `AsyncSocket::tryCorkReserve` (new, `AsyncSocket.h`); used by `HttpResponse::writeStatus`,
`writeHeader` (both overloads), `writeChunk` and the content-length / body part of `internalEnd`
(`HttpResponse.h`).

**How it works**: a response head was assembled from many tiny `AsyncSocket::write` calls — 3 for the status
line, 4 per header, 4 for `Date`, 3 for `Content-Length`, 1 for the body: 15 for hello-world, 43 for a
response with 7 headers. Each call re-checks "socket closed?", reloads loop data and socket data through the
socket → context → loop pointer chain, tests the backpressure buffer, tests the cork owner and the remaining
room, and then calls `memcpy` with a run-time length (even for 2-byte `": "` and `"\r\n"`, because the length
is a function argument). `tryCorkReserve(n)` performs exactly those checks once for the whole line: if this
socket holds the cork, is not closed, has no backpressure and `n` bytes fit, it advances `corkOffset` and
returns the destination; the caller then fills it with plain `memcpy`s. In every other situation it returns
`nullptr` and the untouched old sequence of `write` calls runs, so partial fits, backpressure, uncorked and
closed sockets behave exactly as before (same bytes, same split into `send` calls). In `internalEnd` the
`Content-Length` line and the body share one reservation when both fit (the common small response), else the
line alone is tried, else the old path.

**Why it is faster**: per fragment the old code paid a non-inlined call, ~6 dependent loads that the
compiler cannot hoist (the `memcpy` into the `char` cork buffer may alias anything), 4 branches and a libc
`memcpy` call. Now the checks run once per line, and the constant pieces (`"HTTP/1.1 "`, `": "`, `"\r\n"`,
`"Content-Length: "`, the 29-byte date) have compile-time sizes, so they become one or two inline stores
instead of library calls.

| micro (mock, ns per response, 9 rounds)      | base median [min–max] | new median [min–max] | delta |
| -------------------------------------------- | --------------------- | -------------------- | ----- |
| hello, 12 B body                             | 128.2 [116.5–156.1]   | 54.4 [46.7–99.2]     | −57.5 % |
| json, 7 headers, 120 B body                  | 405.3 [357.4–494.3]   | 105.7 [87.1–157.4]   | −73.9 % |
| hello, 16 pipelined                          | 115.0 [108.9–174.3]   | 35.5 [31.3–45.6]     | −69.1 % |
| json, 16 pipelined                           | 346.8 [327.2–431.5]   | 67.7 [63.3–89.3]     | −80.5 % |
| 16 000 B body                                | 461.5 [438.7–505.9]   | 379.6 [360.0–496.7]  | −17.7 % (ranges overlap) |
| 1 MB body                                    | 137.6 [125.2–162.8]   | 73.6 [68.4–84.1]     | −46.5 % |

`send` calls per response are unchanged (1; 1/16 when pipelined; 2 for 1 MB).

| end-to-end (Node addon, 16 conns, 9 rounds)  | base median [min–max]      | new median [min–max]       | delta |
| -------------------------------------------- | -------------------------- | -------------------------- | ----- |
| `/json` depth 16, req/s                      | 135 663 [131 339–137 199]  | 161 022 [158 230–166 446]  | +18.7 % |
| `/json` depth 16, server CPU ns/req          | 3450 [3436–3527]           | 2851 [2802–2894]           | −17.4 % |
| `/json` depth 16, user CPU ns/req            | 2908 [2858–3008]           | 2333 [2250–2392]           | −19.8 % |
| `/hello` depth 16, server CPU ns/req         | 1700 [1583–1858]           | 1436 [1391–1947]           | −15.5 % (one B outlier overlaps) |
| `/hello` depth 16, req/s                     | 376 523 [271 157–549 240]  | 315 403 [300 982–652 711]  | within noise |
| `/json` depth 1, server CPU ns/req           | 11 832 [10 908–12 517]     | 10 936 [10 565–11 666]     | −7.6 % (ranges overlap) |
| `/hello` depth 1, server CPU ns/req          | 9700 [9230–9944]           | 9317 [9045–9711]           | −4.0 % (ranges overlap) |
| `/16k` depth 1, server CPU ns/req            | 14 070 [13 551–15 583]     | 13 665 [13 486–13 912]     | within noise |

Without pipelining the request is dominated by the `recv`/`send` syscalls and the effect is inside the
spread; with pipelining the user-space saving is clear.

**Correctness**: `runtests all` = baseline. Mock differential: 23 seeds, 8.6 M scripted steps, identical
hashes including the exact segmentation of `us_socket_write` calls. Raw-socket differential: 1800 random
connections, 148 MB compared, 0 mismatches.

## 2. Pipelined responses keep the cork after the cork buffer overflowed

(Not in the combined C++ tree, see "As combined".)

**Where**: the per-request lambda of `us_socket_context_on_data` in `HttpContext<SSL>::init`
(`HttpContext.h`).

**The problem, measured**: `HttpContext` corks the socket once around the whole read, so pipelined responses
collect in the 16 kB cork buffer and leave in one `send`. But the first write that does not fit goes through
`AsyncSocket::uncork(src, …)`, which flushes **and releases the cork**. Every later fragment of that read —
`"HTTP/1.1 "`, the status, `"\r\n"`, each header key, `": "`, value … — is then its own `send` syscall.
Counted on the real addon with an `LD_PRELOAD` shim around `send()`:

| `send()` calls per response (Node addon)          | base  | new   |
| ------------------------------------------------- | ----- | ----- |
| `/hello` depth 1 / depth 16 (no overflow)         | 1.0 / 0.063 | 1.0 / 0.063 |
| `/json` (≈0.5 kB), 64 pipelined                   | 17.17 | 0.60  |
| `/3k` (1 header + 3000 B), 16 pipelined           | 9.50  | 0.76  |
| `/16k` (16 384 B), 4 pipelined                    | 8.75  | 2.00  |
| `/16k`, `/1m`, not pipelined                      | 2.0   | 2.0   |

**How it works**: before a pipelined request is routed, if nobody holds the cork any more
(`canCork()`) and the socket has no backpressure, the socket takes the cork again for the duration of that
one request. When the handler returns, the cork is given back with `uncork()` (one `send` for the whole
response), a failed flush — or backpressure left behind by a flush inside the handler — arms the HTTP
timeout like the uncork after parsing does, and a response
that closes the connection (`Connection: close`, HTTP/1.0, `end(…, true)`) closes it right there, before the
next pipelined request is parsed — which is what the uncorked base did from inside `end`. Flushing per
request (rather than keeping one cork for the rest of the read) is deliberate: between requests the socket is
in exactly the state the base left it in (everything handed to the kernel, not corked), so a later parse
error, a missing route or a "previous response still pending" close cannot drop responses that the base had
already sent. The first request of a read, non-overflowing pipelines and sockets with backpressure take the
old path unchanged.

**Why it is faster**: a syscall per 2–40 byte fragment is replaced by one per response; each avoided `send`
is a kernel entry, a TCP segment build and usually a wake-up of the peer.

| micro: real `HttpContext` + parser + router on the mock socket layer, ns per request | base median [min–max] | new median [min–max] | delta | mock `send`s/response |
| --- | --- | --- | --- | --- |
| json 120 B, 64 pipelined (7 rounds)   | 1002.5 [984.8–1055.8] | 631.7 [593.4–687.3] | −37.0 % (includes opt. 1) | 17.58 → 0.95 |
| 3000 B + 1 header, 16 pipelined (11)  | 336.1 [332.5–370.1]   | 287.1 [284.6–314.2] | −14.6 % | 9.50 → 0.75 |
| 16 384 B, 4 pipelined (11)            | 300.4 [298.2–549.9]   | 254.6 [253.6–259.8] | −15.3 % | 8.75 → 2.00 |
| hello, 200 pipelined (7)              | 522.2 [514.4–615.3]   | 382.6 [376.0–386.3] | −26.7 % (includes opt. 1) | 0.77 → 0.12 |

(The mock `send` costs nothing, so the micro numbers only show the user-space side; the syscall saving
shows end-to-end.)

| end-to-end (Node addon, 16 conns, 7 rounds) | base median [min–max]     | new median [min–max]       | delta |
| ------------------------------------------- | ------------------------- | -------------------------- | ----- |
| `/json` depth 64, req/s                     | 13 785 [12 784–14 875]    | 155 180 [97 775–201 994]   | +1026 % |
| `/json` depth 64, server CPU ns/req         | 72 693 [64 452–78 542]    | 6268 [4962–10 202]         | −91.4 % |
| `/3k` depth 16, req/s                       | 23 508 [21 102–24 370]    | 162 281 [144 591–166 882]  | +590 % |
| `/3k` depth 16, server CPU ns/req           | 42 336 [40 949–47 338]    | 6070 [6014–7144]           | −85.7 % |
| `/16k` depth 4, req/s                       | 23 212 [15 938–23 985]    | 77 826 [54 443–87 035]     | +235 % |
| `/16k` depth 4, server CPU ns/req           | 42 727 [41 044–62 949]    | 12 020 [11 264–18 129]     | −71.9 % |
| `/hello` depth 200, req/s                   | 242 494 [143 006–244 648] | 678 140 [384 333–737 489]  | +180 % |
| `/hello` depth 200, server CPU ns/req       | 4142 [3672–6989]          | 1464 [1374–2623]           | −64.7 % |

Syscalls are unusually expensive on this box (≈5 µs each), which inflates these ratios; on bare metal the
same number of syscalls is saved but each is cheaper.

**Correctness**: `runtests all` = baseline. Raw-socket differential on the real addons: 1100 random
connections, 82 MB, 0 mismatches. Mock differential through the real
`HttpContext` (requests are parsed and routed; pipelines of 1–60 requests incl. `Connection: close`,
HTTP/1.0, garbage and truncated requests; async responses continued outside the read; random send-buffer
room incl. none; drain events): 15 seeds, 900 k events, 10.4 M log lines. Here the split into `send` calls
legitimately differs, so the comparison covers every byte the "kernel" accepted per event, the content of
the backpressure buffer, `shutdown`/`close`, response state, write offset and the armed timeout after each
event: all identical, except 11 events where the new code has a 10 s timeout armed and the base had none
(status/header-only flush that failed under backpressure — the base leaves such a socket without any
timeout; the new code treats it like every other failed uncork). A later, larger run found the opposite
case once in ≈700 k events (a `write()` chunk that went into the cork buffer, flushed with backpressure by a
later overflow inside the same handler: the base had armed the timeout through the failed `write()`, the new
code had not); the rule "backpressure left behind arms the timeout" was added for it, and the final
verification below shows only the stricter direction.

**Behaviour notes** (no change to bytes of complete responses): (a) responses after an overflow now leave
in one segment instead of many; (b) under backpressure, `res.write()` / `tryEnd()` of such a response report
what a corked socket always reports (the bytes were accepted; the timeout is armed when the handler returns
with backpressure) instead of the immediate failure of an uncorked direct write; (c) a handler that writes part of a response and then
force-closes the socket itself (`res.close()`) after an earlier overflow no longer leaks that partial head to
the wire — as on any corked socket.

## 3. Head and large body leave in one syscall (`sendmsg`) instead of two `send`s

(Not in the combined C++ tree, see "As combined".)

**Where**: `AsyncSocket::write`, the branch "corked, but the chunk does not fit the cork buffer"
(`AsyncSocket.h`). Linux, non-SSL only; everything else compiles to the old code.

**How it works**: a response whose body does not fit the 16 kB cork buffer used to cost two syscalls:
`uncork(src, …)` first sent the corked head with `send(…, MSG_MORE)` and then the body with a second
`send`. Now that branch hands both buffers to the kernel as two `iovec`s of one
`sendmsg(fd, …, MSG_NOSIGNAL)`. If everything was taken the result is the old `{length, false}` and the cork
is released as before. On a short send nothing new is decided here: the part already sent is skipped (a
remaining piece of the cork buffer is moved to its front) and the remainder goes through the unchanged
`uncork` / `write` → `us_socket_write` path, which buffers, reports and re-arms polling exactly as it always
did (that also keeps uSockets' `last_write_failed` bookkeeping, which `us_socket_write2` would skip).
`us_socket_write2` itself is deliberately not used: its `writev` has no `MSG_NOSIGNAL` and can raise
`SIGPIPE` in embedders that do not ignore it. The code sits in the overflow branch of `write`, marked
`[[unlikely]]`, and not in `uncork`, so that it stays out of the hot small-write path (placed in `uncork`
the hello-world path measured +1.9 % in the micro benchmark from code layout alone; here, no difference).

**Why it is faster**: one kernel entry, one socket lock and one pass through the TCP send path instead of
two, for every response larger than the cork buffer; the head no longer waits for a second syscall to be
pushed.

| syscalls per response (real addon, `LD_PRELOAD` count of `send` + `sendmsg`) | base | after 2 | after 3 |
| ---------------------------------------------------------------------------- | ---- | ------- | ------- |
| `/16k` (16 384 B)                                                            | 2.0  | 2.0     | 1.0     |
| `/16k`, 4 pipelined                                                          | 8.75 | 2.0     | 1.0     |
| `/1m`                                                                        | 2.0  | 2.0     | 1.0     |
| `/json`, 64 pipelined                                                        | 17.17| 0.60    | 0.59    |

| micro (real `HttpContext` on the mock socket layer, ns/request, 9 rounds; A = tree after opt. 2) | A median [min–max] | B median [min–max] | delta |
| --- | --- | --- | --- |
| 16 384 B body                       | 298.9 [298.2–396.0] | 283.9 [283.4–405.3] | −5.0 % |
| hello, 16 pipelined (control)       | 225.8 [191.9–545.5] | 193.4 [192.4–387.2] | none (min 191.9 vs 192.4) |
| json, 16 pipelined (control)        | 283.5 [282.5–320.8] | 283.5 [278.9–324.9] | 0.0 % |

| end-to-end (Node addon, 16 conns, 11 rounds; A = addon after opt. 2) | A median [min–max] | B median [min–max] | delta |
| --- | --- | --- | --- |
| `/16k` depth 4, server CPU ns/req   | 10 999 [10 903–11 418]   | 10 103 [9962–10 764]     | −8.2 % |
| `/16k` depth 4, req/s               | 42 167 [38 961–48 146]   | 46 139 [42 443–49 196]   | +9.4 % (ranges overlap) |
| `/16k` depth 1, server CPU ns/req   | 13 689 [13 428–14 487]   | 13 253 [12 941–14 671]   | −3.2 % (ranges overlap; −2.1 … −3.3 % in three more runs) |
| `/1m` depth 1, server CPU ns/req    | 204 680 [198 609–206 075]| 203 406 [196 429–206 086]| within noise (the 1 MB copy dominates) |
| `/hello` depth 16, server CPU ns/req (control) | 1426 [1402–1462] | 1411 [1401–1506]      | within noise |
| `/json` depth 16, server CPU ns/req (control)  | 2813 [2788–2903] | 2873 [2777–2954]      | within noise |

**Correctness**: `runtests all` = baseline. Mock differential (the harness overrides `sendmsg` and feeds it
into the same send-buffer model; 10 687 full, 2182 partial and 1789 refused `sendmsg` calls per 60 k events):
8 seeds × 150 k events on `HttpResponse` directly with everything compared except the split into calls
(bytes accepted, all return values incl. `tryEnd`/`write`, every `timeout`/`shutdown`/`close`, state,
buffered amount, cork state): identical; 6 seeds × 60 k events through `HttpContext`: identical apart from 4
of the stricter timeouts described under 2. Raw-socket differential: 600 random connections, 44 MB, 0
mismatches. Backpressure on real sockets (client with an 8 kB receive buffer that starts reading late and in
512 B … 300 kB pieces; 6 × and 3 × pipelined 1 MB, 40 × 16 kB, 200 × 3 kB, 1 × 1 MB): streams identical.

## 4. `Content-Length` (and numeric header values) formatted in place, two digits per division

(Not in the combined C++ tree, see "As combined".)

**Where**: `HttpResponse::decimalLength` / `HttpResponse::writeDecimal` (new, private, `HttpResponse.h`);
used by `internalEnd` for `Content-Length` and by `writeHeader(key, uint64_t)`. The now unused private
`writeUnsigned64` is removed.

**How it works**: the old path (`utils::u64toa`) produced one digit per division into a temporary, copied
the digits in reverse order into a second buffer, and the caller then copied that buffer into the cork buffer
with a run-time-length `memcpy`. The new code first counts the digits (`decimalLength`: three compares for
values below 10 000, one division by 10 000 per further four digits) — the length is needed anyway for the
reservation of optimization 1 — and then `writeDecimal` writes the digits backwards straight into their final
place, two per division by 100 through a 200-byte table of the pairs `"00"`…`"99"`.

**Why it is faster**: half the divisions; no reversal loop; no library `memcpy` call for 1–7 bytes; and no
store-to-load forwarding stall (the old `memcpy` read, with 2/4/8-byte loads, bytes that had just been stored
one by one into the temporary).

| micro, isolated: build `"Content-Length: <n>\r\n\r\n"`, ns per call, 9 rounds | old median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| n = 12                         | 20.74 [20.72–22.18] | 14.33 [14.32–14.59] | −30.9 % |
| n = 120                        | 22.57 [22.53–23.26] | 16.70 [16.66–16.86] | −26.0 % |
| n = 16 384                     | 25.70 [25.68–25.88] | 19.68 [19.61–19.91] | −23.4 % |
| n = 1 048 576                  | 29.68 [29.64–29.83] | 21.28 [21.26–21.47] | −28.3 % |
| mixed 1–7 digits (4096 values) | 28.34 [28.28–28.43] | 19.33 [19.32–19.50] | −31.8 % |

```cpp
// old                                              // new
char buf[20]; size_t n = utils::u64toa(v, buf);     size_t n = decimalLength(v);
memcpy(dst, "Content-Length: ", 16);                memcpy(dst, "Content-Length: ", 16);
memcpy(dst + 16, buf, n);                           writeDecimal(dst + 16 + n, v);
memcpy(dst + 16 + n, "\r\n\r\n", 4);                memcpy(dst + 16 + n, "\r\n\r\n", 4);
```

| micro, whole response on the mock socket layer, ns, 9 rounds (A = tree after opt. 3) | A median [min–max] | B median [min–max] | delta |
| --- | --- | --- | --- |
| hello                                          | 64.4 [64.3–106.1] | 53.5 [53.4–54.4] | −17.0 % |
| hello, 16 pipelined                            | 51.9 [51.7–53.2]  | 42.8 [42.6–45.1] | −17.6 % |
| json, 16 pipelined                             | 78.0 [77.5–90.2]  | 72.4 [72.1–82.2] | −7.3 % |
| hello, 16 pipelined, incl. parser + router     | 192.8 [192.0–199.1] | 185.3 [184.0–186.2] | −3.9 % |
| json, 16 pipelined, incl. parser + router      | 281.1 [279.1–285.4] | 272.8 [272.4–276.7] | −2.9 % |

**End-to-end: within noise.** The saving is 7–9 ns of ≈1400 ns server CPU per pipelined hello request
(expected ≈ −0.6 %), below what the Node end-to-end run resolves. Three runs of 11–13 rounds, A = addon after
opt. 3: `/hello` depth 16 server CPU −1.2 % / +0.9 % / −1.2 %; `/json` depth 16 +1.4 % / +1.2 % (and +2.0 %
with a table-free variant). The +1…2 % on `/json` is not caused by the formatter: an unstripped build shows
`internalEnd` as the only function whose machine code changed (it shrank from 2008 to 1688 bytes, every other
function is byte-size identical), so the difference is placement of unchanged code by this gcc build. Kept on
the strength of the micro numbers; it is a source-level improvement that does not depend on the compiler.

**Rejected variant**: writing one digit per division in place (no table): −10…−17 % on the isolated benchmark
instead of −23…−32 %.

**Correctness**: `runtests all` = baseline. Old and new formatter compared on 33 001 588 values (0 … 3 000 000
exhaustively, every power of two and of ten ±3, the top 1000 values, 30 M random values of random magnitude):
identical. Mock differential: 8 seeds × 150 k events directly (incl. `writeHeader(key, uint64_t)` and
`endWithoutBody(n)` with random 1–20 digit numbers), 4 seeds × 60 k through `HttpContext`: identical under
the comparison rules of 2 and 3. Raw-socket differential: 500 connections, 35 MB, 0 mismatches.

## 5. Backpressure buffer: drained bytes are removed in place

**Where**: `BackPressure::erase` (`AsyncSocketData.h`), used by `AsyncSocket::write` whenever a writable
event drains only part of the buffered data (HTTP bodies larger than the socket buffer, slow readers; the
struct is shared with WebSockets).

**How it works**: one line. `std::string(buffer.begin() + pendingRemoval, buffer.end()).swap(buffer)` built a
new string from the unsent tail and swapped it in; now `buffer.erase(0, pendingRemoval)` moves the tail to
the front of the existing allocation. When this happens (the 1/32 rule) and everything the struct reports —
`length()`, `totalLength()` (= `getBufferedAmount()`), `pendingRemoval`, `data()` — is unchanged.

**Why it is faster**: the old form paid, per partial drain, a `malloc` of the tail size, a copy into memory
that is cold (and for tails above the mmap threshold freshly mapped, i.e. one page fault per 4 kB) and a
`free`/`munmap` of the old block. The new form is one `memmove` inside memory that is already mapped and
partly cached. The copy itself remains (removing it would need a different compaction rule, which would
change what `getBufferedAmount()` reports).

**Trade-off**: the string keeps its capacity until the buffer is drained completely (`clear()` still
releases it with `shrink_to_fit`), where the old code shrank the allocation with every partial drain. Peak
memory is unchanged; it is returned later.

| micro, isolated: append N bytes, drain in steps, `clear()`; µs per buffer, 9 rounds | old median [min–max] | new median [min–max] | delta |
| --- | --- | --- | --- |
| 1 MB in 64 kB steps    | 1610.38 [1598.52–1830.32]    | 626.24 [622.70–627.80]       | −61.1 % |
| 1 MB in 256 kB steps   | 223.78 [223.22–224.87]       | 206.40 [205.68–206.89]       | −7.8 % |
| 8 MB in 256 kB steps   | 16 246.85 [16 007.63–16 683.79] | 11 657.74 [11 606.14–11 684.91] | −28.2 % |
| 64 kB in 16 kB steps   | 10.07 [9.91–10.18]           | 7.99 [7.96–8.61]             | −20.7 % |
| 20 kB in 4 kB steps    | 2.30 [2.28–2.43]             | 1.12 [1.11–1.13]             | −51.3 % |
| 3 kB in 1 kB steps     | 0.18 [0.18–0.20]             | 0.13 [0.13–0.13]             | −27.8 % |

```cpp
BP bp; bp.append(src, total);
while (bp.length() > step) { sink += bp.data()[0] + bp.data()[step - 1]; bp.erase(step); }
sink += bp.data()[bp.length() - 1]; bp.clear();
```

**End-to-end: within noise.** A client with a small receive buffer that reads slowly, so that every response
goes through the backpressure buffer (9 rounds, A = addon after opt. 4), server CPU per response: `/8m`
(8 MB), 64 kB receive buffer: 3959 µs [3385–4143] → 3924 µs [3501–4088] (−0.9 %); `/8m`, 4 kB receive
buffer: 12 161 [11 684–12 466] → 11 992 [10 341–12 291] (−1.4 %); `/1m`: 445 [309–458] → 442 [306–459]
(−0.7 %), 917 [758–1764] → 906 [603–939] (−1.2 %). On loopback the kernel drains megabytes per writable
event, so there are only a handful of compactions per response and the kernel copy dominates. The saving
shows where drains are small relative to the buffered amount.

**Rejected variant**: additionally `shrink_to_fit()` when more than half the capacity is unused (bounds the
retained memory to 2× the unsent data): 1 MB in 256 kB steps became 2.7 % *slower* than the old code
(230.20 [229.48–230.90] vs 224.04 [223.28–225.52]) because it reintroduces the reallocation exactly in the
few-large-drains pattern; −56.6 % / −19.5 % in the many-drains cases.

**Correctness**: `runtests all` = baseline. Old and new `BackPressure` driven with 1 200 000 random
`append` / `erase` / `clear` operations (appends of 0–300 kB, erases of 1 byte up to all-but-one):
`length()`, `totalLength()`, `pendingRemoval` and the content identical after every operation. Raw-socket
differential, slow-reader differential and mock differentials as listed below.

## Final state: base vs all five

(All five as developed here. The combined C++ tree has 1 and 5 only; its numbers are in "As combined".)

`send`/`sendmsg` calls per response (real addon, `LD_PRELOAD` counter):

| scenario                     | base  | final |
| ---------------------------- | ----- | ----- |
| `/hello`, `/json`, `/chunked` (fits the cork buffer) | 1.0 | 1.0 |
| `/hello` depth 16            | 0.063 | 0.063 |
| `/json` depth 64             | 17.17 | 0.59  |
| `/3k` depth 16               | 9.50  | 0.70  |
| `/16k` depth 1 / depth 4     | 2.0 / 8.75 | 1.0 / 1.0 |
| `/1m`                        | 2.0   | 1.0   |

End-to-end, Node addon, 16 connections (4 for `/1m`), 7 rounds interleaved, one quiet run:

| scenario          | req/s base median [min–max] | req/s final median [min–max] | delta | server CPU ns/req base | final | delta |
| ----------------- | --------------------------- | ---------------------------- | ----- | ---------------------- | ----- | ----- |
| `/hello` depth 16 | 663 558 [650 449–667 493]   | 720 563 [708 308–735 458]    | +8.6 %  | 1507 [1498–1538]       | 1388 [1360–1412]       | −7.9 % |
| `/json` depth 16  | 295 211 [290 947–300 126]   | 366 322 [359 275–372 120]    | +24.1 % | 3387 [3332–3435]       | 2731 [2688–2785]       | −19.4 % |
| `/hello` depth 1  | 118 187 [114 961–118 664]   | 115 977 [115 214–117 120]    | within noise | 8465 [8430–8703]  | 8624 [8541–8683]       | within noise |
| `/json` depth 1   | 94 352 [92 461–95 196]      | 96 029 [93 257–96 226]       | within noise | 10 603 [10 509–10 821] | 10 418 [10 396–10 729] | within noise |
| `/json` depth 64  | 13 759 [13 672–13 931]      | 172 904 [168 226–199 891]    | +1157 % | 72 668 [71 698–73 607] | 5724 [5511–5875]       | −92.1 % |
| `/3k` depth 16    | 24 134 [23 936–24 274]      | 145 665 [136 597–163 203]    | +504 %  | 41 409 [41 168–41 720] | 6865 [6159–7301]       | −83.4 % |
| `/16k` depth 1    | 74 829 [73 103–75 896]      | 80 412 [78 285–81 600]       | +7.5 %  | 13 375 [13 188–13 691] | 12 447 [12 265–12 786] | −6.9 % |
| `/16k` depth 4    | 24 823 [23 756–25 062]      | 93 600 [83 163–95 472]       | +277 %  | 40 396 [40 121–42 079] | 10 620 [10 260–12 053] | −73.7 % |
| `/1m` depth 1     | 4903 [4495–5027]            | 5010 [4912–5072]             | within noise | 204 456 [198 107–218 381] | 199 331 [197 557–204 127] | within noise |

Without pipelining and with a body that fits the cork buffer a request is one `recv` and one `send`, both
before and after; on this box kernel time is about two thirds of the server CPU of such a request, so the
user-space savings do not show there.

Verification of the final tree: `runtests all` — `node: PASS 130 lines "All ESM tests passed"`,
`bun: PASS 82 lines "All engine tests passed"`, `cpp: FAIL (exit 2) 8495 lines` — identical to the baseline.
Raw-socket differential base vs final addon: 1200 random connections, 113 MB, 0 mismatches. Slow-reader
differential (5 shapes, up to 6 MB per connection): identical. Mock differential on `HttpResponse` directly,
8 seeds × 150 k events, everything compared except the split into `send` calls: identical. Mock differential
through the real `HttpContext`, 16 seeds × 60 k events (11.1 M log lines): identical except 18 events in which
the final code has a 10 s timeout armed where the base had none; no event in the other direction.

## Tried and rejected

- **`us_socket_write2` for head + body** (first form of 3): same syscall saving (`/16k` server CPU −8.8 %,
  `/16k` depth 4 −12.6 %, 9 rounds), rejected because its `writev` has no `MSG_NOSIGNAL` (SIGPIPE in
  embedders that do not ignore it) and because a short write through it skips uSockets'
  `last_write_failed` bookkeeping. A `write2` with `sendmsg(MSG_NOSIGNAL)` inside uSockets would be the
  cleaner home for what 3 does; the socket layer was outside this task.
- **3 inside `uncork()` instead of the overflow branch of `write()`**: correct, but the hello-world path got
  1.7–2.1 % slower in the micro benchmark (192.4 → 196.4 ns, 9 rounds, with and without `noinline` on the
  helper) and 3.5–7 % in two end-to-end runs, purely from the larger `uncork` being inlined into the hot
  path. Moved into the `[[unlikely]]` branch: no difference left.
- **Keeping the cork for the rest of the read after an overflow** (first form of 2, batches further than one
  `send` per response): rejected by the raw-socket differential — 96 of 400 random pipelines differed. On a
  corked socket a later parse error (`400`), an unrouted request or a "previous response still pending" close
  drops what is still in the cork buffer, while the base had already sent those responses; and a
  `Connection: close` response closes only after the read instead of before the next pipelined request.
- **Automatic cork around uncorked response calls** (`writeStatus`, `writeHeader`, `write`, `end` outside
  of `res.cork`): an async response without cork (`writeHeader` + `end`) costs 15 `send`s in the base
  and 3 with the prototype, wire bytes and all return values identical in the mock differential. Dropped
  for lack of time to make it free for the corked path: the prototype cost the hot corked path +20…+35 % in
  the micro benchmark in its first form (hello ×16: 42.8 → 51.5 ns, json ×16: 71.8 → 97.0 ns), +10…+12 %
  with `[[likely]]`/`[[unlikely]]`, and still +7…+8 % (42.9 → 46.3 ns, 71.8 → 77.0 ns) with all slow paths
  moved out of line. Worth a follow-up: it is the largest remaining syscall saving in this area.
- **Table-free in-place digits** and **`shrink_to_fit` at 2×**: see 4 and 5.
- **Fusing only per line, without the `Content-Length` + body fusion** (first form of 1): 6.5–14.7 % slower
  than the fused form on pipelined responses (hello ×16: 38.4 → 32.8 ns, 7 rounds), so the fused form was
  kept.

## As combined

The combined C++ tree (`combined-cpp.md` next to this file) has 1 and 5 of this write-up; 2, 3 and 4 stay out (2
changes what `write()`/`tryEnd()` return in a rare case and arms a timeout, 3 calls `sendmsg` on the descriptor
past the uSockets API, 4 had no end-to-end gain). Differences from the text of 1:

- The `Content-Length` digits (and those of `writeHeader(key, uint64_t)`) come from the existing
  `utils::u64toa` into a small buffer, then into the reservation. `writeUnsigned64` is removed: after 1 nothing
  calls it.
- The fast paths of `writeStatus` and `writeHeader` do not pass an empty status, key or value to `memcpy`: an empty
  `std::string_view` may have a null `data()` (an empty JavaScript string can give one), and `memcpy` with a null
  pointer is undefined even for 0 bytes. The old path never did it (`AsyncSocket::write` skips empty pieces);
  UBSan found it in the first ASan + UBSan run of the differential below.

**Micro**, the mock-socket benchmark of this write-up rebuilt for the combined tree (`HttpResponse<false>` on a mock
uSockets layer; per "request" `cork()`, the handler's calls, `uncork()`; the backpressure rows drive
`BackPressure` alone), base and combined headers in one binary, 11 interleaved rounds, ns per response (backpressure:
µs per buffer), median [min–max]; gcc 14.2 `-O3 -march=x86-64-v3`, clang 18.1 (`zig c++`) `-O3 -mcpu=x86_64_v3`:

| scenario | gcc base | gcc combined | gcc Δ | clang base | clang combined | clang Δ |
| --- | --- | --- | --- | --- | --- | --- |
| hello, 12 B body | 261.6 [259.8–266.0] | 141.3 [140.0–142.5] | −46.0 % | 252.3 [248.8–258.4] | 133.4 [132.7–136.3] | −47.1 % |
| json, 7 headers, 120 B body | 849.9 [782.9–862.0] | 361.1 [295.4–373.1] | −57.5 % | 704.5 [702.9–725.5] | 298.3 [297.0–300.4] | −57.7 % |
| hello, 16 pipelined | 180.1 [179.7–180.4] | 77.28 [76.10–80.08] | −57.1 % | 207.4 [206.0–213.2] | 89.25 [88.39–92.56] | −57.0 % |
| json, 16 pipelined | 642.8 [640.5–649.5] | 256.5 [254.1–257.5] | −60.1 % | 660.8 [660.5–663.4] | 254.1 [253.8–283.1] | −61.5 % |
| 16 000 B body | 542.2 [533.9–799.0] | 444.4 [440.2–446.5] | −18.0 % | 592.1 [586.7–598.7] | 462.1 [455.4–467.6] | −21.9 % |
| 1 MB body | 234.1 [232.6–235.9] | 153.0 [151.3–154.8] | −34.7 % | 265.9 [265.0–321.0] | 176.3 [174.9–178.9] | −33.7 % |
| chunked: 2 writes + end | 441.2 [438.8–444.5] | 205.9 [204.8–206.8] | −53.3 % | 485.0 [483.1–491.5] | 259.4 [258.6–263.3] | −46.5 % |
| backpressure 1 MB in 64 kB steps | 1431 [1409–1631] | 769.2 [582.8–774.9] | −46.3 % | 1378 [1364–1555] | 765.9 [583.4–772.2] | −44.4 % |
| backpressure 1 MB in 256 kB steps | 201.1 [200.8–203.3] | 193.7 [193.3–194.4] | −3.7 % | 210.0 [210.0–211.0] | 192.6 [192.1–194.3] | −8.3 % |
| backpressure 8 MB in 256 kB steps | 14393 [14327–14468] | 10979 [10819–11283] | −23.7 % | 11853 [11652–12159] | 10936 [10838–11037] | −7.7 % |
| backpressure 64 kB in 16 kB steps | 9.40 [9.37–9.41] | 7.05 [7.03–7.09] | −24.9 % | 7.81 [7.79–7.87] | 6.95 [6.92–6.96] | −11.1 % |
| backpressure 20 kB in 4 kB steps | 3.00 [3.00–3.02] | 1.09 [1.07–1.13] | −63.8 % | 2.35 [2.32–2.39] | 1.10 [1.09–1.11] | −53.3 % |
| backpressure 3 kB in 1 kB steps | 0.20 [0.20–0.20] | 0.13 [0.13–0.13] | −34.8 % | 0.22 [0.22–0.23] | 0.15 [0.15–0.15] | −32.4 % |

`send` calls per response are those of the base (one per uncork; two for the 1 MB body).

**End to end**, Node 26 addon, base against the combined tree (all five areas: the parser and the router
contribute too), release builds with each compiler: the `/json` handler of this write-up (`writeStatus` + 7
`writeHeader` + a 120-byte JSON body) and `res.end('Hello World!')`, 16 connections, 9 interleaved rounds:

| scenario | compiler | req/s base | req/s combined | Δ | server CPU ns/req base | combined | Δ |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JSON, 7 headers, × 16 pipelined | gcc | 314 168 [300 255–318 825] | 378 461 [348 554–384 632] | +20.5 % | 3 174 [3 136–3 326] | 2 641 [2 599–2 854] | −16.8 % |
|  | clang | 389 054 [365 983–395 231] | 429 295 [411 727–447 916] | +10.3 % | 2 556 [2 517–2 707] | 2 321 [2 232–2 420] | −9.2 % |
| JSON, 7 headers, no pipelining | gcc | 93 287 [80 428–96 871] | 100 073 [91 229–104 128] | +7.3 % | 10 716 [10 317–12 427] | 9 984 [9 582–10 959] | −6.8 % |
|  | clang | 100 369 [96 690–105 944] | 104 919 [104 015–112 116] | +4.5 % | 9 922 [9 414–10 299] | 9 322 [8 882–9 606] | −6.0 % |
| hello, × 16 pipelined | gcc | 685 252 [676 568–698 247] | 757 755 [732 164–793 117] | +10.6 % | 1 453 [1 432–1 478] | 1 315 [1 260–1 365] | −9.5 % |
|  | clang | 790 924 [761 082–834 551] | 910 540 [836 156–933 829] | +15.1 % | 1 264 [1 198–1 313] | 1 098 [1 071–1 192] | −13.1 % |

Without pipelining the ranges overlap (kernel time dominates): not slower, no measured gain.

**Correctness** — the mock differential of this write-up rebuilt for the combined tree: base and combined headers
driven by the same seeded random scripts over the public response API (status, headers incl. numeric and empty
ones, `write` (chunked), `tryEnd` with partial totals, `end` and `endWithoutBody` with and without closing,
`writeContinue`, `beginWrite`, nested `cork`, socket cork/uncork, the next request on the same socket (pipelining),
bodies 0–300 kB incl. ±200 B around the cork buffer, a send buffer that takes everything / nothing / a random
amount, drain events); compared: every byte the "kernel" accepted
and the split into `us_socket_write` calls, every return value, every `timeout` / `shutdown` / `close`, the response
state, the buffered amount, `pendingRemoval` and the cork state, after every step. 0 mismatches in every build: gcc
`-O2` 1 200 scripts × 2 000 steps (16.6 GB on the wire), clang 18 600 × 2 000 (8.2 GB), gcc `-DUWS_NO_SIMD`
600 × 2 000 (8.3 GB), gcc ASan + UBSan 180 × 2 000 (2.5 GB, no reports after the null-pointer fix above). Two
deliberately broken copies (no backpressure test in `tryCorkReserve`; `erase` one byte short) were caught in 20 of
20 scripts. Raw-socket differential on the real addons (random pipelines of 1–40 requests incl. chunked, `HEAD`-like,
async with and without cork, 1 MB bodies, `tryEnd`, `Connection: close`, HTTP/1.0, malformed requests, split into
random reads): 1 200 connections, about 114 MB of responses per side, byte-identical except 4 connections that
ended in a TCP reset — in each the shorter stream is an exact prefix of the longer one, and the same seeds differ the
same way between two copies of the base server, so these differences are the client losing buffered bytes to the
reset, not the server.
