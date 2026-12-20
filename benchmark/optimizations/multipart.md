# Forms and uploads (`multipart`)

Area: `multipart/form-data` read by the package itself. New: `express.multipart()` (`src/express/lib/multipart.js`), a
middleware with the interface and the results of multer 2.5.0, and `uWS.readForm()` (`src/express/lib/read-form.js`), the
same for the raw API. Both stand on one reader (`multipart-reader.js`) and one parser, which exists twice: in C++
(`src/MultipartParser.h`, with `src/FormReader.h` between it, V8 and libuv) and in JavaScript (`multipart-parser.js`) for
Bun and for where the addon does not load. Also a few lines in `src/express/http.js` and `src/bun.js`, `docs/index.d.ts`,
`tests/uploads.js`, `tests/express/multipart*.js` and `benchmark/multipart.js`.

Base: `c267d242` with `uWebSockets` at `269eb93`, and what is queued on them (trees `776854f8` and `9c6c09e8`). Engines:
Node 26.15, 24.23 and 22.23, Bun 1.4.5. Measured with release builds (`-O3 -flto`, x86-64-v3) of clang 18, the release
compiler. Kernel 6.12. Both names are proposals.

## As merged

Merged onto the queue as it stood after `http.createServer(app)` (entry 052). In `src/express/http.js` the reader's
`_feed()` and `cutOff()` sit beside the queue's lazy body; `addon.cpp`, `HttpRequestWrapper.h` and the export lists keep
both sides. Measured on the merged tree, Node 26, release build, three rounds; server CPU per request, µs, median (min–max):

| | 5 text fields | 100 kB and 2 fields, to memory |
| --- | ---: | ---: |
| Express + multer | 244 (238–248) | 459 (456–461) |
| this package + multer | 178 (175–179) | 312 (311–329) |
| `express.multipart()` | 55.7 (55.6–56.4) | 157 (148–179) |
| raw API: `readForm()` | 30.5 (29.9–33.1) | 127 (116–127) |

A request without a form costs what it did: text, `express.json()`, `urlencoded()`, `text()`, `raw()` and a body that
nobody reads are within −0.2 to +0.4 % of the tree before in instructions per request.

Checked on the merged tree: `tests/uploads.js` on Node 26, 24, 22 and Bun; `multipart.js`, `multipart-forms.js` and
`multipart-parsers.js` on Node 26, `multipart.js` on Node 22 and Bun with no difference from multer; Express's suite
1,261 of 1,261 on Node 26, 1,251 on Bun as before; 323 of 326 scenarios and the 3 known; `body-after-head.js` on Node 26
and 22, `response-random.js`, `compression.js`, `tier-up.js` and `garbage.js`; the typings.

**For the owner to decide:** the names `express.multipart()` and `uWS.readForm()` (proposals); the default limit for
names that nest (1,000 objects and arrays, or 4 per field, then `LIMIT_FIELD_NESTING`; multer has none); 1 MiB of files
per form that wait for a slow receiver; `ABORTED` in the place of an earlier error (which becomes its `cause`); and that
closing the review's findings cost the file of 100 kB to memory 207 → 231 µs (+12 %, up to +21 % in an earlier round).

## In short

- **What multer gives, for less.** CPU of the server per request on Node 26: a form of five text fields takes 66 µs, with
  multer 192 µs on this package and 274 µs on Express; a file of 100 kB into memory 250 µs, with multer 327 and 547 µs; a
  file of 8 MB to the disk 11.1 ms, with multer 15.3 and 27.0 ms.
- **On the raw API** `readForm()` takes 34 µs for that form, as `getParts()` does, and busboy, fed by hand, 96 µs.
- **An upload of any size in the same memory.** 4 GiB to the disk add 3 to 4 MB to the process, 77 MB with multer. A slow
  disk holds back its client and nobody else.
- **What a form costs is bounded**, with no limit set: many small files on a slow disk, a receiver that takes its time, names
  that nest and uploads that are cut off no longer grow the process with what clients send.
- **Compared with multer** on generated forms, 100,800 of them on Node 26: no difference but those listed below, which are
  deliberate.
- **An independent review found 11 defects**, two of them critical. All are closed, each with a test that fails on the code
  before: see "What a review found".
- A request without a form costs what it did.

## What there was

