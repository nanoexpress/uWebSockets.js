# Small files that are in memory (`express-files-in-memory`)

Area: `uWS.readFile()` of the addon (`src/FileReader.h`), with which `express.static()`, `res.sendFile()` and
`res.download()` stat every file and read those of up to 64 kB. The layer itself did not change. Also
`docs/index.d.ts`, `tests/readfile.js` and the scenario `patterns/after-send-file` of `tests/express/compat`. Under Bun
the function is `src/bun.js`'s own and was left alone.

Base: `c267d242`, with `uWebSockets` at `269eb93`. Engines: Node 26.15, 24.23 and 22.23. Release builds
(`-O3 -flto -march=x86-64-v3`) with gcc 14.2, tested with clang 18.1 too. Kernel 6.12.

## In short

Every file took a trip to the thread pool. Now, on Linux 5.12 and later, the event loop first asks the kernel for what it
has in memory, in a way that never waits for a disk, and only what is missing goes to the pool. What is asked in one turn
of the loop is begun together in the next, on every system.

How much of this a file gets depends on its file system:

- **The stat alone** (a 304, a HEAD, a route behind `express.static()` that has no such file) needs no thread on a local
  file system. (On tmpfs a file that does not exist still did, until [express-static-miss.md](express-static-miss.md).)
- **The bytes** need none where the file system reads without waiting: ext4, XFS, Btrfs and F2FS. overlayfs (the files of a
  container image), tmpfs and ZFS refuse. There a small file is read on the pool as before, and gains only from its
  jobs being handed over together.

That is from the sources of Linux 6.12 for all but tmpfs and ZFS, the two that this machine has.

So "refused" below is what those two do as they are, and "from memory" is with an emulation: a preloaded library that lets
the refused read through as a plain one. **No ext4 or XFS was measured.**

The layer's CPU per request, end to end, as `benchmark/express` measures it (see "Method"). The floor is the same answer by
hand on the uWS API, with a synchronous stat and read. Medians, with min–max, of seven rounds, interleaved. Node 26, 100
connections, tmpfs, µs:

| | floor | before | now, refused | now, from memory |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 57.47 (55.99–58.55) | 77.75 (76.74–84.07) | 62.55 (61.03–65.58), −20 % | 45.43 (43.32–46.19), −42 % |
| 1 kB, `res.sendFile()` | 56.70 (55.85–60.69) | 85.30 (80.66–91.81) | 71.78 (69.76–77.61), −16 % | 49.72 (47.79–52.44), −42 % |
| 304, `express.static()` | 40.22 (39.59–46.26) | 62.16 (59.17–66.73) | 33.09 (31.93–40.76), −47 % | 35.78 (34.52–37.12), −42 % |
| 64 kB, `express.static()` | 89.33 (87.60–91.37) | 130.0 (118.6–141.4) | 105.3 (94.9–118.0), −19 % | 92.99 (82.54–94.32), −28 % |

A 304 does not read: its last two columns are the same code.

With **1 connection**, where a request is alone in its turn:

| | floor | before | now, refused | now, from memory |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 79.08 (77.22–81.29) | 137.1 (132.5–143.6) | 145.5 (143.5–154.6), +6 % | 99.60 (97.08–104.04), −27 % |
| 1 kB, `res.sendFile()` | 75.31 (73.98–76.29) | 136.4 (131.1–158.5) | 139.9 (138.4–156.6), within the spread | 97.93 (94.28–111.34), −28 % |
| 304, `express.static()` | 58.57 (56.65–59.86) | 114.6 (113.4–122.7) | 79.72 (76.88–82.37), −30 % | 77.94 (76.28–81.54), −32 % |
| 64 kB, `express.static()` | 111.4 (110.7–113.4) | 188.8 (181.3–198.6) | 203.9 (185.7–210.4), within the spread | 127.5 (125.9–137.9), −32 % |

