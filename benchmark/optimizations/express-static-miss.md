# A request that passes `express.static()` on its way to a route (`express-static-miss`)

Area: `src/express/lib/send.js`, `src/express/lib/serve-static.js` and `src/express/http.js` of the layer, and a fourth
argument of `uWS.readFile()` (`src/FileReader.h`, `src/AsyncCallback.h`, `src/bun.js`, `src/index.js`, `docs/index.d.ts`).
Tests: `tests/readfile.js`, `tests/express/tier-up.js`, and two new ones, `tests/express/lib/static-changes.js` and the
scenario `api/fresh-late` of `tests/express/compat`.

Base: `c267d242` with the work that waits on it, [express-files-in-memory.md](express-files-in-memory.md) among it, and
`uWebSockets` at `269eb93` with its own. Engines: Node 26.15, 24.23 and 22.23, Bun 1.4.5. Release builds with gcc 14.2,
tested with clang 18.1 too. Kernel 6.12, ZFS 2.3.9.

## In short

An Express application usually begins with `app.use(express.static('public'))` and has its routes behind it. So for every
request for a route a file is looked for first, which is not there. In the layer that took as much CPU as the rest of the
request, and on a tmpfs 1.7 times as much. Now it takes a fifth of it.

`GET /api/users/:id`, 1.6 kB of JSON from `res.json()`, 32 connections, Node 26. The server's CPU per request in µs, medians
with min–max of seven rounds, old and new in turn. Express 5.3.0 in a run of its own, five rounds:

| in front of the route | before | now | Express |
| --- | ---: | ---: | ---: |
| nothing | 32.29 (31.00–35.60) | 31.34 (29.20–34.42) | 112.2 (110.6–114.5) |
| `express.static(dir)`, ZFS | 63.24 (59.31–73.38) | 37.15 (35.29–38.93), −41 % | 185.5 (177.7–191.4) |
| the same, and a second one under a prefix that the path does not have | 58.38 (55.50–59.57) | 36.82 (34.65–40.10), −37 % | 183.3 (181.4–203.2) |
| only the one under a prefix | 32.73 (30.67–34.49) | 32.14 (29.47–33.55) | 116.9 (111.9–131.8) |
| nothing, in the run on tmpfs | 32.89 (30.13–34.23) | 33.41 (31.91–35.24) | |
| `express.static(dir)`, tmpfs | 89.13 (83.31–96.56) | 40.06 (37.95–41.50), −55 % | 182.7 (177.7–206.7) |

So what the middleware adds went from 31 to 6 µs on ZFS and from 56 to 7 µs on tmpfs; with Express it is 73 and 71.
Requests per second behind it: 15,436 → 26,490 on ZFS, 10,553 → 24,503 on tmpfs (30,901 and 29,692 for the route alone).

This was measured before the last change of the addon, the rule for automounters below, which runs once per thread. The
last build in a run of its own, on a machine with more load: nothing in front 36.22 → 35.21 µs, ZFS 64.97 → 38.41 and
tmpfs 90.94 → 41.01, with the same instructions.

Instructions per request in user space, which vary less:

| | Node 26: before | now | Node 24: before | now | Node 22: before | now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| nothing | 51,143 | 51,245 | 63,699 | 63,587 | 75,149 | 75,161 |
| `express.static(dir)`, ZFS | 112,237 | 65,215 | 124,120 | 79,201 | 137,261 | 91,660 |
| `express.static(dir)`, tmpfs | 125,372 | 66,674 | 118,360 | 79,629 | 129,664 | 91,980 |

Node 24 and 22, CPU per request:

| | Node 24: before | now | Node 22: before | now |
| --- | ---: | ---: | ---: | ---: |
| nothing | 35.49 (33.63–39.10) | 34.05 (32.89–35.60) | 36.87 (34.60–38.83) | 39.13 (35.73–42.33) |
| `express.static(dir)`, ZFS | 60.71 (59.85–102.2) | 39.81 (38.03–40.92), −34 % | 66.67 (65.02–87.59) | 44.93 (42.81–72.22), −33 % |
| `express.static(dir)`, tmpfs | 85.90 (78.37–97.31) | 44.87 (42.12–48.43), −48 % | 90.19 (88.36–136.4) | 49.57 (45.92–79.71), −45 % |