An application that takes forms uses multer, which parses with busboy in JavaScript. On this package that works, and costs
what the first table says. `uWS.getParts()` parses a body that is whole in memory: nothing for an upload that is larger than
the memory allows, and it knows no limits. An upload on the raw API was a recipe, and the one that is passed around stores
wrong bytes: `fileStream.write(Buffer.from(chunk))` in `onData` keeps memory that is only valid during the call.

## The two interfaces

`express.multipart(options)` is `multer(options)`: `single()`, `array()`, `fields()`, `none()`, `any()`, `diskStorage()`,
`memoryStorage()`, `MulterError`, all options, and storage engines written for multer. What is the same is what the
differential test below compares; what is not is listed under "Where it differs from multer".

```js
uWS.readForm(res, req.getHeader('content-type'), {
  limits: { fileSize: 100e6, files: 10 },
  field(name, value) {},
  file(file) { return path; },        // or a function (piece, isLast), or nothing; or a promise of one of them
}, (error, files) => {});
```

One function and one callback, for these reasons. A form is either read or not, so there is one place that learns of the
end, whatever ended it: the last file closed, a limit, a malformed body, a disk that is full, a client that left. The caller
needs no `onAborted` and has nothing to clean up. It is a function beside `App()` and no method of the response, so that it is
the same code on Node and Bun.

## How it works

**The parser** takes the pieces of a body as they come and makes of them what busboy 1.6.0 makes of the same pieces. That
includes what depends on where the body is split: busboy reports an error where it sees it and parses the piece it is in to
its end, so which fields an application still gets is a matter of the pieces. The code is our own; busboy was the measure and
not the source. It keeps no bytes but up to one boundary, the header of a part (16 KiB at most) and the value of a field
(`fieldSize`). In C++ it looks for the delimiter 32 places at a time, where both its first and its last byte are.

**A form that came whole.** Most forms are small and arrive with their head. The Express layer hands such a body over in one
Buffer (`_takeBody`, as it does for `express.json()`), and one native call parses it, limits included. The call returns one
flat array of numbers and strings, such as `[FIELD, name, value, FILE_STARTS, name, filename, encoding, type, PIECE, from,
to, …]`. JavaScript goes through it with a `switch`. That is cheaper than objects made in C++ and than a call per part: reading
or writing one property of an object from C++ costs about 100 ns. Names are internalized strings (see the next section).

**A short form that is still to come.** Behind a middleware that goes on in a promise (a rate limiter, an `await`) this one
is called before uWS has given the body, and a client may send its form after the head. A form of up to 64 KiB is waited for
then, without a stream of the request (`_awaitBody`, as for `express.json()`): uWS collects it, and it is parsed as one that
came whole. 64 KiB is what the stream of a request holds before it stops reading, and the option `highWaterMark` takes its
place. A longer form takes the stream, as does one that somebody else reads meanwhile: the request becomes the stream it
would have been, and the middleware has the pieces from that. See "Forms that come after the middleware was called".

**A form that arrives in pieces.** The first piece comes through the stream of the request. After it, if nobody else listens
to the request, the layer hands the rest of the body to the parser (`_readForm`), which then gets it straight from the
receive buffer of uWS. JavaScript is called with what was found, as above, and not at all for a piece that is only content
of a file on its way to the disk or to memory.

**Files on disk.** A `Sink` collects what comes while one job on the thread pool writes what came before. A file that is
complete when its path is known takes one job for open, write and close. When more than 512 KiB wait, the socket is paused
until the job is done, so a disk that is slow slows its client and nobody else. After an error the job closes and removes
the file. Files in memory are collected natively too and become one Buffer at the end.

**What reads `file.stream`** (an engine such as multer-s3) gets a Node stream, made when the property is first read. The
built-in storages never make one.

**Back-pressure** is busboy's for the file that is being read: only the first file of a piece that is full holds the body
back. For `readForm()` and for files that nobody has taken yet, 64 KiB may wait. Files that came whole wait too: for the
disk, for who reads them, or for the application to say who that is. All those of a form together may be 1 MiB, where each
counts for its bytes and for no less than what it takes besides (16 KiB on the way to the disk, for a job and a descriptor,
otherwise 1 KiB). Then the parser stops where it is, also within a piece, and goes on when one of them is done. After 100
files of a form the event loop has a turn for others.

**A client that leaves** ends the form once, whenever that is: also behind its last byte, while a file is still being
written. `readForm()` then says `ABORTED`, as the response is gone, and has another error that came first as its `cause`.

## What V8 made slow, or kept