**What got slower:** a small file asked for alone where the read is refused. The loop looks it up, and the pool has to go
all the same. A second run had 128.6 (127.1–129.7) before and 136.0 (135.5–138.1) now, so the 6 % (7 to 8 µs) are real.

Responses per second and user-space instructions per request, medians, 100 connections, tmpfs, Node 26:

| | req/s: floor | before | refused | from memory | instructions: floor | before | refused | from memory |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 17,424 | 12,795 | 15,897 | 21,934 | 49,598 | 78,877 | 77,651 | 69,492 |
| 1 kB, `res.sendFile()` | 17,596 | 11,721 | 13,800 | 20,109 | 49,051 | 79,345 | 79,013 | 78,394 |
| 304, `express.static()` | 24,737 | 16,127 | 30,066 | 27,946 | 38,940 | 60,320 | 58,716 | 68,191 |
| 64 kB, `express.static()` | 11,192 | 7,693 | 9,464 | 10,752 | 53,972 | 73,401 | 82,653 | 129,515 |

The instructions are not where the gain is. They differ by 16 % between two processes that run the same code (the last two
columns of the 304), and for 1 kB by less. For 64 kB their median went up, with up to 1.8 times as many in one round as in
another of the same process. The garbage collections are as many as before (38 full ones for 40,000 answers). The cause was
not found.

Node 24 and 22, 100 connections, tmpfs:

| | before | now, refused | now, from memory |
| --- | ---: | ---: | ---: |
| 1 kB, Node 24 | 85.46 (83.09–88.58) | 68.44 (66.05–72.26), −20 % | 49.10 (45.39–51.17), −43 % |
| 304, Node 24 | 63.45 (62.89–65.14) | 35.13 (33.15–35.94), −45 % | 34.38 (33.19–37.44), −46 % |
| 1 kB, Node 22 | 85.83 (84.43–86.84) | 70.69 (69.56–71.36), −18 % | 49.18 (48.30–52.08), −43 % |
| 304, Node 22 | 70.37 (69.40–78.81) | 40.08 (38.42–44.27), −43 % | 37.49 (37.35–40.34), −47 % |

ZFS, Node 26, 100 connections:

| | before | now, refused | now, from memory |
| --- | ---: | ---: | ---: |
| 1 kB, `express.static()` | 93.66 (91.93–97.63) | 77.98 (76.82–84.31), −17 % | 56.66 (55.45–60.96), −40 % |
| 1 kB, `res.sendFile()` | 105.7 (103.3–110.8) | 86.26 (83.62–97.77), −18 % | 67.25 (63.71–73.45), −36 % |
| 304, `express.static()` | 69.76 (68.81–73.44) | 36.83 (36.04–38.21), −47 % | 36.53 (36.00–37.62), −48 % |
| 64 kB, `express.static()` | 128.7 (128.0–150.5) | 136.9 (126.9–147.8), within the spread | 106.8 (94.4–108.9), −17 % |
| a route behind `express.static()` | 73.46 (72.46–77.66) | 42.42 (39.62–44.62), −42 % | 43.33 (41.87–46.31), −41 % |

So far the loop and the pool shared one logical processor. With its sibling as well, so that the pool can run beside the
loop, Node 26, 100 connections, tmpfs:

| | before | now, refused | now, from memory | responses/s: before, refused, from memory |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, `express.static()` | 107.6 (103.1–115.3) | 60.52 (59.64–61.94), −44 % | 45.93 (45.40–47.37), −57 % | 14,177, 20,733, 22,038 |
| 304, `express.static()` | 68.21 (67.74–69.16) | 32.76 (31.57–33.26), −52 % | 34.44 (32.77–35.19), −50 % | 20,523, 30,636, 29,180 |
| 64 kB, `express.static()` | 154.3 (136.8–166.9) | 145.0 (135.2–151.0), within the spread | 102.6 (89.4–109.2), −33 % | 10,597, 10,884, 11,147, within the spread |

## Method