One round of the seven on Node 22 was disturbed for old and new alike, hence the upper ends there.

One connection, so each request alone in its turn of the loop, Node 26, after 6 s of warm-up:

| | CPU: before | now | instructions: before | now |
| --- | ---: | ---: | ---: | ---: |
| nothing | 53.69 (48.22–63.53) | 53.75 (47.99–72.79) | 52,828 | 52,697 |
| `express.static(dir)`, ZFS | 100.4 (95.65–118.7) | 79.47 (73.56–83.33), −21 % | 115,074 | 67,920 |
| `express.static(dir)`, tmpfs | 152.6 (135.7–182.6) | 91.73 (84.36–131.0), −40 % | 108,999 | 69,016 |

More is left there, 26 and 38 µs: a turn of the loop for each request, and on tmpfs the opening of the folder where it is
mounted, which the requests of one turn share.

**The floor.** A middleware that does nothing but ask `uWS.readFile()` for the path and go on: 33.68 µs (31.94–39.24) and
62,368 instructions. In the same run `express.static()`: 35.64 µs (33.12–40.44) and 65,448.

## Method

- Two physical cores of a shared Xeon E5-2696 v3 under heavy load of others: the server pinned to a logical processor of
  one, the load to one of the other. A client of `node:net` with one request in flight on each connection and eight header
  fields as a browser sends them.
- A new server process for each figure and round: 1.5 s of warm-up, 1.5 to 2 s measured, the order turning every round.
  Where there are fewer requests per second the engine takes longer to warm up: 3 s for Bun, 6 s for one connection, 8 s
  without the addon.
- CPU time is that of all threads of the server (`process.cpuUsage()`), so the thread pool counts. The instructions are
  those of all its threads in user space, from the performance counters.
- The folder has an `index.html`. The path asked for has nothing there, not even its first folder. The path of the folder
  itself has 89 characters on ZFS and 26 on tmpfs.

## What a request paid for, and what was done

Each step with the ones above it, 32 connections, Node 26:

| | ZFS: CPU | instructions | tmpfs: CPU | instructions |
| --- | ---: | ---: | ---: | ---: |
| before | 71.72 (61.03–86.07) | 134,019 | 81.30 (78.20–111.1) | 119,681 |
| 1. no error | 48.32 (42.85–62.07) | 95,289 | 69.16 (64.70–95.91) | 89,805 |
| 2. path, root, options | 42.30 (36.09–47.19) | 69,554 | 70.98 (58.32–105.6) | 72,147 |
| 3. header fields | 44.61 (39.17–62.79) | 67,019 | 61.18 (59.21–96.44) | 69,380 |
| 4. tmpfs without the pool | 38.44 (35.92–46.86) | 65,725 | 39.52 (37.36–61.64) | 66,936 |

The CPU of steps 2 and 3 is within the spread of the rounds, their instructions are not. Before the first step these
differ from process to process, on ZFS from 112,000 to 149,000, after it by 2 %; on tmpfs that takes the last step, which
ends the trips to the pool. The route alone takes 51,200.

1. **An error that nobody gets to see.** For a missing file `uWS.readFile()` made the error that the `fs` of Node gives,
   with code, path and stack. The layer gave it a status and emitted it, and the listener of `express.static()` dropped
   it and called `next()`. Now `uWS.readFile()` takes a function for this case, `missing`, and calls it with nothing;
   and as long as no file is found, a request that may fall through gets its `next()` called in the place of the event.
   With `fallthrough: false`, and in `res.sendFile()`, the errors are those they were.
2. **The path, the root, the options.**
   - `path.resolve()` of the root for each request: 963 ns for finding a path of 100 characters in order. Now a root that
     came out of it unchanged is remembered (up to 256).
   - Decoding the path, `normalize()`, the search for `..` and for dotfiles, `join()`: 2,505 ns. None of it changes or
     refuses a path without `%`, `\` and NUL that has neither `//` nor `/.` in it. One regular expression tells, and such
     a path is put behind the root as it is: 251 ns. All others go the old way.
   - Without options of its own `express.static()` handed on an object without a prototype, which V8 keeps as a hash
     table: the 16 questions whether it has an option of a stream took 249 ns, now 8.