**A name that is new each time.** A line such as `object[name] = value`, which adds a property to an object without a
prototype (`Object.create(null)`, a dictionary to V8), is cached by the identity of the name. A name cut from a request is a
new string each time, so as long as that line sees one name only, the cache misses on every form, and each miss takes the
function's optimization back to the start (`--trace-opt-verbose`: `[delaying optimization of setValue, IC changed]`). busboy
has it for every process whose Content-Types only name `boundary`, which is all of them: half of its time on a form of
fields. `append-field` has it for forms with one name. Here the names of a form are looked up in a bounded `Map` which has
them as strings that V8 already uses as keys (`asKey()`), and the parser in C++ makes internalized strings. Checked for 12
shapes of forms (one field, the same name twice, one nested name, one array name, five names, names never seen before, and
files through each method and kind of storage), 10,000 forms each, whole and in pieces, with both parsers on Node 22, 24 and
26: no function of ours is put off more than 500 times.

**A getter of its own per file.** `file.stream` was an accessor with a closure per file at first. V8 makes such an object a
dictionary. One getter shared by all files took 16 µs off a form with one small file (44 → 28 µs, the middleware alone).

**A callback that was kept for ever.** A native object holds the callback it was given strongly, and the callback refers to
the object. The garbage collector cannot see through that, so every form read from the socket stayed in memory, with its
request. The addon now lets go of the callback after its last call. A profile showed it (the heap grew by 1 kB per form);
`tests/uploads.js` now asserts it.

## CPU per request

`benchmark/multipart.js`, seven rounds, each a new process per subject, interleaved, the server on one core that nobody else
used, all of them 100 % busy. Medians, with min–max. "*" is busboy with its trap taken out (see above), which is what its
design is worth; nobody has it installed.

Server CPU per request, µs:

| | 5 text fields | 100 kB and 2 fields, to memory | 8 MB, to a file on tmpfs | 8 MB, to an engine |
| --- | ---: | ---: | ---: | ---: |
| Express + multer | 274 (267–301) | 547 (503–573) | 27,027 (26,533–27,917) | 13,311 (12,722–14,388) |
| Express + multer* | 213 (206–231) | 506 (480–543) | 27,778 (25,000–28,986) | 13,158 (12,048–14,014) |
| this package + multer | 192 (187–195) | 327 (321–360) | 15,267 (14,286–18,785) | 7,236 (6,390–7,897) |
| this package + multer* | 148 (143–156) | 319 (314–330) | 16,129 (14,388–17,544) | 7,032 (6,656–7,547) |
| `express.multipart()`, in JavaScript | 83.6 (80.3–95.5) | 244 (208–289) | 13,046 (11,905–13,542) | 6,711 (6,104–7,425) |
| `express.multipart()` | 65.5 (60.4–72.7) | 250 (219–260) | 11,111 (10,582–13,224) | 6,135 (5,637–7,663) |
| raw API: busboy | 95.7 (90.5–105) | 246 (219–259) | 14,130 (12,922–15,076) | 7,500 (6,645–8,264) |
| raw API: `collectBody()`, `getParts()` | 33.6 (32.8–35.5) | 133 (110–167) | 15,152 (14,493–16,129) | 7,874 (7,556–8,299) |
| raw API: `readForm()` | 33.9 (32.4–36.7) | 163 (150–174) | 10,363 (9,757–10,929) | 5,122 (4,124–5,865) |

Instructions per request, in thousands, and responses per second:

| | 5 text fields | 100 kB and 2 fields, to memory | 8 MB, to a file on tmpfs | 8 MB, to an engine |
| --- | ---: | ---: | ---: | ---: |
| Express + multer | 633; 3,644 | 1,008; 1,828 | 43,484; 37.0 | 29,481; 75.5 |
| Express + multer* | 409; 4,725 | 943; 1,977 | 43,630; 36.0 | 29,677; 75.5 |
| this package + multer | 491; 5,228 | 597; 2,963 | 19,892; 65.5 | 16,697; 137 |
| this package + multer* | 310; 6,767 | 578; 3,134 | 21,124; 62.0 | 15,721; 141 |
| `express.multipart()`, in JavaScript | 165; 11,954 | 240; 4,022 | 7,036; 75.5 | 6,951; 149 |
| `express.multipart()` | 92.7; 15,113 | 184; 3,956 | 7,830; 90.0 | 8,245; 163 |
| raw API: busboy | 324; 10,426 | 456; 3,958 | 18,718; 70.0 | 17,731; 134 |
| raw API: `collectBody()`, `getParts()` | 70.1; 29,756 | 199; 7,465 | 11,774; 66.0 | 9,795; 127 |
| raw API: `readForm()` | 46.2; 29,507 | 151; 6,008 | 6,420; 96.4 | 6,115; 191 |