- As in [express-files.md](express-files.md): two physical cores of a shared Xeon E5-2696 v3, the server pinned to one
  logical processor (but for the last table above), the load generator to both of the other core;
  `benchmark/express/run.js`; CPU time of all threads from `/proc/<pid>/stat`; the subjects interleaved, their order turning
  every round; here 1 s of warm-up and 2 s measured.
- "before" is the package built from `c267d242`, one more subject in the same process.
- The emulation replaces `syscall()` of the C library: `preadv2()` with `RWF_NOWAIT` is passed on without the flag. On tmpfs
  that is a copy from the page cache, as on ext4 and XFS.
- The client is on the same machine. Answers that leave together also wake it less often: how much of the gain that is, a
  network would show.

## Where the time went

The reading "the trip to the pool" is right for a request that is alone, and half of it for 100 at a time.
`uWS.readFile()` alone, Node 26, one core, CPU µs per call, five rounds:

| | pool | in memory, on the loop |
| --- | ---: | ---: |
| 1 kB, one at a time | 42.30 (41.75–43.28) | 17.97 (17.37–18.79) |
| 64 kB, one at a time | 92.29 (90.07–100.08) | 38.42 (36.28–42.21) |
| its stat, one at a time | 27.08 (24.76–27.31) | 9.62 (9.19–10.44) |
| 1 kB, 100 at once | 11.79 (10.21–12.04) | 12.53 (11.59–12.69) |
| 64 kB, 100 at once | 49.93 (48.07–50.97) | 29.55 (27.58–30.04) |
| its stat, 100 at once | 8.39 (8.34–9.04) | 5.63 (5.42–5.74) |

1. **One at a time, the trip**: two threads waking each other, four context switches per call.
2. **Together, the waking one by one.** libuv wakes a thread for each job queued on its own, and takes jobs queued
   together in one go. Handing over a turn's jobs together, and nothing else, took 1 kB on ZFS from 93.27 (93.09–96.51) to
   79.17 (74.97–82.02) µs.
3. **Together, the answers.** Of 24 µs between the floor and the pool (1 kB, tmpfs), reading synchronously within the call
   saved 4.5; the same read for all requests of a turn, in the next turn, saved 27.3. The same code for 100 requests in a
   row is cheaper than each request from its parsing to its answer, in user space and in the kernel.
4. **64 kB: the allocator**, about 20 µs. The pool's threads give the memory back and fetch it again for every file
   (131.14 µs; 110.43 with that turned off).

## What changed

All in `src/FileReader.h`:

1. `readFile()` only notes the job. `begin()` runs once in the next turn of the loop, after what the callers queued, takes
   all jobs noted, tries each in memory, hands the rest to the pool together and calls back for those that are done.
2. `fromMemory()`, on Linux, tries a job with three calls that do not wait:
   - `openat2(O_PATH, RESOLVE_CACHED)` and `statx()`: the stat. A path that is not there ends here, and so does a file of
     which only the stat is wanted, one above the limit, a directory, a FIFO or a device. `O_PATH` does not open them.
   - for a regular file of up to 64 kB, `openat2(O_RDONLY, RESOLVE_CACHED)` and `statx()` again, as the pool does too.
   - `preadv2(RWF_NOWAIT)`.
3. Whatever does not succeed goes on in the pool, from where it got to: with the stat, and with the open descriptor.

A refusal is remembered, per thread of JavaScript: `ENOSYS` (before Linux 5.6), `EINVAL` (before 5.12) and `EPERM` (a
container that does not allow `openat2`) end all tries; any error of the read but `EAGAIN` ends the reads on that device.
On macOS and Windows `fromMemory()` is empty. The numbers of the calls are written out, since musl and older headers
lack them.

## Why it is safe

**The loop does not wait for a disk.**

- The lookup: the kernel gives `EAGAIN` rather than read a directory. Seen on both file systems here, for a name that does
  not exist: on ZFS the first time, on tmpfs each time.
- The stat of what is open is in memory. Not so on NFS, SMB and FUSE, where it may ask another machine or process. They are
  told by what `statx()` leaves out (whether the file is immutable), and go to the pool.