3. **The header fields.** Whether a request has `If-None-Match` or `If-Modified-Since` was looked up in `req.headers`, an
   object made for this. `send()` asks before it reads a file, and `res.send()` before it makes a tag, when it answers in a
   later turn of the loop than the request came in. Both now look through the list that the addon gives. This helps
   every answer that comes late, without any static files too: 59,300 → 56,400 instructions for a middleware that calls
   `setImmediate(next)`.
4. **On a tmpfs, the trip to the thread pool.** `uWS.readFile()` asks the kernel for what it has in memory, in a way that
   never waits for a disk (`RESOLVE_CACHED`). A file system on a disk notes a name that it did not find, and then has the
   answer in memory. A tmpfs does not: it has nothing to save, and drops the name again. So the kernel could not tell, and
   each miss went to the pool: 1.85 context switches per request, now 0.01. But all names of a tmpfs are in memory, so a
   plain lookup does not wait either as long as it stays in there. `src/FileReader.h` opens the folder where the tmpfs
   is mounted, once per turn of the loop, checks that it is one, and looks up the rest of the path from there with
   `RESOLVE_BENEATH | RESOLVE_NO_XDEV`. Where that leads out of it (a link, `..`, another mount), the pool goes as before.

What is left, 14,000 instructions: 5,100 are those of any answer in a later turn (`setImmediate(next)` in the place of
`express.static()` takes 56,336), 6,000 the native call with its path, 3,000 the rest of `express.static()`.

`uWS.readFile()` alone for a path that is not there, now with `missing`, Node 26, CPU µs per call, nine rounds. On ZFS
the difference is the error, on tmpfs the thread pool too:

| | ZFS: before | now | tmpfs: before | now |
| --- | ---: | ---: | ---: | ---: |
| one at a time | 8.87 (8.69–9.02) | 4.62 (4.54–4.71) | 36.02 (35.10–38.54) | 10.90 (10.74–11.04) |
| 32 at once | 5.73 (5.55–6.04) | 3.04 (3.02–3.12) | 16.09 (15.96–17.98) | 5.32 (5.20–5.43) |
| 100 at once | 7.31 (6.40–8.49) | 3.92 (2.87–4.38) | 15.88 (15.38–21.56) | 5.42 (5.04–7.28) |

## What a program can see of it

- **The order is what it was.** `next()` comes in the next turn of the loop, after the rest of the code that called the
  middleware and after the ticks, promises and immediates that this queued, in its async context. That is where Express
  calls it from too: from the callback of `fs.stat()`. Sooner would not be cheaper. Answers that leave together at the
  beginning of a turn cost less than each in the turn of its request: 26.69 µs (26.55–30.26) behind a middleware that
  calls `setImmediate(next)`, 30.73 (30.07–32.44) with none. With one connection there is nothing to leave together, and
  a later turn costs some µs: 61.83 (57.98–89.60) against 54.22 (49.10–77.82). That is the price of the order.
- On a tmpfs `next()` came after a trip to the pool, and so after whatever the loop did meanwhile. Now it comes in the next
  turn, as on a disk before. Requests of one turn get it in the order in which they came.
- An error less is made, which nobody was given. For a path that is refused (a dotfile, `..`, a bad escape) it was made in
  JavaScript, and a patched `Error.captureStackTrace` was called. Now it is not.
- `setHeaders` has the stream of `send` as its `this`, which has a listener of `'file'` less and the field `fallThrough`.

## Why no answer is out of date

Nothing that was learned of a file or folder is kept. The kernel is asked at every request, and what it has in memory is
what `stat()` goes by as well: a call that creates, removes or renames something changes it before it returns. No time
stamp is compared. What is kept from one request to the next:

- roots in which `path.resolve()` finds nothing to change, which depends on the string alone,
- which folders were a tmpfs when that was first asked. Whether they still are is asked again in each turn,
- that a kernel refuses a call, as before.

`tests/express/lib/static-changes.js` compares the layer with Express, or with another build of it, for 12 sets of options:

- *between*: one to four random changes of the folder without a pause (files, folders, links, hard links made, removed,
  renamed, put in the place of one another, made and removed at once, changed with the same time stamp and size, closed to
  the reader; the folder itself renamed, replaced by a link or a file), then at once four requests, to both. Status,
  headers, bytes, the error that `next()` gets with all its properties, the async context and the order must be the same.