- **The form.** 2.9 times less than multer on this package, 2.3 times less than multer would take without the trap. The
  parser in JavaScript is at 84 µs, so that Bun and a machine without the addon have most of the gain.
- **The file into memory.** 24 % less than multer on this package and 54 % less than on Express. Most of it is the kernel's
  and copying, which nobody saves. `getParts()` beats `readForm()` here, as it leaves the file where `collectBody()` put the
  body; `readForm()` gives out Buffers of their own. For a body that is small and known to be, `getParts()` stays the
  cheapest way to a file in memory.
- **The file to the disk.** 27 % less than multer on this package and 59 % less than on Express.
- **The engine.** Here each piece has to become a Buffer and go through a Node stream, whoever parses: 15 % less than multer.
  `readForm()` with a function has no stream and takes two thirds of what busboy takes.
- The trap shows on forms of fields only: on files the rows with and without "*" lie within each other's spread.

## Forms that come after the middleware was called

Added on `8c033ece`. The table above is for a middleware that is called while uWS has the request, with all of the form
there. Two cases were not: an asynchronous middleware before it, and a form that comes after its head. Behind
`setImmediate()`, a timer or a callback of `node:fs` the layer already kept a whole body without a stream; behind a promise
(`express-rate-limit`, `express-slow-down`, `express-validator`, any `async` function) and for a form sent after the head it
did not, and the form went through `req.pipe()` and a parser object of its own: twice the instructions of the form itself.

Which way 50 forms of five fields took, sent in one piece and in two, 2 ms apart:

| before the middleware | one piece, before | one piece, now | two pieces, before | two pieces, now |
| --- | --- | --- | --- | --- |
| nothing | whole | whole | stream | waited for |
| `Promise.resolve().then(next)`, `await null` | stream | waited for | stream | waited for |
| `setImmediate(next)`, a callback of `fs.stat` | whole | whole | stream | waited for |
| `setTimeout(next, 2)` | whole | whole | stream (8 whole) | waited for (8 whole) |

`node benchmark/multipart.js behind,behindfile`, Node 26, five rounds, twice; server CPU per request in µs and instructions
in thousands, medians (min–max of both runs):

| `express.multipart()` | 5 fields, CPU | 5 fields, instructions | 10 kB file and 2 fields, CPU | 10 kB file and 2 fields, instructions |
| --- | ---: | ---: | ---: | ---: |
| before | 128 (118–136) | 209–221 | 160 (155–168) | 232–242 |
| now | 73.5 (70.3–77.3) | 101 | 98.5 (83.2–110) | 131–132 |

Beside multer, behind the same middleware, in one run of five rounds on a machine that others kept busy (load about 30),
so all of it higher than above; µs and thousands of instructions:

| | 5 fields | 10 kB file and 2 fields |
| --- | ---: | ---: |
| Express + multer | 413 (393–444); 677 | 327 (306–384); 512 |
| this package + multer | 298 (251–312); 538 | 276 (210–303); 380 |
| `express.multipart()`, in JavaScript | 147 (135–156); 201 | 141 (124–161); 188 |
| `express.multipart()` | 106 (92.4–113); 115 | 119 (110–142); 139 |

A form with nothing before it costs what it did (61.9 µs and 81.5 thousand instructions, before 61.9 to 68.9 µs and 81.4 to
83.5 thousand).

What an application can tell: such a form is read as one that came in one piece. After an error in a form that the network
cut in pieces, `req.body` has the fields behind the error and `fileFilter` was asked for the files there, as multer has it
for the same form in one piece. With multer that depends on where the network cut it.

Checked: `tests/express/multipart.js` has the reader `socket` compare a form of up to 64 KiB with multer's reading of the
whole body, and a new reader `socket-chunked` for the way of the stream, where the addon reads the socket: 3,000 forms and
17,616 comparisons on Node 26, 2,000 forms each on Node 22, 24 and Bun, none differs. `tests/uploads.js` has such forms in
pieces behind a promise, with a second reader of the request and with a timeout set meanwhile, and 40 of them cut off: read
right, no stream unless somebody else reads or the form is longer, one end each (`Request aborted`), nothing left; on Node
22, 24, 26 and Bun, with the addon and without. The check for "no stream" fails on the code before.