- The read gives `EAGAIN`, or what there is, rather than wait. A short read goes to the pool.
- Not covered: opening a file that is encrypted (fscrypt) or sealed (fs-verity) may read its keys or its seal the first
  time, also with `RESOLVE_CACHED`. From the sources of Linux 6.12, not measured.

What could not be shown: a file sent out of the page cache and read again. tmpfs keeps its files there, ZFS does not use it.
The emulation answers `EAGAIN` or half of the file instead, and those calls were seen to take the pool.
`tests/readfile.js` prints what an evicted file does where the file system allows it (GNU `dd oflag=nocache`). That line
has not run yet.

**The callback always comes in a later turn**, after the ticks, promises and immediates of the caller. An application sets
headers after `res.sendFile()` or `next()` has returned, and a build that called back at once lost them (51 differences in
`patterns/after-send-file`). Being later costs nothing, see "Where the time went".

**The results are the same**, whichever way a call takes:

- 800,000 random calls, the old build against the new: 73 paths (files being rewritten, links, loops of links, a FIFO,
  devices, `/proc`, no permission, names too long) with 11 limits. On tmpfs, on ZFS and with six emulations; 100,000 each.
  0 differ in the error, the bytes or the stat. Left out were the access time, which each read moves, the count of blocks on
  ZFS, which it fills in after a write, and the times of `/proc`, `/sys` and `/dev`.
- `tests/readfile.js` runs again on nine emulated kernels and file systems, and checks there which way a call takes and how
  often a kernel that refuses is asked. New too: a path that another thread gives to a FIFO and to other files during
  20,000 calls. It passes on Node 22, 24 and 26, with gcc and clang, and with ASan and UBSan.
- Express's own suite, the harness and the file tests of the layer give what they gave before, on all engines.

**When the file is not in memory**, the try costs little. `EAGAIN` for every read (emulated), tmpfs, Node 26:

| | before | now, not in memory |
| --- | ---: | ---: |
| 1 kB, 100 connections | 78.06 (76.06–104.77) | 70.26 (66.24–72.29) |
| 64 kB, 100 connections | 128.6 (122.7–132.0) | 118.0 (105.5–122.9) |
| 1 kB, 1 connection | 128.6 (127.1–129.7) | 132.1 (130.4–133.6) |
| 64 kB, 1 connection | 194.0 (189.1–213.9) | 200.3 (187.6–212.8) |

## What another request waits

`GET /text`, one at a time on its own connection, while 100 connections load a file. Node 26, tmpfs, seven rounds of 2 s, the
server busy all the time; medians with min–max, ms:

| | files/s | p50 | p90 | p99 |
| --- | ---: | ---: | ---: | ---: |
| 1 kB, floor | 16,189 | 10.8 (5.7–11.7) | 11.6 (6.1–12.1) | 12.9 (6.6–16.4) |
| 1 kB, before | 11,391 | 3.3 (3.1–3.6) | 5.3 (5.2–6.3) | 12.4 (11.5–13.0) |
| 1 kB, now, refused | 13,626 | 2.8 (2.7–2.9) | 3.8 (3.6–4.2) | 9.9 (8.5–12.3) |
| 1 kB, now, from memory | 19,037 | 3.3 (3.1–8.4) | 4.3 (3.5–10.1) | 10.3 (9.1–29.0) |
| 64 kB, floor | 8,634 | 11.2 (9.3–12.0) | 14.2 (12.7–20.6) | 26.8 (22.7–31.6) |
| 64 kB, before | 6,540 | 5.3 (4.7–5.9) | 8.6 (8.0–9.4) | 22.2 (19.0–25.1) |
| 64 kB, now, refused | 7,312 | 4.9 (4.7–5.6) | 7.5 (6.6–9.7) | 21.3 (19.0–26.7) |
| 64 kB, now, from memory | 8,809 | 6.4 (5.4–7.2) | 14.3 (12.3–15.7) | 24.1 (18.2–27.3) |

