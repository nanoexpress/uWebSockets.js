# Portability: the other targets of CI

CI builds the addon for Linux on x64 and arm64, for macOS on x64 and arm64 and for Windows on x64, each for
Node 22, 24 and 26, and runs the C++ tests of `uWebSockets/` on Linux and macOS. The code was written and
measured on Linux x64. This write-up is about what differs on the other targets, and what was done about it:

1. x64 processors without AVX2, BMI2 or FMA, which the addon is compiled for, now get an error that says so;
2. two comparisons read a byte from 0x80 up otherwise where `char` is unsigned (Linux on arm64), and with clang,
   which CI builds with, the address of a short PROXY header ended in bytes that nothing had written;
3. a lone surrogate in a JavaScript string was written as bytes that are not UTF-8;
4. what was compiled and run for each target, and what could not be shown here;
5. musl libc (Alpine), for which there was no binary: there is one now, and the package takes it there.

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
| Linux x64, musl | the release build with clang 18 for `x86_64-linux-musl` and Alpine's libstdc++, Node 22, 24 and 26 (section 5) | the test line of CI on Node 22, 24 and 26 for musl; Express's tests and the harness, `security.js`, `cluster.js` and `lifecycle.js` | Alpine's own toolchain, which CI would build with; arm64 |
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

## 5. musl libc (Alpine)

The addon was built for glibc only. On Alpine, whose libc is musl, the package was Express on node:http without the
addon (`express-node-http.md`, "Where the addon does not load"), and where gcompat is installed musl's `dlopen`
loaded the binary for glibc and the process died with SIGSEGV inside it, on Node 22, 24 and 26: no JavaScript can
catch that. Now `build.c` builds `uws_linux_<arch>_musl_<abi>.node` on musl, and `src/index.js` asks a Node.js built
for musl for that binary, and never for the one for glibc.

**Telling musl.** What matters is the C library the running Node.js is built for, not the files of the system: a
Node.js for musl loads a binary for musl only, whatever else is installed. Node.js puts `RTLD_DEEPBIND` into
`os.constants.dlopen` where the C library defines it, and musl does not: it is there in the builds of Node.js 22.23,
24.23 and 26.15 for glibc and missing in those for musl. The ways to tell, as the first call of a fresh process on
glibc (medians of 41 interleaved rounds, Node 26; Node 22 within 0.03 ms):

| Test | Time | Wrong where |
| --- | --- | --- |
| `existsSync('/lib/ld-musl-x86_64.so.1')` | 0.071 ms (0.065–0.079) | glibc with Debian's `musl` package; a musl whose loader is elsewhere (Nix, or Alpine's files under another folder, as here) |
| the ELF interpreter of `process.execPath`, in its first 4 kB | 0.129 ms (0.118–0.167) | Node.js started by running the loader, as `ld-musl-x86_64.so.1 node` (`execPath` is the loader then) |
| `'RTLD_DEEPBIND' in require('os').constants.dlopen` | 0.267 ms (0.259–0.827) | — |
| `/proc/self/maps` names musl's loader | 0.29 ms (measured before) | where `ld-musl-*` is a link to `libc.so` (Void, Nix) |
| `process.report.getReport().header.glibcVersionRuntime` | 13.6 ms (measured before) | — |

The third is the cheapest that is right everywhere, with gcompat and with Debian's `musl` too, as it asks the Node.js
binary itself. It costs the load of `os`, which the Express layer loads at the first `express()` anyway. Before and
after on glibc, the same 41 interleaved rounds:

| Node.js | `require()` before | after | `require()`, then `express()` before | after |
| --- | --- | --- | --- | --- |
| 26.15 | 5.82 ms (4.52–6.43) | 5.93 (5.47–6.54) | 28.24 (27.54–32.07) | 28.40 (27.80–29.62) |
| 22.23 | 3.96 (3.71–4.25) | 4.35 (4.07–4.65) | 35.15 (30.73–37.25) | 35.33 (30.56–36.84) |

So `require()` alone takes 0.1 to 0.4 ms more (two more calls of 41 rounds: +0.37 and +0.42 ms on Node 26, +0.39
and +0.44 on Node 22), an application of Express no more than the spread. On macOS and Windows nothing changes.