## One upload of 4 GiB

To a ZFS file system on NVMe, `--max-old-space-size=256`, the SHA-256 of what was sent and what was stored compared.
Resident memory is the kernel's high-water mark (`VmHWM`).

| | resident at the start, MB | at most, MB | server CPU per MiB, µs | seconds |
| --- | ---: | ---: | ---: | ---: |
| Express + multer | 61.8 | 132 | 2,708 | 16.2 |
| Express + multer* | 62.3 | 132 | 2,646 | 15.7 |
| this package + multer | 57.9 | 135 | 1,370 | 15.6 |
| this package + multer* | 56.5 | 132 | 1,260 | 15.1 |
| `express.multipart()`, in JavaScript | 54.1 | 131 | 1,128 | 15.4 |
| `express.multipart()` | 55.9 | 58.7 | 896 | 15.0 |
| raw API: busboy | 54.2 | 129 | 1,255 | 14.9 |
| raw API: `readForm()` | 51.3 | 54.8 | 789 | 14.9 |

One upload each. All of them stored what was sent. The seconds are those of the client, which makes and hashes 4 GiB; the
server was busy for 3 to 11 of them. Where the pieces go through JavaScript each is a Buffer that lives until the garbage
collector comes: that is the 77 MB. The native writer fills two buffers in turn. `getParts()` is not in the table, as it
needs the body in memory.

## Others beside a slow file

An upload into a FIFO that is read at 6.6 MB/s, and small requests on a second connection meanwhile. In ms:

| | idle server: median / 99 % / longest | beside the upload | resident at most, MB |
| --- | ---: | ---: | ---: |
| Express + multer | 0.40 / 1.48 / 11.51 | 0.36 / 2.48 / 14.19 | 87.1 |
| this package + multer | 0.27 / 2.02 / 5.10 | 0.28 / 1.37 / 9.34 | 83.0 |
| `express.multipart()`, in JavaScript | 0.24 / 2.21 / 20.72 | 0.26 / 0.92 / 3.88 | 76.1 |
| `express.multipart()` | 0.29 / 0.57 / 1.13 | 0.24 / 0.78 / 14.55 | 65.5 |
| raw API: busboy | 0.23 / 2.59 / 8.02 | 0.22 / 1.57 / 6.33 | 87.4 |
| raw API: `readForm()` | 0.22 / 0.95 / 13.12 | 0.24 / 1.12 / 23.77 | 56.7 |

Nobody waits for the slow file: 46 MB take 7.2 s to go through it, and a write of 512 KiB to it 80 ms. The longest
times are single requests of some thousands, and come on the idle server as well. `tests/uploads.js` has the harder case,
a file that takes nothing at all.

## What a review found

An independent reviewer read the code and attacked it, and wrote a script for each finding. Each was reproduced, its cause
fixed, the script run again, and a test added that fails on the code before. Node 26 with the addon, unless it says so.

