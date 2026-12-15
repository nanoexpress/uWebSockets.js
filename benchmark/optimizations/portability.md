# Portability: the other targets of CI

CI builds the addon for Linux on x64 and arm64, for macOS on x64 and arm64 and for Windows on x64, each for
Node 22, 24 and 26, and runs the C++ tests of `uWebSockets/` on Linux and macOS. The code was written and
measured on Linux x64. This write-up is about what differs on the other targets, and what was done about it:

1. x64 processors without AVX2, BMI2 or FMA, which the addon is compiled for, now get an error that says so;
2. two comparisons read a byte from 0x80 up otherwise where `char` is unsigned (Linux on arm64), and with clang,
   which CI builds with, the address of a short PROXY header ended in bytes that nothing had written;
3. a lone surrogate in a JavaScript string was written as bytes that are not UTF-8;
4. what was compiled and run for each target, and what could not be shown here.

"The base" is `240f8a17` (submodule `9518466`); the measurements compare with it. Everything was checked again
on `a605ab3b` (submodule `c051727`), which brings the HTTP/1.1 items of `http-protocol.md` and `uWS.readFile`
(`src/FileReader.h`).

Machine: Intel Xeon E5-2696 v3 (Haswell), Linux 6.12, glibc 2.41, GNU ld 2.44, gcc 14.2. Node 22.23, 24.23 and
26.15. The other targets were compiled by clang 18.1 (that of zig 0.13) with the headers of each target, and arm64
code ran under qemu-user 10.0 (Debian's).

## 1. x64 processors without AVX2

On x64 the addon is compiled for x86-64-v3 (`-march=x86-64-v3` in `build.c`): AVX2, BMI2 and FMA, which every
Intel processor since Haswell (2013) and every AMD processor since Excavator (2015) has. On an older one, or in a
virtual machine that does not pass them on (QEMU's default models `qemu64` and `kvm64` among them), the first such
instruction ended the process with `Illegal instruction` and exit code 132, at `require()` or at a later call.
Nothing said why, and no application could catch it.

The guard has two parts.

**The level that dlopen checks.** On Linux the addon is linked with `-Wl,-z,x86-64-v3`. GNU ld (2.36 and later)
then writes into the addon that it needs x86-64-v3 (`GNU_PROPERTY_X86_ISA_1_NEEDED` in `.note.gnu.property`).
dlopen of glibc 2.33 and later compares that with the processor and refuses the addon before any of its code
runs: `require()` throws `… CPU ISA level is lower than required`. `src/index.js` puts a sentence in front of that
message. The application can catch the error.

**The constructor.** `src/ProcessorCheck.h`, included by `src/addon.cpp`, runs before any other code of the
addon, and is itself compiled for any x64 processor (`target("arch=x86-64")`). It runs one AVX2, one BMI2 and one
FMA instruction under a SIGILL handler of its own, and puts back the handler that was there. If one of them is
missing, it writes one line to stderr that names what is missing and ends the process with exit code 1 (`_exit`,
so that nothing of the addon runs after it).

It comes first because of its priority, 101, the first one that is not reserved: on ELF the linker puts it ahead of
every constructor without one. Mach-O keeps no priority between objects, but the compiler sorts the constructors
of one object by it, and `addon.cpp` is the only source of the addon that has constructors: in the code compiled
for macOS x64 the guard is the first of its two (read from the objects, not run).

Why both: the level costs nothing and gives an error to catch, but only Linux with glibc 2.33 or later checks it,
and only GNU ld writes it (LLD does not). Mach-O has no such level. The constructor works wherever the addon runs
on x64, but a constructor cannot make the load fail, so it can only end the process. It tests by running the
instructions, not by what CPUID lists: an emulator or a virtual machine can run more than it lists.

Windows is built for any x64 (`build_windows` has no `-march`), and arm64 always has NEON: there is no guard there.

What the user sees:

| Where | What happens |
| --- | --- |
| Linux, glibc 2.33 or later | `require()` throws `uWebSockets.js cannot run here: on x64 it needs a processor with AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator), which this one or the virtual machine lacks.`, followed by glibc's message |
| macOS; an older glibc; an addon linked without the level | stderr gets `uWebSockets.js cannot run here: the processor or the virtual machine lacks AVX2 BMI2 FMA. On x64 it needs AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator).`, exit code 1. The line names only what is missing |
| Before | `Illegal instruction`, exit code 132 |

How it was shown without such a processor: Node 22, 24 and 26 ran under qemu-x86_64 (user mode) with processor
models that lack AVX2 (`qemu64`, `kvm64`, `Nehalem`, `IvyBridge`) and got the error to catch from the addon as
`build.c` links it, and exit code 1 with the line from the same addon without its level. With `max` less AVX2,
BMI2 or FMA, the line names that one. `Haswell` and `max` load the addon. `tests/processor.js` does the same on any
x64 processor with copies of the addon: in some, the instructions the guard tries are replaced by `ud2`, which no
processor runs; in another, the level is raised to one no processor has.

Startup: the median time of `require()` of the addon alone and of the package, 150 fresh processes per side,
base and guard interleaved in the same run:

| Node | addon, base | addon, guard | package, base | package, guard |
| --- | --- | --- | --- | --- |
| 22 | 1.951 ms | 1.923 ms | 2.878 ms | 2.886 ms |
| 24 | 2.150 ms | 2.266 ms | 4.003 ms | 4.097 ms |
| 26 | 3.471 ms | 3.439 ms | 4.468 ms | 4.519 ms |

The 10th and the 90th percentile are about 2 ms apart, so these medians move by ±0.1 ms on their own: no
difference is measured. Timed directly, the guard takes 1.3 µs, and 2.7 µs as the first thing in a fresh process.

**The risk: virtual machines that hide AVX2.** glibc takes the level of the processor from CPUID. A virtual
machine can hide AVX2 from CPUID and still run it, for one a VMware cluster that presents an older processor
generation (EVC) on newer hosts. There the addon ran before, and now dlopen refuses it. The constructor alone would
let such a machine pass, as it runs the instructions. If that case matters more than an error the application can
catch, dropping the level from `build.c` (its `level` variable) leaves the constructor in place.

## 2. `char` is unsigned on Linux arm64

On Linux on arm64 `char` is unsigned. On every other target of CI it is signed: x64 everywhere, and arm64 on
macOS, whose ABI makes it signed. A byte from 0x80 up is a number from 128 up there, where on x64 it is negative.
Two comparisons gave another answer on Linux arm64:

| Where | Input | x64 | Linux arm64, before | Now, everywhere |
| --- | --- | --- | --- | --- |
| `HttpParser.h`, the method of the request line: `while (data[0] > 32) data++;` | `G\xC3\x89T / HTTP/1.1` | 400 | accepted, with the method `G\xC3\x89T` | 400 |
| `QueryParser.h`, the table of hex digits that decodes `getQuery`: `(char) c - '0'` | `?a=%\xff\xff` | `\xbf` | `H` (0x48) | `\xbf` |

Both now say `(signed char)`, which keeps what x64 did. `tests/HttpParser.cpp` and `tests/Query.cpp` have the two
inputs; on arm64 both failed before the change.

All other comparisons of bytes give the same answer on both kinds of target: they compare with an ASCII character
for equality, or with a range inside 0–127 that a byte from 0x80 up is outside of either way, or they read
`unsigned char`. For the code of the HTTP/1.1 items:

| Code | Why a byte from 0x80 up does the same on both |
| --- | --- |
| `isOtherTarget`, the scheme of an absolute URL and `*` | `c \| 32` is negative or from 0xA0 up: never in `a`–`z` |
| `hasToken`, the tokens of `Connection` | `a == b` with an ASCII token; `a >= 'A' && a <= 'Z'` is false either way |
| `endsInChunked`, `noteFraming` | `(a \| 32) == b` with an ASCII letter or `-`: false either way |
| chunk sizes, extensions and trailers (`ChunkedEncoding.h`) | `unsigned char` throughout |
| the version byte (`HTTP/1.0`) | `== '0'` |
| the authority of an absolute URL | ranges inside 0–127 and a search in an ASCII set: refused either way; the target ends at the first byte above 126 before it gets there |
| field names, and the trims of field values | `unsigned char` |

**How it is checked.** `uWebSockets/tests/Portability.cpp` feeds the parsers the same random input on every
build, whatever the compiler, and prints digests of all they give back. It covers the request parser (HTTP/1.0
heads with and without headers, absolute URLs and their authority, `*` with OPTIONS and with other methods, heads
around 16 KiB and around 98 and 1000 headers, two Content-Length or Transfer-Encoding, chunk sizes, extensions and
trailers, a CR or LF alone, input in pieces down to single bytes, a pause at the end of a request), the chunk
grammar alone, the tokens of `Connection`, the query, the UTF-8 validator, WebSocket frames, the router, and the
fields of WebSocket extensions and multipart. Now and then any byte, 0x80 and up included, replaces one of the
input. The Makefile of the tests builds it three times on x64 and requires the same output: with SSE2, with
`-DUWS_NO_SIMD -funsigned-char` (the code Linux on arm64 takes) and with AVX2.

32 faults were planted in the parsers, one at a time, most of them in the code of the HTTP/1.1 items: it caught
each of them. Among them: a comparison made to depend on the sign of `char`, which only the build with unsigned
`char` catches, and faults in the vector loops, which only the builds with that loop catch.

**A difference between compilers.** Over 100 000 rounds the digests of gcc and clang differed, in the PROXY header
that a proxy can send at the start of a connection (`ProxyParser.h`, compiled into the addon). In a header of
version 2 whose block of addresses is shorter than its family needs (10 bytes where IPv6 needs 36), the source
address was the 10 bytes, 2 zeros and 4 bytes that nothing had written, and the port 2 such bytes: what
`res.getProxiedRemoteAddress()`, its text form and `res.getProxiedRemotePort()` give. The parser initializes the
union of the addresses with `= {}`, which gcc does by zeroing all of it and clang by zeroing its first member, the
12 bytes for IPv4. CI builds every target with clang, and the memory of a socket can hold what an earlier
connection left there. The parser now zeroes the whole union before it copies the block.
`uWebSockets/tests/ProxyParser.cpp` checks the address and the port in memory filled beforehand; before the change
it failed with clang on x64 and on arm64. After it, gcc and clang give the same digests over 100 000 rounds.

## 3. Lone surrogates

A JavaScript string can hold one half of a surrogate pair alone. Node writes it as U+FFFD, `EF BF BD`
(`Buffer.from`, `TextEncoder`, `node:http`). The addon wrote it as the 3 bytes of its code unit, `ED A0 80` for
U+D800, as V8 does without `kReplaceInvalidUtf8`; its own encoder did the same. Those bytes are not UTF-8: a
client or a proxy that checks UTF-8 refuses them, and a WebSocket client has to close the connection on a text
message that holds them (RFC 6455 8.1).

Now every place where the addon makes bytes for the wire out of a string writes `EF BF BD` for a lone surrogate:

- `NativeString` (`src/Utilities.h`): its encoder (Node 24 and 26 on x64), and V8's write with
  `kReplaceInvalidUtf8` (V8 14) or `REPLACE_INVALID_UTF8` (V8 12 and 13) where V8 writes the string: every string
  on Node 22 and on arm64, strings over 43 690 units on Node 24 and 26;
- `ws.send` of a short two-byte string (`src/WebSocketWrapper.h`, Node 22 and arm64): the same flag.

That covers the response (`writeStatus`, `writeHeader`, `write`, `end`, `tryEnd`, the body of `respond`, the key,
protocol and extensions of `upgrade`), the WebSocket (`send`, `ping`, the reason of `end`, the three fragment
methods, `publish`, the topics of `subscribe`, `unsubscribe` and `isSubscribed`), `app.publish` and `uWS.etag`.
The heads given to `respond`, `writeHead` and `writeInterim` take Latin-1 only and throw on anything else, so no
lone surrogate gets out there. The Bun adapter writes the same bytes. `tests/strings.js` checks all of these
against `Buffer.from`, and 20 000 random strings of any code unit besides.

The encoder looks for a surrogate only once the test for an ordinary 3-byte character has failed, so that text
without surrogates takes one test, as before. Written the other way round, the fix cost 3–4 % on dense two-byte
text.

Cost: ns per `app.publish` of a string to a topic that nobody has (the string goes through `NativeString`, and
nothing is sent), 15 rounds, interleaved with an identical copy of the fixed addon as a control (A/A: the copy
against the fix):

| Text | Node | base | fix | fix vs base | A/A |
| --- | --- | --- | --- | --- | --- |
| two-byte, 40 characters | 26 | 166 (112–196) | 165 (133–208) | −0.9 % | −0.6 % |
| two-byte, 1000 | 26 | 2050 (2039–3134) | 2052 (2038–2072) | +0.1 % | +0.1 % |
| JSON with non-ASCII text, 8 records | 26 | 500 (391–902) | 499 (389–513) | −0.2 % | −1.7 % |
| two-byte, 100 000 | 26 | 374 999 (373 336–388 108) | 388 520 (387 509–404 841) | +3.6 % | +0.0 % |
| two-byte, 40 | 24 | 167 (108–235) | 164 (109–230) | −1.8 % | +1.8 % |
| two-byte, 1000 | 24 | 2057 (2046–2130) | 2056 (2046–2128) | −0.0 % | +0.1 % |
| JSON with non-ASCII text | 24 | 512 (388–556) | 516 (389–531) | +0.9 % | +0.1 % |
| two-byte, 100 000 | 24 | 316 969 (313 846–325 592) | 326 071 (323 427–337 561) | +2.9 % | −0.2 % |
| two-byte, 40 | 22 | 181 (177–254) | 187 (179–223) | +3.2 % | −2.5 % |
| two-byte, 1000 | 22 | 2128 (2116–2290) | 2223 (2208–2509) | +4.5 % | +1.0 % |
| JSON with non-ASCII text | 22 | 817 (800–874) | 817 (806–834) | +0.0 % | −0.6 % |
| two-byte, 100 000 | 22 | 322 872 (314 850–394 329) | 323 908 (320 922–353 239) | +0.3 % | +0.6 % |

End to end on Node 26, server CPU time per request or message, 9 rounds: a JSON response with non-ASCII text to
16 connections with 16 pipelined requests each, 4192 (4129–4662) → 4144 (4046–4214) ns, −1.1 %; a WebSocket reply
of two-byte text on 16 connections, 8784 (8490–9608) → 9025 (8527–9320) ns, +2.7 %. Both are inside the spread.

So through the encoder (Node 24 and 26 on x64, strings up to 43 690 units) the fix costs nothing that can be
measured. Where V8 writes the string, dense two-byte text costs up to 4.5 % more: that is what V8 takes for
writing the bytes `Buffer.from` writes.

## 4. What was compiled and run

| Target | Compiled | Run | Not shown here |
| --- | --- | --- | --- |
| Linux x64 | the release build with gcc 14 and with clang 18, Node 22, 24 and 26 | the JavaScript suites on Node 22, 24 and 26 and on Bun, `tests/readfile.js` among them; the C++ tests; `tests/processor.js`; parts under ASan and UBSan | — |
| Linux arm64 | every native source of the release build with the flags `build.c` gives, for Node 22, 24 and 26 (`src/FileReader.h` in `addon.cpp` included) | the C++ tests under qemu-user on a Cortex-A53 model, with and without UBSan, Portability with 100 000 rounds: the same output as on x64. The part of `src/Json.h` that needs no V8, on the calls `tests/json.js` makes. The JavaScript suites, `tests/readfile.js` among them, on an x64 addon with the code arm64 takes (`-DUWS_NO_SIMD -funsigned-char`: no SSE2 or AVX2 loops, strings written by V8, `char` unsigned) | the addon on an arm64 processor |
| macOS arm64 | every native source, Node 22, 24 and 26 (`arm64-apple-macos12`, libc++) | — | the link by Apple's linker; any run, `tests/readfile.js` included |
| macOS x64 | the same for `x86_64-apple-macos12` with `-march=x86-64-v3` | the guard, as on Linux without the level (section 1) | the link; any run, the guard on macOS and `tests/readfile.js` included |
| Windows x64 | every native source, Node 22, 24 and 26, for `x86_64-windows-gnu` with the headers of mingw in place of Microsoft's; the functions of V8, Node.js and libuv the objects call (those of `src/FileReader.h` among them), against the exports of each `node.lib` | the JavaScript suites, `tests/readfile.js` among them, on an x64 addon with the vector code of Windows x64 (no `-march`: SSE2 without AVX2), on Linux; Portability with the choices clang makes for the MSVC target (`-fgnuc-version=0`) | Microsoft's C++ library and C runtime, clang 20 of the runner, `-fms-runtime-lib=static`, the link, any run on Windows (`tests/readfile.js` and the `_WIN32` side of `src/FileReader.h` included) |

For every target, and every Node.js where it applies: no warning in our code that Linux x64 does not give (one in
lsquic's Windows headers, upstream), no symbol of ours that nothing defines, and the poll events of `AsyncSocket.h`
checked at compile time against those of the backend uSockets is built with: libuv for the addon on every target,
and what `libusockets.h` picks for the tests and examples (epoll on Linux, kqueue on macOS, libuv on Windows); in a
copy of `AsyncSocket.h` with the value of epoll for every backend, or with the value chosen by the system instead
of the backend, that check fails for exactly the builds that would get the wrong one. In numbers: 185 compiles
(each source `build.c` compiles, for each target and Node.js), 346 to 371 symbols per target and Node.js left to
the system and to Node.js, none of them ours, and in each `node.lib` all of the 152, 157 and 151 functions the
Windows objects call for Node 22, 24 and 26.

`uWS.readFile` (`src/FileReader.h`) is compiled into `addon.cpp`, so it is in every compile above. What in it
depends on the target:

| What | Where it differs | How it was checked |
| --- | --- | --- |
| `Isolate::GetContinuationPreservedEmbedderData` and `Set…` (Node 22 and 24) | V8 12.4 and 13.6 have both, not deprecated; V8 14.6 (Node 26) deprecates them, where the code does not call them | compiled with the headers of each Node.js, with the deprecation warnings of V8 and Node.js turned on: none; `tests/readfile.js` runs with the async context frame on and off on each |
| the times of a stat through `unsigned long` (`_WIN32`) | as Node reads them on Windows, where the seconds of libuv are a 32-bit `long` | compiled for Windows, not run |
| `S_IFMT`, `S_IFREG` | on Windows, names that Microsoft's C runtime declares only when `__STDC__` is not defined (`_CRT_INTERNAL_NONSTDC_NAMES`, which libuv's `uv/win.h` relies on too); clang for the MSVC target does not define it in C++ | compiled with the headers of mingw, which declare them |
| `UV_FS_O_NONBLOCK`, `UV_FS_O_NOCTTY` | libuv defines both on every system: 0 on Windows, and where the system has no such flag | the headers of each Node.js |
| `std::min`, `std::unique_ptr` | not included by the file itself | the file compiled alone, for every target and Node.js: they come with `<string>` and `v8.h`, in libstdc++ and in libc++ (Microsoft's library not tried) |

`tests/readfile.js` skips by itself what needs Linux or a Unix: the descriptors of `/proc/self/fd` (Linux only),
FIFOs (not on Windows, and only if `mkfifo` runs), `/dev/null` (not on Windows) and file modes (not on Windows,
not as root). It makes symbolic links at its start on every system: on Windows that takes the right to make them
(an administrator, or Developer Mode), and without it the test fails there instead of skipping those cases.

Where the code branches on the architecture, x64 takes one side. How the other side was run:

| Where | The other side | Taken by | Run by |
| --- | --- | --- | --- |
| `HttpParser.h`: SSE2 (and AVX2 for field values) in the scans of field names, the target, field values and the header loop | 8 bytes at a time | arm64 | Portability on arm64 and with `-DUWS_NO_SIMD` |
| `HttpParser.h`: words with a count of trailing zeros (gcc and clang, little-endian) | byte loops | no target of CI (MSVC's own compiler, big-endian) | Portability with `-U__BYTE_ORDER__` (gcc, ASan and UBSan): the output of the words, over 100 000 rounds too |
| `QueryParser.h`: SSE2 and AVX2 blocks | scalar | arm64 | Query and Portability on arm64 |
| `HttpRouter.h`: 8 bytes at a time with `__GNUC__` | byte compare | Windows (clang for MSVC defines no `__GNUC__`) | HttpRouter and Portability with `-fgnuc-version=0` |
| `WebSocketProtocol.h`: the AVX2 UTF-8 validator | scalar | arm64, Windows | Portability on arm64 and with `-fgnuc-version=0` |
| `Utilities.h`: the encoder of `NativeString` | V8's write | arm64, Node 22 | the arm64 variant of the addon; Node 22 |
| `Utilities.h`: the 32-byte AVX2 step of the encoder | SSE2 only | Windows x64 | the Windows variant of the addon |
| `WebSocketWrapper.h`: the two-byte path of `ws.send` | compiled only without the encoder | arm64, Node 22 | the arm64 variant; Node 22 |
| `ProxyParser.h`: byte order at run time | — | — | Portability on arm64 (PROXY headers) |