**The build.** `build.c` adds `_musl` to the name where the C library is not glibc (`__GLIBC__` undefined), and
compiles with the `clang` of the Alpine release (3.25 packages clang 20 to 23, none of version 18). Node.js for musl,
Alpine's and the unofficial builds, is linked with libstdc++: so is the addon, statically as on glibc, since the
`std::shared_ptr` of V8's API has to match. BoringSSL and lsquic, which `setup.sh` fetches built for glibc, are built
from source: BoringSSL needs nothing more (its assembly is pregenerated in `gen/`; Go and Perl only for its tests),
lsquic needs zlib's header and `<sys/queue.h>`, which musl does not have (Alpine's `bsd-compat-headers`, or the copy
in lsquic's `src/lshpack/compat/queue`).

Two ways were weighed:

- **zig's clang 18** (`zig c++ -target x86_64-linux-musl`), on a glibc machine. It is how the binaries were built
  here, BoringSSL from `gen/sources.json` and lsquic from its list of sources, without CMake (`.tools/rebuild.sh`,
  `TOOLCHAIN=musl`). But zig brings libc++, not libstdc++: Alpine's `libstdc++-dev` and `libgcc` have to be unpacked
  beside it and given with `-nostdinc++ -I`, outside the system headers, where clang 18 stops at `<cmath>` of
  libstdc++ 15 (`-Wno-invalid-constexpr`) and BoringSSL's `-fno-exceptions` at `<bits/nested_exception.h>`; and
  `libgcc_s` is linked dynamically, as Alpine's `libgcc-static` has no `libgcc_eh.a`. In CI: a compiler to
  download, Alpine's packages fetched by URL (Alpine removes superseded versions from its mirrors, so pinned URLs
  break), and CMake taught a compiler with arguments.