| | Found | Cause | Now | Before → after |
| --- | --- | --- | --- | --- |
| 1 | With a `fileFilter`, `destination`, `filename` or engine that answers later, the bytes of a file came out of order, or an exception that nobody caught ended the process | `Content.take()` let the body go on before it had handed over what it kept, and the next piece was parsed inside of that call | What was kept goes first, the body goes on a tick later (`multipart-reader.js`) | wrong bytes or a `TypeError` → right in all 27 ways (three storages, three ways to send, addon, no addon, Bun) |
| 2 | `readForm()` did not tell of a client that left behind its last byte: the answer threw, in the example of the documentation, too | After the last piece nothing looked at the connection, and the first error stood | The connection is asked at the end, and `ABORTED` takes the place of another error (`read-form.js`, `FormReader.h`) | the process ended after 8, 17 and 37 requests → it lives after 2,000 of each kind |
| 3 | A file that is refused late kept socket, descriptor, file and memory until `requestTimeout` | Two branches for errors did not drop the file, which held the body back | `content.drop()` wherever nobody takes a file (`multipart.js`) | of 400 uploads 0 ended, 400 sockets and files left → 400 ended, nothing left |
| 4 | A function that had thrown was called again, and the form ended before its other file was closed | `PieceTaker` went on after an error | It takes nothing more (`read-form.js`) | 2,000 forms: 2,000 more calls, 7 files left → 0, 0 |
| 5 | A function that returns promises got pieces without a bound, with a small file in front of a large one | The small one let the body go, and nobody held it back again | What comes while the function is busy holds the body back (`read-form.js`) | 1,563 MB resident → 52 MB |
| 6 | Many files below 512 KiB on a slow disk were all kept in memory, and 100,000 tiny ones stopped the server | Files that came whole were not counted, and those of a piece had one turn of the event loop | One count for the form and a turn for others after 100 files (`multipart-reader.js`) | 1,521 to 1,536 MB → 99 to 107 (multer 85); others waited 1.3 and 9.8 s → 0.06 and 0.08 (multer 10.4) |
| 7 | Uploads into memory that are cut off stayed until a garbage collection, of which V8 saw no need | The bytes are the addon's, and V8 does not know of them | They are freed at once (`FormReader.h`, `multipart-native.js`) | 400 uploads of 9 MB: 1,880 MB → 91 MB |
| 8 | Without the addon a long boundary made the search quadratic | `Buffer.indexOf()` for more than 250 bytes | The first 74 bytes are searched for and the rest is compared (`multipart-parser.js`); a boundary may have any length, as with multer | 722 → 0.3 ms for 64 KiB; one client took 97 % of a core → 7 % |
| 9 | Names such as `a[1000][1000]…` made a form of 1 MB 1,000 times larger | Each step is an array with room for what lies before its index | Far indices make arrays without that room, and there is a default limit (see below) (`multipart.js`) | 1,790 MB → `LIMIT_FIELD_NESTING` with 8 MB |
| 10 | The list of files being stored was searched for each file | An array | A `Set` (`multipart.js`) | 80,000 files: 160 → 26 µs each |
| 11 | A file cut off at `fileSize` had a last call (`isLast`) or not, depending on the packets | The two parsers differed | `isLast` is for a file that came whole, and only for it, on all ways (`read-form.js`) | `11 bytes, then 0 bytes and isLast` → `11 bytes` |

Two more came up while these were closed, through the comparison with multer, which now also sends pieces without waiting
for the application:

- After a header that is malformed, pieces that were there already were still parsed, and the application could see more of
  the form than with multer (25 of 100,000 forms). The parser now stops behind the piece, as busboy's stream does.
- A `fileFilter`, `destination`, `filename` or engine that **throws** ended the process (with the addon) or left the request
  without an answer (without it, and on Bun). Now the form fails with that error, as with multer on Node 24 and later.

What closing them cost, the package before and after in turn, seven rounds each (builds of gcc, so compare within a row):

| server CPU per request, µs | 5 text fields | 100 kB and 2 fields, to memory | 8 MB, to a file on tmpfs | 8 MB, to an engine |
| --- | ---: | ---: | ---: | ---: |
| `express.multipart()` | 69.9 → 67.8 | 207 → 231 | 9,524 → 9,709 | 6,289 → 5,900 |
| `express.multipart()`, in JavaScript | 97.7 → 91.7 | 220 → 233 | 11,364 → 11,299 | 6,569 → 6,791 |
| `readForm()` | 34.6 → 35.7 | 148 → 147 | 8,390 → 8,578 | 4,357 → 4,261 |

All of it lies within the spread of the rounds, but the file of 100 kB through the middleware was slower in an earlier
measurement too (195 → 235 µs), with 46 % fewer instructions. The reason is memory that is free sooner. The Buffers of a
request now die young, glibc gives the top of its heap back to the system after each of these small collections, and the
next request has to fault the pages in again: 3 to 12 faults a request instead of 0 to 4, for 115 to 159 MB resident instead
of 156 to 184. It is gone once the process has freed a single block of 31 MiB, which raises glibc's threshold: 0.1 faults
and 162 and 175 µs a request, where the code before takes 177 and 182 (two runs of 24,000 requests each).

And 100,000 files of one byte take longer than before, as others have their turn in between: 16.1 s instead of 9.0 with
`readForm()`, 23.1 instead of 18.9 with the middleware (multer 20.2).

## Who does not use it

Two scenarios of `benchmark/express` without a form, the package before and after in turn, a new process each time.
Instructions per request, the mean over the processes with its standard error:

| | before | after | difference |
| --- | ---: | ---: | ---: |
| `text`, 8 processes each | 20,807 ± 6 | 20,792 ± 12 | −0.07 % ± 0.07 |
| `post-json`, 30 processes each | 51,502 ± 20 | 51,533 ± 16 | +0.06 % ± 0.05 |