- *during*: another thread changes four paths on and on, each with one call to the kernel, while requests for them run.
  Each answer must be one of a state that the path had between the request and its answer.

Eighteen runs, on Node 26, 24, 22 and Bun, without the addon, on ZFS and tmpfs, twelve of them against Express and six of
the old build against the new: 1,040,000 requests between 313,768 changes, **0 differ**; 2,080,000 requests during 2,604,239
changes, **0 wrong**. The test fails, as it should, for a layer that keeps a miss for 2 ms, for one that keeps misses as long
as the time stamp of the folder stays, and for one that calls `next()` at once.

The rest:

- `tests/readfile.js`: 6,400 random paths (links, loops, `..`, through files, names too long) on the file system of the
  temporary files and on a tmpfs against `fs.stat()`; the order of turns; `missing` in its async context; descriptors and
  memory; how many lookups a miss takes on a tmpfs, on one that an automounter has a folder in, and where one was. On Node
  26, 24, 22 and Bun, with gcc and clang, with ASan and UBSan, and on nine emulated kernels.
- `api/fresh-late` in `tests/express/compat`, new: conditional requests that are answered late, behind an `express.static()`
  too, with the header fields read, changed or taken away meanwhile.
- Express's own suite and the harness give what they gave before, on all engines, with and without the addon, over TLS and
  as a listener of `node:http`. `tests/express/garbage.js` and `tier-up.js` have a route behind an `express.static()` that
  has no file for it as a new kind of request.

**The loop does not wait for a disk.** In a tmpfs with a folder that an automounter mounts, a lookup could wait for that.
Such a tmpfs is left out, and its misses take the pool.

## Other file systems

Only ZFS 2.3.9 and tmpfs are here. For the others this is from the sources of Linux 6.12 (and of ZFS 2.1 and 2.2, which do
as 2.3 does), not measured:

- **ext4, XFS, Btrfs, F2FS, squashfs** note a name that is not there (their lookup ends with `d_splice_alias(NULL, dentry)`),
  so they are as ZFS: the first request for a name takes the pool, the next ones are answered on the loop. Not so
  where case is ignored (`casefold` of ext4 and F2FS, `ascii-ci` of XFS, `casesensitivity=insensitive` of ZFS): there each
  miss takes the pool, as before.
- **overlayfs**, the files of a container image, does too (`ovl_lookup()`), and a name that is in none of its layers is not
  marked to be checked again (`ovl_dentry_init_flags()`), which would end a lookup that must not wait.
- **NFS** notes it for as long as the client trusts what it knows of the folder. `stat()` answers the same for that long.

`node tests/readfile.js` prints which way a missing file takes where it runs. On macOS, on Windows and before Linux 5.12
every miss takes the pool, as before, and gains by the first three steps only. Not measured either.

**A name that nobody asked for before** takes the pool once. For `/api/users/1`, `/api/users/2` and so on that is `api`,
the first folder that is missing, so one trip for all of them. Routes right at the root, `/:slug`, take one for each new
slug. One call with a new name each time, CPU µs:

| | ZFS: before | now | tmpfs: before | now |
| --- | ---: | ---: | ---: | ---: |
| one at a time | 54.10 (51.88–55.16) | 43.42 (42.71–58.13) | 36.76 (35.30–39.26) | 12.88 (11.77–14.45) |
| 32 at once | 22.09 (21.52–22.85) | 16.34 (15.65–17.38) | 17.41 (16.72–20.09) | 5.86 (5.39–8.33) |

## Bun, and without the addon

Both look up the file with the `fs` of the engine, as Express does, with its error and its trip to the pool, which is most
of what is left. What helps there is step 2, and that the error goes no further. On ZFS, 32 connections:

| | CPU: before | now | instructions: before | now |
| --- | ---: | ---: | ---: | ---: |
| Bun, nothing | 55.37 (50.11–63.26) | 56.24 (49.23–66.59) | 76,918 | 76,920 |
| Bun, `express.static(dir)` | 98.94 (95.36–127.0) | 96.45 (84.14–125.3) | 109,277 | 96,277 |
| Node 26 without the addon, nothing | 80.62 (78.52–89.43) | 83.67 (78.77–94.62) | 155,780 | 155,289 |
| Node 26 without the addon, `express.static(dir)` | 138.9 (136.7–140.8) | 126.6 (119.8–135.0), −9 % | 214,257 | 186,392 |