- **Alpine's own toolchain, in a container.** `build.c` runs as on Ubuntu: gcc for BoringSSL and lsquic through
  CMake, clang for the addon (LTO through the linker plugin of LLVM, whose package Alpine's clang depends on),
  libstdc++ and libgcc linked statically. The tests run on Alpine's Node.js 26, and arm64 comes from the same job on
  the arm64 runner, natively. It is the job `build-musl` of `.github/workflows/build.yml` (container `node:26-alpine`,
  x64 and arm64). It was not run here: this machine has no container runtime.

**The guards made for glibc.** `-march=x86-64-v3` is a flag of the compiler: the same code on musl. The level in
`.note.gnu.property` is read by the `dlopen` of glibc only: musl loads the addon on any processor (and zig's linker
writes no level anyway). There the constructor of `src/ProcessorCheck.h` speaks, as on macOS: priority 101, which the
linker sorts first into `.init_array` and musl runs in order, and `sigsetjmp` and `siglongjmp` out of the SIGILL
handler, which musl has as glibc does. `tests/processor.js` passes on musl with the four copies that have `ud2` in
place of an instruction; it takes the binary for musl there, and leaves out the check of the level.

**What differs on musl.** Nothing the suites see. Run on the musl builds of Node.js with Alpine 3.25's loader and
libraries (the loader and Node.js only, from the unofficial builds), against the same on glibc:

| | musl | glibc |
| --- | --- | --- |
| the test line of CI, 15 files (Node 26, 24, 22) | pass, pass, pass | pass, pass, pass |
| Express's tests, `tests/express/run.js` (Node 26, 24, 22) | 1261 / 1261 each | 1261 / 1261 each |
| the harness, `tests/express/compat/run.js` (Node 26, 24, 22) | 198 the same and 10 as `known.js` says; 198 and 10; 195 and 13 | the same |
| the harness over TLS (Node 26) | 194 the same, 14 as `known.js` says | the same |
| `tests/express/security.js` (Node 26) | 73 passed, 2 known and skipped | the same |
| `tests/express/cluster.js`, `lifecycle.js` (Node 26) | 16 / 16; 44 passed, 5 skipped | the same |

The output of the test line differs from glibc's only in addresses, times and random seeds. The usual places, one by
one:

- `sendfile`: the system call itself on both. `tests/sendfile.js` passes its 863 cases.
- `getaddrinfo`: musl reads `/etc/hosts` and `resolv.conf` and knows no nsswitch. `listen()` with no host and with
  `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `::` and `ip6-localhost` answers on the same addresses as on glibc, and
  fails alike for a name that does not resolve.
- Stacks: the default of musl for a thread is 128 kB. The addon starts no thread. `uWS.readFile` works on libuv's
  pool, whose threads libuv gives the stack limit of the process on musl too (eight stacks of 8 MB in the maps of a
  process on musl, nine on glibc), and worker threads get Node.js's own size. `uWS.json` validates, compiles and gets
  at a depth of 10³ to 10⁶ with the results it has on glibc, on the main thread and in a worker.

**Speed.** `benchmark/express`, text and json, on the server of this package (uws-express) and on the uWS app of the
benchmark (uws), with the binaries built here (clang 18 for both C libraries), glibc's Node.js and musl's in one
call, interleaved, the order turning each round; requests per second, medians with min–max, and the instructions of
the server per request:

| | glibc | musl | instructions, glibc → musl |
| --- | --- | --- | --- |
| text, uws-express, call 1 (7 rounds) | 59 010 (55 992–64 365) | 57 421 (55 568–59 774) | 21 325 → 22 373 (+4.9 %) |
| text, uws-express, call 2 (9 rounds) | 55 571 (23 805–56 949) | 56 152 (50 981–58 837) | 21 387 → 22 426 (+4.9 %) |
| text, uws, call 1 | 129 365 (127 543–131 952) | 123 627 (119 538–128 782) | 6 050 → 6 307 (+4.2 %) |
| text, uws, call 2 | 118 024 (77 608–122 012) | 114 041 (107 610–117 361) | 6 050 → 6 308 (+4.3 %) |
| json, uws-express, call 1 (7 rounds) | 54 803 (53 469–56 036) | 51 923 (49 831–53 177) | 25 112 → 26 183 (+4.3 %) |
| json, uws-express, call 2 (9 rounds) | 45 401 (44 220–47 732) | 49 003 (45 994–51 178) | 25 468 → 26 365 (+3.5 %) |
| json, uws, call 1 | 109 258 (103 036–111 379) | 98 676 (91 646–103 422) | 7 951 → 8 591 (+8.0 %) |
| json, uws, call 2 | 97 618 (95 725–100 129) | 94 800 (85 346–96 667) | 7 951 → 8 591 (+8.0 %) |
| json, uws, call 3 (7 rounds) | 104 251 (96 607–105 945) | 105 498 (102 145–107 160) | 7 951 → 8 591 (+8.0 %) |
| json, node:http alone, call 3 | 31 868 (25 413–32 538) | 29 119 (27 773–29 695) | 38 807 → 38 364 (−1.1 %) |

Between calls the requests per second move by up to 17 % (json on uws-express, glibc: 54 803, then 45 401), more
than musl and glibc differ by: musl serves between 10 % fewer and 8 % more. What holds from call to call is 3.5 to
8 % more instructions per request on musl in the addon's paths.

The allocator does not explain them: these requests do not allocate. A preload that counts `malloc`, `calloc`,
`realloc`, `aligned_alloc`, `posix_memalign` and `free`, with the count of a run of 1 s taken from one of 5 s, finds 0
to 0.02 calls per request for both servers and both scenarios, on musl as on glibc. musl's allocator costs much more
per call: a `malloc` and its `free`, one at a time and with 64 blocks live, in ns (one thread, medians of three
interleaved runs):

| Size | glibc, one at a time | musl | glibc, 64 live | musl |
| --- | --- | --- | --- | --- |
| 16 B | 12.4 | 313.5 | 19.8 | 45.8 |
| 64 B | 11.7 | 330.4 | 19.5 | 184.5 |
| 256 B | 11.6 | 277.4 | 36.9 | 528.8 |
| 1 kB | 11.7 | 107.2 | 35.0 | 1 510.6 |
| 4 kB | 35.7 | 249.7 | 1 161.0 | 3 557.0 |
| 64 kB | 39.8 | 12 919.5 | 2 318.6 | 11 817.4 |

At 0.02 calls per request that is under 10 ns of a request of 10 to 20 µs. An application that allocates in native
code on each request would feel it; these do not. Where the extra instructions come from was not taken apart: Node.js
for musl is compiled by gcc and the official one for glibc by clang, and musl's `memcpy`, `memchr` and `strlen` are
simpler than glibc's.

**Size.** The binaries for musl are 7.66 MB each (2.72 MB compressed as git stores them), against 8.07 MB (2.94 MB)
for those for glibc built the same way. On the `binaries` branch x64 and arm64 for Node 22, 24 and 26 make six more
files: about 46 MB more in the tree and about 16 MB more for each commit of the workflow (before git's deltas). Whether
to ship them is the owner's decision.

Not checked here: the workflow and Alpine's own toolchain (no container runtime); arm64 musl, built and run; a real
Alpine root as `/`, where Alpine's loader and libraries ran on this machine's kernel from another folder.