Two processes of the same build lie up to 1 % apart. Such a request runs none of the new lines: the middleware and
`readForm()` are loaded when they are first used. (Measured before the review. What it changed outside of the new files
runs when the rest of a body does not come.)

## How it was checked

**Against multer**: `tests/express/multipart.js` gives the same application multer and `express.multipart()`, sends both the
same generated form in the same pieces, and compares all that the application sees: `req.body` and the files with the order
and the prototypes of their objects, the bytes stored, the error and its properties, every call of `fileFilter`,
`destination`, `filename` and of a storage engine with its arguments, and what is left in the folder. The forms have names with
brackets, quotes, escapes and non-ASCII in every charset, `filename*=`, headers missing, repeated and at the limit, content
that looks like a boundary and the reverse, preambles and epilogues, changed bytes and early ends; the applications have
limits under, at and over what comes, all five methods with files they expect and others, the three kinds of storage,
callbacks that are late and callbacks that fail.

| | Node 26 | Node 22 | Node 24 | Bun |
| --- | ---: | ---: | ---: | ---: |
| forms | 100,800 | 10,100 | 5,050 | 10,100 |
| comparisons, one for each way through the two parsers | 495,661 | 49,220 | 24,618 | 19,556 |
| that differed | 3 | 1 | 0 | 0 |