## Files that are found

The scenarios of `benchmark/express`, 100 connections (8 for 32 MB), Node 26, seven rounds. `not-found` runs the same code in
both, so its 14 % are what two processes differ by. The CPU of the others differs by less than that or is lower, and none
takes more instructions.

| | CPU: before | now | instructions: before | now |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, ZFS | 83.15 (80.69–85.83) | 74.79 (70.66–83.72) | 79,416 | 54,973 |
| 1 kB, tmpfs | 70.04 (68.96–74.85) | 63.31 (62.21–79.35) | 70,747 | 54,663 |
| 1 kB, 304, ZFS | 40.79 (39.63–41.81) | 31.73 (30.84–37.40), −22 % | 68,489 | 43,212 |
| 1 kB, 304, tmpfs | 38.38 (35.32–41.36) | 29.02 (27.85–31.89), −24 % | 59,931 | 44,018 |
| `res.sendFile()`, 1 kB, ZFS | 89.32 (87.38–95.12) | 92.24 (86.83–109.9) | 87,198 | 79,592 |
| `res.sendFile()`, 1 kB, tmpfs | 122.1 (120.1–135.9) | 123.7 (120.5–132.1) | 78,528 | 76,020 |
| 64 kB, ZFS | 149.0 (145.3–176.1) | 136.3 (133.2–139.7), −9 % | 83,486 | 57,060 |
| 64 kB, tmpfs | 178.6 (174.1–229.5) | 174.7 (170.7–198.6) | 74,326 | 57,608 |
| 1 MB, tmpfs | 235.5 (225.4–247.7) | 221.3 (216.6–263.2) | 77,494 | 62,151 |
| a range of 1 MB, tmpfs | 249.5 (240.9–254.8) | 231.4 (229.8–245.9) | 100,276 | 70,131 |
| 32 MB, tmpfs | 4,719 (4,573–5,515) | 4,719 (4,559–4,903) | 229,876 | 175,548 |
| `not-found` | 25.15 (24.52–27.12) | 21.66 (21.38–22.45), −14 % | 28,936 | 29,189 |

## Tried and dropped

- **No stream for a request that falls through.** It takes 166 ns with its two listeners, and is what `setHeaders` and
  the redirect to a folder work on.
- **Keeping the misses** until an event of inotify or a new time stamp of the folder says otherwise. The event comes after
  the change, and two changes can have the same time stamp. The second was built, to see the test fail.

## What is left

- A run on ext4, XFS and overlayfs.
- A tmpfs that is mounted after the first miss is not known as one: its misses take the pool, as before.
- The table of the mounts is read on the loop, once per thread, at the first miss that is not in memory: 0.5 ms here, with
  156 mounts.
- A link on a tmpfs whose target has more than 127 characters is kept in a page that can be swapped out. The loop would
  wait for it, as for any memory of the process that was.

## Reproduce

```js
/* node server.js <dist/index.js of a build, or express> <folder> */
const express = require(process.argv[2]);
const app = express();
app.use(express.static(process.argv[3]));
const user = { id: 1, name: 'Ada Lovelace', email: 'ada@example.com', roles: ['admin', 'user'], active: true,
    profile: { bio: 'She wrote the first program. '.repeat(50), links: ['https://example.com/a', 'https://example.com/b'] } };
app.get('/api/users/:id', (req, res) => { res.json(user); });
app.listen(3000, '127.0.0.1');
```

Its load, with the generator of `benchmark/express` (`run.js` builds it), for 1.5 s and then 2 s that are measured. It prints
the CPU time and the instructions of the server:

```bash
printf 'GET /api/users/42 HTTP/1.1\r\nHost: localhost\r\n\r\n' > request.http
benchmark/express/build/load 32 127.0.0.1 3000 request.http 200 1500 2000 <pid of the server> <cpu>
```

And the checks, on the file system that `TMPDIR` is on:

```bash
node tests/readfile.js
STATIC_CHANGES=60000 STATIC_SEED=1 node tests/express/lib/static-changes.js
STATIC_CHANGES=60000 node tests/express/lib/static-changes.js --against <another build>/dist/index.js
```