A turn that answers many files of 64 kB from memory is a long one: the 90th percentile went from 8.6 to 14.3 ms, as with
synchronous reads, while a third more files were sent. Nothing else in the table got worse by more than the spread. The
longest wait behind files of 1 kB from memory was 44.7 ms (26.9–81.0), 22.8 (20.0–32.2) before.

## Larger files, and the limit of 64 kB

A file read whole from memory, read whole on the pool, and sent by the kernel (`respondWithFile()`). Node 26, 100
connections, five rounds, CPU µs per request:

| file | tmpfs: from memory | pool | kernel | ZFS: from memory | pool | kernel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 kB | 44.8 (44.5–47.8) | 64.6 (63.2–67.8) | 65.3 (64.5–68.8) | 57.6 (57.0–62.8) | 77.1 (75.3–82.9) | 90.4 (90.2–94.6) |
| 4 kB | 51.1 (49.4–52.7) | 70.2 (69.2–71.1) | 68.0 (66.6–72.4) | 56.5 (56.1–60.7) | 80.2 (79.5–82.4) | 88.0 (86.0–95.5) |
| 16 kB | 54.5 (53.1–55.3) | 74.4 (72.6–75.2) | 65.5 (65.0–71.0) | 63.9 (60.9–68.7) | 85.8 (84.0–86.7) | 95.2 (94.0–102.1) |
| 32 kB | 74.6 (72.4–76.9) | 91.4 (87.0–97.0) | 68.4 (68.1–74.1) | 84.9 (80.7–87.4) | 110.7 (98.2–113.6) | 103.4 (100.5–114.2) |
| 64 kB | 97.6 (87.3–102.7) | 114.6 (109.5–118.4) | 75.6 (74.0–80.5) | 96.8 (86.2–112.5) | 129.0 (124.4–130.9) | 108.4 (107.7–117.5) |
| 128 kB | 135.6 (134.8–140.0) | 151.6 (143.7–159.8) | 81.7 (80.7–86.4) | 139.5 (137.3–146.9) | 147.8 (147.2–174.5) | 129.5 (128.3–140.9) |
| 256 kB | 224.4 (218.3–226.5) | 265.0 (250.6–271.1) | 96.0 (93.7–102.1) | 228.1 (225.6–232.1) | 276.9 (270.3–284.1) | 190.2 (185.3–201.7) |

Reading larger files on the loop does not pay: above 64 kB the kernel is cheaper (at 128 kB on ZFS within the spread). Where
it can hand out the pages (tmpfs here) it already is above 16 to 32 kB, and at 64 kB by 23 to 34 %. `WHOLE_MAX` stays at
64 kB all the same: `respondWithFile()` opens and sends on the loop, so a file that is not in memory would hold it. A lower
limit for files that are in memory, and the pool for the rest, is open.

## Tried and dropped

- **The three calls within `readFile()`**, and one job at a time to the pool: 1 kB on ZFS, where the read is refused, went
  from 87.97 (86.69–90.83) to 105.56 (103.98–107.83) µs, and from 89.32 (88.27–90.68) to 119.50 (117.91–119.93) when the file
  system was asked for the read every time. `begin()` and the memory of refusals come from this.
- **Remembering the paths it refused**, to go to the pool without a stat: 3 µs, within the spread.

## What is left

- A run on ext4 or XFS: `node tests/readfile.js` prints which way a small file takes there, and what an evicted one does.
- overlayfs, the files of a container image, refuses the read. Static files on a volume do better, if its file system reads
  without waiting.

## Reproduce

Build the package (`dist/`), then, with `TMPDIR` on the file system to measure:

```bash
cd benchmark/express
node run.js --subjects uws,uws-express --scenarios static,static-304,static-64k,sendfile
node run.js --subjects uws,uws-express --scenarios static,static-304,static-64k,sendfile --connections 1
node ../../tests/readfile.js
```

For "before", the same with `--target <a checkout of c267d242>/dist/index.js` (here both ran in one process, as one more
subject).