The ways are: in JavaScript, from a stream and from a body that came whole; in the addon the same two, and from the
socket of a server, which runs multer too (since then with the length in the head and chunked, see "Forms that come after
the middleware was called"). For half of the forms all the pieces are there at once, apart from large ones
to the disk. The three on Node 26 were one tick apart: that was changed, and they agree, as do 12,000 further forms on
the code as it is (a second run of 100,800 on it was stopped before its end). The one on Node 22 is what `fileFilter`
sees of a file that is still being stored, for which the test now only compares the names. Small forms (up to 450 bytes)
that are cut in two at each of their positions (`CUTS=all`) agree as well: 32,117 comparisons, and 1,200,984 before the
review. Of the forms that multer never answers, some 60 in 100,000, it is checked that they end in an error.

- **The two parsers** (`tests/express/multipart-parsers.js`) agree on random and broken bodies, also when what is called stops
  them in between: 22,000 bodies, 132,000 executions of each kind, with the addon built with ASan and UBSan and each piece an
  allocation of its own, so that nothing is read outside of it, and 30,000 bodies on Node 22, 24 and 26. (Before the review
  1,080,000 executions.) No report.
- **Uploads over sockets** (`tests/uploads.js`, 130 cases on Node 22, 24 and 26, with the addon and without it, and in the
  build with the sanitizers; 85 on Bun): 200 for each of the two interfaces cut off at random points end in one call each and
  leave no descriptor and no file, nor do those that a limit, the disk or the application ends; what is stored is what was
  sent; a file that takes nothing at all stops nobody else; no request stays in memory.
- **Hostile clients**: the reviewer's own harness, with nothing excluded, for 15 minutes each over TCP and TLS, as it is and
  with the sanitizers. Its clients cut, reset, stall and pipeline; its applications throw, reject, answer early, close the
  server and read a form twice. 54,383 forms, 21,740 of them cut off, 16,453 files compared: one end for each form, what is
  stored is what was sent, nothing left. (This was before the two changes that "What a review found" names last.)
- **Worker threads** that are terminated, exit or close their server in the middle of 720 uploads of each kind end no process
  and leave no descriptor on Node 22, 24 and 26. For the files see "Not done".
- **Express's own tests**: 1261 of 1261 on Node 26, and 1251 on Bun with the ten that are known. The type tests, with code
  typed for multer in `tests/types/extensions/multipart.ts`.

Before the review, and not repeated after it:

- **`multer-s3` 3.0.1**, unchanged, against a stand-in for S3: the same answers, objects and removals as with multer, in 16
  cases (files small, empty, in parts, over the limit, unexpected, cut off; with and without `AUTO_CONTENT_TYPE`).
- **Names**: 2,000,000 random ones take the path that `append-field` gives them.
- **Other platforms**: the addon with the new headers passes clang's check of the syntax and types for Windows x64, Linux arm64
  and macOS arm64. It was built and run on Linux x64 only.
- **The suites as before**: `runtests all`; Express's own tests on Node 22 and 24; the harness on Node 26 with 302 scenarios
  the same and 10 as known; `security.js` 77 passed and 2 known.

## Where it differs from multer

Deliberately:

- **A default limit for names that nest.** The brackets of the names of a form (`a[b][c]`) may make 1,000 objects and arrays
  in `req.body`, or 4 for each field if that is more. Beyond that the form fails with `LIMIT_FIELD_NESTING`, which multer has
  for `limits.fieldNestingDepth`. That option, also as `Infinity`, takes the place of the default. With multer 1 MB of such
  names becomes some 300 MB, unless that option or `limits.fieldNameSize` is set (for which neither has a default).
- **An application that throws** when it is asked for a file fails the form on every engine. With multer that is so on
  Node 24 and later.
- **A client that leaves after an answer that came before the end of the form** ends the upload with `Request aborted`.
  multer never calls back then.
- **Forms that multer never answers.** In three shapes of malformed bodies (a part that begins inside the header of a file,
  a file or a cut header behind the end of the form) busboy never emits "close", and the request waits until a timeout. Here
  they are errors, `Unexpected end of file` or what else is wrong with them.
- **A request whose client has left** before the middleware is called fails with `Request closed`. multer never calls back.
- **A malformed form is always answered as one**, also where busboy fails with an internal error.
- **After an error the rest of the request is read at once**, so that the answer can go out and the connection go on. While a
  storage engine is still busy with a file, multer can leave the request unread until that engine calls back.
- **After an error nothing stays on the disk.** multer can leave the beginning of a file that was cut while another one was
  still being stored.
- **Files on disk and an error**: the place of the file that failed is gone from `req.files` when the error handler runs. In
  multer that depends on the disk.
- **A destination folder that does not exist**: multer's `storageErrors` sometimes has the failed removal of the file that it
  could not create. Here it is empty.

And as a consequence of how it works:

- A `"data"` or `"readable"` listener that the application adds to `req` after an upload has begun gets nothing, as the bytes
  do not pass the stream any more. One that is there before keeps the upload on the stream.
- A `fileFilter` that calls back twice, first "no" and then "yes": what multer's disk storage then holds depends on timing.
  Here the file is stored whole.
- A form of up to 64 KiB that comes in several pieces after the middleware was called is read as one that came in one
  piece: after an error, the fields and the calls of `fileFilter` behind it are those of the whole form.

## Bun, and where the addon does not load

The parser, the writer of files and the collector are JavaScript there, with the same results. `express.multipart()` reads the
stream of the request, `uWS.readForm()` reads `onData()`. On Bun an answer that is given before the form has come goes out
when it has, for forms of up to 1 MiB. Behind the answer to a larger one Bun drops what is still to come, and the upload ends
as if its client had left.

## Not done

- **A worker thread that is terminated** in the middle of uploads can leave files that should be gone, on Node 22 and 24: 4 to
  9 for 720 uploads, each with the end of another upload behind its own content. `AsyncCallback::call` (`src/AsyncCallback.h`)
  still calls into a thread that is ending: the first call is cut off at its start and the next ones run. That is not part of
  this change, and concerns `readFile()` and `respondWithFile()` too. None on Node 26.
- A body that came whole is copied out of the receive buffer before it is parsed, and a file in it once more into its own
  Buffer. Parsing it where it is would save one copy, about 30 µs for a file of 100 kB, and the page faults described above.
- A form of more than 64 KiB that comes after the middleware was called, or behind an asynchronous middleware, takes the
  way of the stream.
- Nothing for HTTP/3 (`H3App`): `readForm()` is for `App` and `SSLApp`.
- The scenarios are not part of `benchmark/express`: its subjects would each need a multipart parser of their own
  (`hyper-express` and `ultimate-express` have none in common with Express).

## How to run it

```
node benchmark/express/run.js --generator-check     builds the generator of the load
node benchmark/multipart.js                         all scenarios and subjects; one at a time: form all 7
node benchmark/multipart.js upload all 4 <folder>   one upload of 4 GiB to that folder
node benchmark/multipart.js slow
node tests/uploads.js 1000                          and: bun tests/uploads.js
node tests/express/multipart.js 10000 1 [reader …]  10,000 forms from seed 1, compared with multer
CUTS=all node tests/express/multipart.js 100 1      small ones cut in two at each of their positions
node tests/express/multipart-parsers.js 10000 1     the two parsers compared
```
