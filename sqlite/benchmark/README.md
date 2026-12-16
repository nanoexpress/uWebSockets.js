# The API of `bun:sqlite` on Node.js

What this package is for its users stands in [../README.md](../README.md). This is how it works, why it is made that way,
how fast it is and how that was measured and checked.

Base: `c267d242`. Engines: Node.js 22.23.5, 24.23.0 and 26.15.0, Bun 1.4.5. Release builds (`-O3 -flto -march=x86-64-v3`)
with gcc 14.2. Xeon E5-2696 v3, shared and loaded, kernel 6.12. What is not finished is under [What is left](#what-is-left).

## In short

- What is written for `bun:sqlite` runs on Node.js 22, 24 and 26 without a change. 7,805 results call by call and 100,000
  random sequences are those of Bun, but for what [the page for users](../README.md#differences-from-bun) lists.
- In memory 21 of 23 operations took at most 10 % more time than on Bun on Node.js 22 and 24 and all 23 on 26, and most of
  them less. [What misses the bar](#what-misses-the-bar): `JSON.stringify` of rows on Node.js 22 and 24, whose time is V8's
  own, `db.run()` with values on 22 (1.12 times), and blobs on 24 (1.11 times).
- In memory every operation is faster than with `node:sqlite` (1.2 to 15 times) and with better-sqlite3 (1.5 to 18 times), on
  a file nearly every one.
- Rows that are kept take no more memory than with the best of the two, and databases that are dropped far less. A process
  takes 2 to 6 MB more than with `node:sqlite`, which Node.js has inside, and [`all()` fills V8's heap sooner](#memory).
- The main package does not change but for the getter `sqlite`: its binaries are the same to the byte.

## Where SQLite comes from

Bun 1.4.5 and Node.js 22.23.5, 24.23.0 and 26.15.0 all have SQLite 3.54.1, so a query plan, a rounding or the text of an
error is the same on both as long as this package has that release too. There are three copies of it:

| Copy | Its `sqlite3.c` |
| --- | --- |
| the amalgamation of sqlite.org | the release |
| `deps/sqlite` of Node.js | the same file, byte for byte |
| `src/jsc/bindings/sqlite` of Bun | the same release, with another parser: 30 places differ |

The parser of Bun's copy is generated with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`. With it `DELETE FROM t ORDER BY a LIMIT 10`
is SQL; in the other two it is a syntax error, and no option of the compiler changes that, because the parser in the
amalgamation is generated code. SQL that is written for Bun has to run, so `build.c` fetches Bun's copy, pinned by its
commit as simdjson is. The options of the compiler are Bun's as well. The tests compare `pragma compile_options`, the
functions, modules and collations with Bun's.

To take the release of sqlite.org or the copy of Node.js instead is to change two lines in `prepare_sqlite()` of `build.c`.
What is lost is that one form of SQL, and the tests that have it fail.

Not done: to generate the parser from `src/parse.y` of SQLite 3.54.1 (`lemon -DSQLITE_ENABLE_UPDATE_DELETE_LIMIT`) and hold
it against the one in the file, as the proof that Bun changed nothing else. The text of the two files was compared.

## How it works

`index.js` hands out `bun:sqlite` on Bun. On Node.js it loads `lib/`, the part in JavaScript, and that the addon for the
version of Node.js, the processor and the C library. `src/addon.cpp` is written against the API of V8 itself, like the main
addon. Nothing is initialized before a database is opened.

| File | What it has |
| --- | --- |
| `lib/database.js` | `Database`: the arguments of its methods, the cache of `query()`, transactions, functions and hooks |
| `lib/statement.js` | `Statement`: the arguments of its methods, iterators |
| `lib/parameters.js` | what the arguments of a call mean as parameters: one by one, a list, an object with names |
| `lib/rows.js` | objects out of the values of rows |
| `src/Connection.h` | connections and statements, and who keeps what alive; errors |
| `src/Database.h`, `src/Statement.h` | what `lib/` calls of both |
| `src/Functions.h` | functions, aggregates and hooks of the user |
| `src/Values.h` | values of SQL as values of JavaScript and back |
| `src/sqlite.c` | SQLite, and three things that its API does not tell or tells slowly |

**Rows.** V8 makes an object slowly when it is asked from outside, one property after the other. So the addon gives the
values of as many rows as fit into 4,096 in one flat array, and JavaScript makes the objects with a constructor that is
compiled for the names of the columns, once a statement has given 256 rows. Before that, and where code from strings is
forbidden, a loop makes them. Statements with the same columns share a constructor. `get()` has the addon call that
constructor with the values as its arguments: V8 takes longer to make a small array from outside (80 to 110 ns) than for the
call. A single column needs neither.

`iterate()` crosses the border for each row, so it has the cheapest way over it. Numbers and NULLs are in memory that the
addon and JavaScript share, the first text or blob is what the addon returns, and each further one is a small call. With the
call of the constructor a row of two or three columns took 1.25 to 1.5 times as long as on Bun. Whole numbers of 32 bits are
apart from the others, because V8 can make an object of each number that it reads from an array of doubles: a kept row of two
took 80 bytes then, in place of 48.

**Doubles.** V8 notes for each property of such objects what it has held so far. One that has held only numbers gets a box of
its own for each double, and the value is copied into it. So each constructor makes two rows first, of nothing but NULL and
of nothing but 0: then V8 expects anything there. That takes 5 to 6 % off rows of numbers.

**Objects that die young.** A literal with all the keys is as fast as a constructor, until V8 sees that the first results
lived long and makes every later one in the old part of its heap, where only a full collection frees them.

| 100 rows of long texts, ns per row | Literal | Constructor |
| --- | ---: | ---: |
| Node.js 24 | 4,273–4,794 | 1,065–1,160 |
| Node.js 26 | 2,679–3,433 | 1,066–1,168 |

**Text.** SQLite does not check that text is UTF-8. What is ASCII goes into a string as it is. Anything else is decoded by
`decode()` in `Values.h`, which gives the same characters for broken UTF-8 as V8 and Bun:

| ns for one text | V8 (22, 24, 26) | Node.js's own (22, 24, 26) | here (22, 24, 26) |
| --- | ---: | ---: | ---: |
| 104 bytes, one character not ASCII | 342, 289, 264 | 356, 252, 275 | 138, 130, 140 |
| 1,040 bytes, mixed | 3,667, 3,922, 2,768 | 3,673, 1,497, 1,527 | 952, 958, 1,011 |
| 1,040 bytes of Russian | 7,002, 7,050, 6,524 | 7,111, 1,038, 1,139 | 1,502, 1,485, 1,508 |
| 900 bytes of Japanese | 5,703, 5,936, 5,280 | 5,677, 806, 815 | 1,206, 1,091, 1,205 |

**Blobs.** To make an `ArrayBuffer` for one and to free it takes V8 several times as long as to copy the bytes, so blobs of up
to 8 KiB share one, as what `Buffer.from()` returns does. The addon copies them one after the other into a buffer of 64 KiB,
the size that Node.js 24 and 26 have for their own, and JavaScript makes the arrays, which takes it 70 ns and from outside
100 to 180. No two blobs have a byte in common, each begins where an array of any type can, and what keeps a buffer alive is
its blobs and nothing else. Longer ones have a buffer of their own. On Node.js 22 the bytes of a new buffer are 0, on 24
and 26 they are whatever the memory had: see [Tried and dropped](#tried-and-dropped).

Nobody can take such a buffer away from the other blobs. On Node.js 24 and 26 V8 refuses to detach it, as it does with the
one of `Buffer.from()`. The V8 of Node.js 22 would end the process when somebody tries, so there the buffer is marked as
untransferable instead, and only `buffer.transfer()` can still take it, also the one of `Buffer.from()`. The addon looks for
that before each blob, and then has a new one.

**Parameters.** They are the arguments of the native method. An object with names is read by JavaScript, after 1,000 times by
a function that is compiled for the names of the statement.

**`prepare()` again.** Applications call `db.prepare(sql).get(id)` in a request, and to compile that query takes SQLite 6 to
10 µs, six times as long as to run it. A `Statement` of Bun is a compiled one each time. Here the last 64 statements of
`prepare()` are known by their SQL: when the same is prepared again, the new statement takes the compiled one over from the
older one, unless that is in the middle of a run. The older one keeps the values of its parameters, and is compiled again
if it is used after all. A change of the schema ends this, also one by another connection. Nothing is kept alive for it: a
compiled statement goes with its object, by `finalize()`, by the collector or with the database, and is then forgotten here.

**Lifetimes.** A statement holds its database, so the collector finds both dead or neither. What it finds is finalized, and
without running any function of the user. Each thread has an environment of its own, and the end of a worker closes what it
had open. `close()` finalizes the statements of `query()` and leaves those of `prepare()` usable, as in Bun; `close(true)`
and `using` end all of them.

**Errors** of SQLite are made where they happen, with `code`, `errno` and `byteOffset`, and the same text as in Bun.

## Speed

A subject is one process, and the subjects take turns on one processor core that nothing else uses (`benchslot`, see [the
other write-ups](../../benchmark/optimizations/README.md#reading-them)). Each runs all of the operations in `workloads.js`
one after the other, as an application does, whose functions are not compiled for a single query. Half of the time of an
operation is to warm up. The median, with the lowest and highest, in ns per operation, and per row where the name
says how many rows there are. "this" is this package, `better` is better-sqlite3 13.2.0, built from its source with the same
compiler. What every subject read is compared by a checksum.

The loop that repeats an operation is a small function of its own. As a part of the whole file it took V8 100 ms to compile
while it ran, on the core of what was measured, and whichever operation ran then looked slow. That was all by which `get()`
with a named parameter (1.14 and 1.11 times on Node.js 24 and 26) and a single insert (1.17 times on 22) once missed the bar.
The same package, measured again with the small loop, took 0.90, 0.91 and 0.89 times the time of Bun for the first and 0.93,
1.00 and 0.94 times for the second.

The first two tables are of the final code. In memory, 13 passes:

| ns | bun:sqlite | this 22 | this 24 | this 26 |
| --- | ---: | ---: | ---: | ---: |
| get: a row by key | 1144 (1134–1489) | 1091 (1013–1384) 0.95× | 1049 (1018–1300) 0.92× | 1045 (997–1190) 0.91× |
| get: a row by key, named parameter | 1153 (1135–1532) | 1132 (1068–1737) 0.98× | 1085 (1057–1285) 0.94× | 1089 (1060–1373) 0.94× |
| get: a scalar | 107 (104–123) | 107 (104–132) 1.00× | 118 (115–156) 1.10× | 106 (103–131) 0.99× |
| all: 20 rows | 478 (465–501) | 381 (374–425) 0.80× | 385 (375–599) 0.81× | 426 (418–449) 0.89× |
| all: 20 rows, every field read | 494 (480–901) | 385 (379–456) 0.78× | 384 (379–553) 0.78× | 399 (393–416) 0.81× |
| all: 1000 rows | 427 (417–847) | 346 (336–384) 0.81× | 355 (349–455) 0.83× | 351 (345–457) 0.82× |
| all: 1000 rows, every field read | 435 (423–866) | 357 (340–394) 0.82× | 373 (363–487) 0.86× | 357 (343–463) 0.82× |
| all: 1000 rows, JSON.stringify | 625 (601–681) | 824 (761–869) 1.32× | 815 (809–1111) 1.31× | 538 (532–713) 0.86× |
| values: 20 rows | 529 (509–557) | 408 (399–467) 0.77× | 436 (416–645) 0.82× | 454 (440–597) 0.86× |
| values: 1000 rows | 477 (462–597) | 371 (366–438) 0.78× | 378 (365–447) 0.79× | 430 (373–551) 0.90× |
| iterate: 20 rows | 529 (506–561) | 454 (446–464) 0.86× | 463 (451–647) 0.88× | 460 (455–630) 0.87× |
| iterate: 1000 rows | 479 (449–549) | 424 (413–440) 0.89× | 418 (408–547) 0.87× | 414 (411–568) 0.86× |
| iterate: 1000 rows of two numbers | 152 (148–157) | 143 (138–148) 0.94× | 144 (139–195) 0.95× | 141 (136–207) 0.93× |
| iterate: 1000 rows of two texts | 274 (263–285) | 272 (267–283) 0.99× | 270 (260–361) 0.99× | 268 (262–371) 0.98× |
| all: 100 rows of long texts | 1418 (1327–1529) | 963 (908–1049) 0.68× | 921 (890–984) 0.65× | 924 (905–1229) 0.65× |
| all: 100 rows of numbers | 442 (432–453) | 410 (405–473) 0.93× | 396 (392–538) 0.90× | 414 (396–548) 0.94× |
| all: 100 rows of blobs | 792 (761–933) | 747 (726–811) 0.94× | 879 (707–1306) 1.11× | 627 (600–1089) 0.79× |
| run: 100 inserts in a transaction | 753 (734–954) | 701 (668–750) 0.93× | 649 (627–677) 0.86× | 632 (614–875) 0.84× |
| run: an insert | 1268 (1248–1381) | 1275 (1230–1668) 1.01× | 1229 (1157–1307) 0.97× | 1233 (1174–1589) 0.97× |
| run: an update by key | 1081 (1022–1372) | 1020 (998–1162) 0.94× | 974 (962–1045) 0.90× | 972 (958–1422) 0.90× |
| prepare each time, get | 9400 (9060–9952) | 2309 (2169–2526) 0.25× | 2186 (2048–2685) 0.23× | 2295 (2039–2720) 0.24× |
| query from the cache, get | 1411 (1295–1484) | 1144 (1096–1515) 0.81× | 1251 (1077–1341) 0.89× | 1245 (1040–1448) 0.88× |
| db.run: an update with values | 4216 (3492–4524) | 4730 (4450–7137) 1.12× | 3841 (3619–4374) 0.91× | 3778 (3424–4874) 0.90× |

On a file (ZFS) with `journal_mode = wal` and `synchronous = normal`, 9 passes:

| ns | bun:sqlite | this 22 | this 24 | this 26 |
| --- | ---: | ---: | ---: | ---: |
| get: a row by key | 3695 (3591–3834) | 3304 (3152–3493) 0.89× | 3361 (3245–3500) 0.91× | 3487 (3379–5126) 0.94× |
| get: a row by key, named parameter | 3596 (3491–5063) | 3359 (3281–3642) 0.93× | 3397 (3348–3659) 0.94× | 3445 (3310–6068) 0.96× |
| get: a scalar | 113 (105–121) | 105 (104–111) 0.93× | 119 (115–124) 1.05× | 106 (102–144) 0.94× |
| all: 20 rows | 619 (608–641) | 501 (489–578) 0.81× | 567 (549–627) 0.92× | 568 (560–582) 0.92× |
| all: 20 rows, every field read | 638 (624–653) | 506 (501–583) 0.79× | 528 (518–579) 0.83× | 531 (520–545) 0.83× |
| all: 1000 rows | 433 (429–443) | 352 (343–430) 0.81× | 371 (357–383) 0.86× | 363 (354–436) 0.84× |
| all: 1000 rows, every field read | 445 (430–470) | 368 (350–436) 0.83× | 385 (374–397) 0.87× | 370 (357–537) 0.83× |
| all: 1000 rows, JSON.stringify | 645 (620–664) | 850 (766–940) 1.32× | 884 (817–932) 1.37× | 558 (544–570) 0.86× |
| values: 20 rows | 675 (651–696) | 534 (520–624) 0.79× | 606 (584–624) 0.90× | 579 (545–596) 0.86× |
| values: 1000 rows | 483 (470–533) | 386 (382–461) 0.80× | 387 (378–423) 0.80× | 428 (379–552) 0.89× |
| iterate: 20 rows | 733 (702–815) | 580 (566–668) 0.79× | 594 (582–673) 0.81× | 568 (562–661) 0.77× |
| iterate: 1000 rows | 488 (474–508) | 432 (419–496) 0.89× | 416 (411–434) 0.85× | 428 (420–482) 0.88× |
| iterate: 1000 rows of two numbers | 158 (155–177) | 151 (146–156) 0.95× | 150 (146–155) 0.95× | 150 (147–170) 0.95× |
| iterate: 1000 rows of two texts | 282 (275–290) | 282 (275–360) 1.00× | 280 (273–309) 0.99× | 274 (270–347) 0.97× |
| all: 100 rows of long texts | 2936 (2846–3088) | 2319 (2203–2408) 0.79× | 2307 (2196–2460) 0.79× | 2305 (2234–2482) 0.79× |
| all: 100 rows of numbers | 467 (464–494) | 445 (435–460) 0.95× | 445 (423–715) 0.95× | 424 (417–456) 0.91× |
| all: 100 rows of blobs | 2372 (2304–2798) | 2197 (2086–2492) 0.93× | 2533 (2109–2782) 1.07× | 2632 (2407–2872) 1.11× |
| run: 100 inserts in a transaction | 1602 (1506–2267) | 1424 (1368–3405) 0.89× | 1420 (1332–1621) 0.89× | 1470 (1325–2129) 0.92× |
| run: an insert | 52614 (33509–150663) | 54498 (39040–135699) 1.04× | 47068 (33108–88107) 0.89× | 45031 (34575–61651) 0.86× |
| run: an update by key | 5447 (5325–5658) | 5346 (5153–5729) 0.98× | 5252 (5180–7692) 0.96× | 5141 (5027–5642) 0.94× |
| prepare each time, get | 13750 (13314–14645) | 4481 (4324–5339) 0.33× | 4837 (4517–5137) 0.35× | 4827 (4532–5141) 0.35× |
| query from the cache, get | 3784 (3714–4337) | 3436 (3275–3720) 0.91× | 3466 (3384–3648) 0.92× | 3481 (3359–3872) 0.92× |
| db.run: an update with values | 9497 (9239–9795) | 10188 (9999–11045) 1.07× | 11511 (10455–12155) 1.21× | 10412 (8870–12236) 1.10× |

The other clients, 7 passes of an earlier run beside its own Bun, in memory:

| ns | bun:sqlite | node:sqlite 22 | better 22 | node:sqlite 24 | better 24 | node:sqlite 26 | better 26 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| get: a row by key | 1176 (1156–1229) | 3312 (3256–3431) 2.82× | 1765 (1639–2244) 1.50× | 2664 (2589–4664) 2.27× | 1946 (1795–2889) 1.65× | 2322 (2218–2618) 1.97× | 1812 (1686–2018) 1.54× |
| get: a row by key, named parameter | 1210 (1173–1403) | 4234 (4169–6624) 3.50× | 2257 (2111–2435) 1.87× | 4133 (3984–6565) 3.42× | 2474 (2364–2701) 2.05× | 2947 (2851–3386) 2.44× | 2301 (2082–2557) 1.90× |
| get: a scalar | 112 (106–217) | 823 (780–925) 7.33× | 528 (511–641) 4.70× | 795 (728–882) 7.08× | 638 (567–782) 5.68× | 596 (585–624) 5.31× | 560 (547–797) 4.99× |
| all: 20 rows | 511 (491–547) | 1456 (1358–1647) 2.85× | 776 (733–869) 1.52× | 1440 (1293–1610) 2.82× | 792 (769–987) 1.55× | 1484 (1468–1690) 2.91× | 770 (731–1133) 1.51× |
| all: 20 rows, every field read | 525 (511–614) | 2455 (2318–2555) 4.68× | 781 (736–850) 1.49× | 2247 (2175–4876) 4.28× | 810 (801–972) 1.54× | 1580 (1489–1975) 3.01× | 760 (748–794) 1.45× |
| all: 1000 rows | 456 (447–893) | 1356 (1223–1377) 2.97× | 712 (659–790) 1.56× | 1343 (1188–1777) 2.94× | 796 (673–871) 1.74× | 1589 (1442–1850) 3.48× | 691 (668–906) 1.51× |
| all: 1000 rows, every field read | 455 (447–474) | 2119 (2083–2206) 4.65× | 698 (677–790) 1.53× | 2087 (2029–2732) 4.58× | 698 (681–784) 1.53× | 1417 (1407–1669) 3.11× | 695 (666–819) 1.53× |
| all: 1000 rows, JSON.stringify | 674 (648–754) | 2190 (2154–2390) 3.25× | 1211 (1144–1239) 1.80× | 2213 (2109–2654) 3.29× | 1271 (1217–1346) 1.89× | 1827 (1781–2117) 2.71× | 945 (877–1223) 1.40× |
| values: 20 rows | 560 (548–619) | 795 (772–842) 1.42× | 750 (722–843) 1.34× | 886 (858–1655) 1.58× | 801 (749–992) 1.43× | 877 (863–1040) 1.57× | 746 (721–848) 1.33× |
| values: 1000 rows | 510 (494–572) | 742 (717–809) 1.46× | 696 (669–751) 1.36× | 1060 (892–1585) 2.08× | 694 (667–891) 1.36× | 834 (809–959) 1.64× | 695 (667–760) 1.36× |
| iterate: 20 rows | 608 (556–655) | 4361 (4279–5398) 7.17× | 1435 (1345–1683) 2.36× | 3136 (3027–5046) 5.16× | 1598 (1508–3209) 2.63× | 2063 (1909–2440) 3.39× | 1481 (1415–1685) 2.44× |
| iterate: 1000 rows | 547 (523–563) | 4127 (4045–7532) 7.55× | 1186 (1127–1318) 2.17× | 2843 (2694–2916) 5.20× | 1291 (1218–2366) 2.36× | 1879 (1844–2142) 3.44× | 1210 (1188–1228) 2.21× |
| iterate: 1000 rows of two numbers | 161 (153–212) | 2260 (2122–3734) 14.05× | 748 (701–825) 4.65× | 1563 (1432–1833) 9.72× | 772 (749–1561) 4.80× | 1169 (1050–1548) 7.27× | 797 (728–1037) 4.96× |
| iterate: 1000 rows of two texts | 306 (279–329) | 2704 (2133–4321) 8.84× | 891 (834–1105) 2.91× | 1706 (1615–1875) 5.58× | 990 (936–1869) 3.24× | 1238 (1204–1353) 4.05× | 917 (909–951) 3.00× |
| all: 100 rows of long texts | 1802 (1658–2214) | 2943 (2652–4859) 1.63× | 2261 (2138–4765) 1.25× | 2705 (2577–3098) 1.50× | 3906 (3596–7712) 2.17× | 2576 (2482–2763) 1.43× | 3910 (3145–4078) 2.17× |
| all: 100 rows of numbers | 452 (440–464) | 1530 (1376–3037) 3.39× | 748 (712–983) 1.66× | 1433 (1324–1498) 3.17× | 748 (715–1751) 1.65× | 1754 (1739–1827) 3.88× | 768 (730–872) 1.70× |
| all: 100 rows of blobs | 997 (926–1088) | 4037 (3150–6889) 4.05× | 3258 (2990–4306) 3.27× | 4422 (3514–5331) 4.44× | 5254 (4411–7629) 5.27× | 4684 (4394–5020) 4.70× | 4396 (4011–5383) 4.41× |
| run: 100 inserts in a transaction | 791 (757–876) | 1648 (1620–3057) 2.08× | 2124 (1819–2632) 2.68× | 1145 (996–1329) 1.45× | 1876 (1828–3412) 2.37× | 1157 (994–1213) 1.46× | 1664 (1638–2626) 2.10× |
| run: an insert | 1367 (1308–1759) | 2516 (2459–4638) 1.84× | 2855 (2560–3929) 2.09× | 1676 (1633–2058) 1.23× | 2575 (2537–4762) 1.88× | 1644 (1591–1788) 1.20× | 2352 (2328–2628) 1.72× |
| run: an update by key | 1090 (1065–1390) | 1902 (1866–2003) 1.74× | 2203 (2024–2709) 2.02× | 1226 (1181–1453) 1.12× | 1961 (1814–2180) 1.80× | 1264 (1210–1292) 1.16× | 1884 (1810–1945) 1.73× |
| prepare each time, get | 10100 (9753–14523) | 22364 (15917–23440) 2.21× | 43482 (41252–54888) 4.31× | 14898 (12923–19507) 1.48× | 41833 (35160–57962) 4.14× | 15926 (14376–16992) 1.58× | 39129 (32807–44274) 3.87× |
| query from the cache, get | 1525 (1473–1956) | – | – | – | – | – | – |
| db.run: an update with values | 4444 (4179–4725) | – | – | – | – | – | – |

And on a file, where other programs used the same file system during the run, so that the highest is up to twice the lowest:

| ns | bun:sqlite | node:sqlite 22 | better 22 | node:sqlite 24 | better 24 | node:sqlite 26 | better 26 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| get: a row by key | 3764 (3648–4177) | 5924 (5639–6204) 1.57× | 4055 (3946–4709) 1.08× | 5414 (5252–7607) 1.44× | 4330 (4160–4659) 1.15× | 5126 (4652–9575) 1.36× | 4298 (4192–5702) 1.14× |
| get: a row by key, named parameter | 3810 (3539–4272) | 7360 (6971–8582) 1.93× | 4800 (4662–5450) 1.26× | 6705 (6504–8195) 1.76× | 5264 (5070–5623) 1.38× | 6255 (5886–12219) 1.64× | 5007 (4767–5688) 1.31× |
| get: a scalar | 118 (105–130) | 795 (759–865) 6.73× | 525 (514–730) 4.45× | 770 (698–1050) 6.52× | 561 (554–609) 4.75× | 600 (574–1155) 5.08× | 583 (535–729) 4.93× |
| all: 20 rows | 643 (638–1004) | 1793 (1657–1986) 2.79× | 909 (875–1432) 1.41× | 1561 (1434–1716) 2.43× | 915 (899–972) 1.42× | 1723 (1632–3198) 2.68× | 916 (881–978) 1.42× |
| all: 20 rows, every field read | 674 (646–850) | 2690 (2585–2955) 3.99× | 976 (893–1654) 1.45× | 2526 (2343–4361) 3.75× | 935 (913–980) 1.39× | 1822 (1651–3282) 2.70× | 938 (900–1714) 1.39× |
| all: 1000 rows | 461 (446–473) | 1412 (1352–2096) 3.06× | 707 (694–837) 1.53× | 1313 (1238–1613) 2.85× | 705 (679–784) 1.53× | 1594 (1455–2060) 3.46× | 727 (688–1133) 1.58× |
| all: 1000 rows, every field read | 487 (460–559) | 2192 (2110–3039) 4.50× | 709 (685–1323) 1.46× | 2124 (2050–2531) 4.37× | 727 (683–851) 1.49× | 1533 (1408–2705) 3.15× | 767 (699–835) 1.58× |
| all: 1000 rows, JSON.stringify | 694 (661–881) | 2219 (2189–2868) 3.20× | 1349 (1166–1604) 1.94× | 2232 (2159–2645) 3.22× | 1242 (1208–1776) 1.79× | 1870 (1807–3499) 2.70× | 1023 (947–1269) 1.47× |
| values: 20 rows | 755 (693–948) | 944 (910–1211) 1.25× | 945 (849–1171) 1.25× | 1004 (976–1067) 1.33× | 928 (900–1507) 1.23× | 1020 (995–1867) 1.35× | 930 (890–1090) 1.23× |
| values: 1000 rows | 512 (499–778) | 808 (723–877) 1.58× | 743 (664–923) 1.45× | 924 (882–1010) 1.80× | 714 (692–1243) 1.39× | 876 (819–1774) 1.71× | 876 (687–1119) 1.71× |
| iterate: 20 rows | 824 (772–1362) | 4866 (4539–5826) 5.91× | 1643 (1548–2421) 2.00× | 3421 (3243–3604) 4.15× | 1841 (1726–2334) 2.24× | 2252 (2111–3968) 2.73× | 1762 (1627–2598) 2.14× |
| iterate: 1000 rows | 564 (525–769) | 4306 (4100–5009) 7.64× | 1256 (1153–1610) 2.23× | 2879 (2831–2985) 5.11× | 1415 (1207–2187) 2.51× | 1920 (1839–3222) 3.41× | 1431 (1174–1806) 2.54× |
| all: 100 rows of long texts | 3238 (3047–4354) | 4141 (3979–7126) 1.28× | 2206 (2155–2698) 0.68× | 4127 (4017–4300) 1.27× | 3882 (3759–4104) 1.20× | 4279 (3942–4597) 1.32× | 4114 (3132–6480) 1.27× |
| all: 100 rows of numbers | 473 (469–492) | 1503 (1423–1901) 3.18× | 782 (749–1536) 1.65× | 1503 (1363–2373) 3.18× | 821 (743–1006) 1.73× | 1898 (1805–2126) 4.01× | 896 (769–966) 1.89× |
| all: 100 rows of blobs | 2611 (2507–3818) | 5662 (4294–6636) 2.17× | 3550 (3223–5275) 1.36× | 6030 (4463–6895) 2.31× | 5771 (5422–9281) 2.21× | 7028 (4657–8538) 2.69× | 5476 (3414–6009) 2.10× |
| run: 100 inserts in a transaction | 2402 (2153–4315) | 2989 (2273–6550) 1.24× | 3680 (2484–7150) 1.53× | 2232 (1688–3297) 0.93× | 3109 (2493–3964) 1.29× | 2258 (1705–3717) 0.94× | 2936 (2292–7197) 1.22× |
| run: an insert | 50014 (30236–65621) | 52102 (36588–75670) 1.04× | 58696 (47166–96030) 1.17× | 53436 (47712–62606) 1.07× | 58135 (51796–69553) 1.16× | 50046 (46050–56285) 1.00× | 53301 (42860–100722) 1.07× |
| run: an update by key | 5617 (5483–7858) | 6204 (6062–7472) 1.10× | 6744 (6441–12613) 1.20× | 5640 (5578–6133) 1.00× | 6998 (6379–8902) 1.25× | 5767 (5613–10333) 1.03× | 6497 (6059–10509) 1.16× |
| prepare each time, get | 15047 (14548–15970) | 21642 (19442–41905) 1.44× | 53724 (49194–91113) 3.57× | 19336 (16490–33369) 1.29× | 56872 (55045–66451) 3.78× | 21850 (20686–22880) 1.45× | 45588 (43258–51442) 3.03× |
| query from the cache, get | 3904 (3855–5490) | – | – | – | – | – | – |
| db.run: an update with values | 10871 (9943–18002) | – | – | – | – | – | – |

Against the other clients on Node.js, in memory: 1.2 to 15 times as fast as `node:sqlite` and 1.5 to 18 times as fast as
better-sqlite3, in every row and on every version. On a file the same holds but for what is mostly the time of the file
system (inserts and an update by key), where all are level, and on Node.js 22 better-sqlite3 takes 7 % less for long texts.

### What misses the bar

The bar is 10 % above the time of `bun:sqlite` on the same machine. In memory:

- **`JSON.stringify` of the rows on Node.js 22 and 24**: 1.32 and 1.31 times, on Node.js 26 0.86. It cannot be closed from
  here. The same 1,000 rows, already read, in ns per row for `JSON.stringify()` alone (the median of 7):

  | Columns | Node.js 22 | Node.js 24 | Node.js 26 | Bun |
  | --- | ---: | ---: | ---: | ---: |
  | `id` (a whole number) | 79 | 77 | 54 | 52 |
  | `id, visits` (two) | 121 | 117 | 73 | 65 |
  | `id, name` (a short text) | 139 | 136 | 82 | 69 |
  | `id, note` (a longer text) | 174 | 172 | 87 | 65 |
  | `id, score` (a real number) | 177 | 174 | 93 | 105 |
  | all six | 453 | 456 | 195 | 192 |

  That is 260 ns more than Bun takes, for each kind of column, and reading the rows takes 70 to 80 less than on Bun. No other
  object helps: rows out of `JSON.parse()` took 469 and 485 ns on Node.js 22 and 24 where those of this package took 471 and
  493. The V8 of Node.js 26 has a faster `JSON.stringify()`.
- **`db.run()` with values on Node.js 22**: 1.12 times, only after the other 22 operations. On its own it takes 4,228 ns, with
  the buffers as they were before (see below) 4,194, on Bun 4,216 after the others. V8 collects nothing while it runs. Where
  the difference comes from was not found.
- **Blobs on Node.js 24**: 1.11 times, between 0.89 and 1.65. In a process that does little else they take 0.94 times the time
  of Bun. The slow passes are those in which V8 collects the whole heap, see below.

`get()` of a scalar (`select 1`) took up to 1.36 times as long on Node.js 24 and 26 in an earlier run. That was V8, which
still compiled on the core of what was measured. Once it is warm, 101, 102 and 97 ns on Node.js 22, 24 and 26 and 104 on Bun.
After other queries 108, 117 and 107, and 103 on Bun; with a second core for V8 106, 108 and 105. All of it is on the main
thread.

On a file: `JSON.stringify` as in memory, `db.run()` with values 1.21 times on Node.js 24, blobs 1.11 times on 26.

**A large heap.** V8 collects its whole heap when 64 MB of buffers were made since the last time, unless it has collected the
young objects before. In an application with many live objects that is dear. The time for one blob in ns, in a process
without and with a million live objects (some 100 MB), the median of 5 to 7:

| Bytes, live objects | Node.js 22 before | Node.js 22 | Node.js 24 | Node.js 26 | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| 500, none | 308 | 326 | 283 | 278 | 268 |
| 500, a million | 1,447 | 351 | 2,207 | 1,152 | 637 |
| 20,000, none | 6,528 | 5,659 | 6,531 | 5,510 | 5,359 |
| 20,000, a million | 83,274 | 5,918 | 81,575 | 44,191 | 4,918 |
| 100,000, none | 29,999 | 33,118 | 30,401 | 20,889 | 23,121 |
| 100,000, a million | 421,674 | 34,451 | 405,762 | 21,442 | 22,043 |
| 1,000,000, a million | 4,511,206 | 1,691,587 | | | 309,989 |

- **Node.js 22**: V8 collects its young objects once they have 32 MB of buffers, but only looks when it allocates a buffer
  itself. "Before", the addon allocated them, to leave their bytes unset. Now `ArrayBuffer::New()` does, up to 1 MB. It sets
  the bytes to 0, and that takes less than is won: the 23 operations one after the other have blobs at 806 ns, in place of
  1,020 (Bun 932), and the process keeps 76 MB in place of 125 with blobs of 20,000 bytes.
- **Node.js 24 and 26**: there the limit for the young ones is as high as the one for the whole heap, so the second comes
  first or they are level. That is so for every buffer: `new Uint8Array(20000)` in a loop, without this package, takes
  79,548 and 23,755 ns beside a million live objects, and 4,923 and 3,801 without. `node:sqlite` takes 86,819 and 25,788. No
  function of V8's API asks for a collection of the young objects. To fill their space with garbage was tried:
  24 KB beside each shared buffer took 733 ns in one run and 6,089 in the next.

## Memory

| MB | bun:sqlite | this 22 | node:sqlite 22 | better 22 | this 24 | node:sqlite 24 | better 24 | this 26 | node:sqlite 26 | better 26 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| idle | 1.9 (1.9–1.9) | 6.7 (6.7–6.7) | 1.0 (1.0–1.0) | 8.0 (7.9–8.4) | 2.5 (1.9–2.6) | 0.5 (0.5–0.6) | 2.1 (1.9–2.5) | 2.9 (2.7–3.0) | 0.9 (0.9–1.0) | 2.9 (2.9–3.1) |
| held: heap | 31.0 (31.0–31.0) | 35.6 (35.6–35.6) | 125.6 (125.6–125.6) | 37.2 (37.2–37.2) | 35.6 (35.6–35.6) | 125.6 (125.6–125.6) | 37.2 (37.2–37.2) | 35.6 (35.6–35.6) | 37.1 (37.1–37.1) | 37.2 (37.2–37.2) |
| held: resident | 41.5 (41.1–42.2) | 36.2 (36.0–37.5) | 167.0 (167.0–167.4) | 67.2 (66.0–67.2) | 36.1 (35.8–36.6) | 172.8 (172.2–173.4) | 53.5 (53.5–53.6) | 37.9 (37.4–38.0) | 126.4 (126.2–126.9) | 49.4 (48.1–49.5) |
| dropped | 115.7 (115.1–116.1) | 88.7 (88.5–89.0) | 141.7 (141.6–142.3) | 481.4 (481.2–481.5) | 95.6 (95.6–96.1) | 153.6 (152.2–154.1) | 480.7 (480.5–481.6) | 101.4 (101.3–101.5) | 185.3 (184.9–185.6) | 485.2 (484.9–485.7) |
| peak: get: a row by key, 200000 times | 64.2 (64.1–64.3) | 54.3 (54.3–54.4) | 58.2 (58.1–58.3) | 60.4 (60.2–60.6) | 61.0 (60.7–62.2) | 66.7 (66.6–66.7) | 62.5 (62.4–62.6) | 65.7 (65.5–65.8) | 60.3 (60.3–60.6) | 66.3 (66.0–66.3) |
| peak: prepare each time, get, 20000 times | 61.0 (60.8–61.5) | 54.5 (54.5–54.6) | 56.4 (56.2–56.4) | 182.1 (181.9–182.8) | 62.1 (61.9–62.3) | 74.4 (74.3–74.5) | 183.7 (180.6–183.8) | 65.7 (65.6–65.9) | 82.8 (82.5–82.8) | 184.6 (183.5–185.2) |
| peak: all: 1000 rows, 500 times | 65.6 (65.0–66.1) | 62.5 (62.4–62.7) | 77.3 (75.3–77.4) | 64.1 (62.0–64.2) | 74.0 (73.6–74.3) | 96.3 (96.2–100.2) | 66.5 (66.3–66.6) | 77.5 (77.1–77.5) | 66.8 (66.5–67.1) | 70.3 (70.0–70.9) |
| peak: values: 1000 rows, 500 times | 64.9 (64.9–65.1) | 58.2 (58.1–58.3) | 55.2 (55.1–55.2) | 64.1 (63.5–64.2) | 65.4 (65.4–65.5) | 62.8 (62.8–62.8) | 66.4 (66.4–66.9) | 69.7 (69.4–69.8) | 66.4 (66.3–66.9) | 70.4 (70.3–70.4) |
| peak: iterate: 1000 rows, 300 times | 67.5 (67.3–67.6) | 54.3 (54.3–55.0) | 67.8 (66.5–68.2) | 60.5 (60.5–60.6) | 62.3 (61.9–62.5) | 72.1 (71.8–72.3) | 62.9 (62.7–63.2) | 65.8 (64.7–66.3) | 60.4 (60.2–60.4) | 66.1 (65.8–66.4) |
| peak: all: 100 rows of long texts, 2000 times | 65.8 (65.4–65.9) | 66.2 (66.1–66.4) | 71.7 (71.7–72.1) | 64.1 (64.0–64.8) | 73.9 (73.4–73.9) | 70.5 (70.5–79.4) | 74.5 (74.5–74.6) | 77.5 (76.9–77.6) | 74.6 (74.3–74.6) | 78.3 (78.2–78.5) |
| peak: all: 100 rows of blobs, 1500 times | 63.4 (62.6–63.6) | 64.9 (64.9–65.1) | 67.5 (66.2–68.1) | 68.8 (68.5–69.3) | 71.7 (70.8–71.8) | 74.8 (68.1–82.0) | 70.5 (69.7–72.4) | 75.3 (75.1–75.3) | 71.6 (71.6–71.7) | 74.1 (73.4–74.7) |
| peak: run: 100 inserts in a transaction, 2000 times | 59.1 (59.1–59.2) | 61.1 (60.9–61.1) | 58.5 (58.4–58.6) | 67.1 (66.8–67.8) | 68.2 (68.1–68.6) | 65.5 (65.4–65.6) | 69.3 (69.0–70.3) | 69.9 (69.7–70.1) | 64.9 (64.9–65.0) | 70.8 (70.8–71.0) |

`idle` is what a process takes more once it has opened a database and read from it, `held` is 200,000 rows that are kept,
`dropped` the most that a process had after 5,000 databases that were used and left to the collector, and `peak` the most it
had while it ran an operation so many times. Measured on Linux by `benchmark/memory.js`, the median of 3 passes. All cells are of
one run of the final code, but those of better-sqlite3 of an earlier one.

- **Rows** take in the heap no more than with the best of the others, and the process less for them. On Node.js 22 and 24
  those of `node:sqlite` are dictionaries and take 3.5 times as much. A row of `iterate()` that is kept takes what one of
  `all()` does: 48 bytes with two whole numbers, 64 with a whole number and a real one, 104 with five columns.
- **Databases that are dropped** take 55 to 63 % of what they take with `node:sqlite`, a fifth of better-sqlite3.
- **The package itself** takes 3 to 7 MB, its binary and its JavaScript, as better-sqlite3 does. `node:sqlite` is part of
  Node.js and takes 1 MB. The same is in the peaks: some 5 MB more than with
  `node:sqlite` on Node.js 26 for what keeps few rows.
- **The peak of `all()`** for 1,000 rows is 7 and 11 MB above the best of the others on Node.js 24 and 26, for long texts 2 to
  3 MB. That is the young part of V8's heap, which grows with what survives a collection and comes to its full size sooner
  here. In the long run it is the same for all: 128, 126 and 128 MB after 50,000 runs of `all()` with 1,000 rows on Node.js
  26 (this package, `node:sqlite`, better-sqlite3). For blobs it is 1 and 4 MB above the best on Node.js 24 and 26 and below
  it on 22.
- **Statements that are dropped**, each with SQL of its own: up to 40 MB of them waited for the collector. `finalize()` frees one
  at once.

What a process pays that loads the package, the median of 15:

| ms, MB more than a process that loads nothing | Node.js 22 | Node.js 24 | Node.js 26 |
| --- | ---: | ---: | ---: |
| the main package, before | 4.58, 2.7 | 5.18, 2.6 | 6.27, 5.7 |
| the main package, with the getter `sqlite` | 4.57, 2.7 | 5.33, 2.7 | 6.24, 5.7 |
| this package | 11.79, 6.5 | 9.10, 1.2 | 9.81, 4.2 |
| this package, with a database open and read | 12.80, 8.3 | 9.84, 3.1 | 10.83, 5.9 |

Half a millisecond of that is the addon, the rest is how Node.js loads the seven small files of `lib/`.

A process that does not read `uWS.sqlite` loads nothing of this, and the binaries of the main package are the same to the
byte: they are not linked with any of it.

## How it was checked

Bun is the specification. Where its documentation is silent, what `bun:sqlite` does was looked up by running it.

- **Call by call** (`tests/api.js`, `tests/functions.js`): the same file runs on Bun with `bun:sqlite` and on Node.js with
  this package, and every result is compared in full: values and types, the order of rows and columns, what `run()` returns,
  errors with class and all properties, and the state after each step. 7,179 results in `api.js`, of which 39 differ for the
  five reasons in `kept.js`, and 626 in `functions.js`, none of which differs, on each of Node.js 22, 24 and 26.
- **Random sequences** (`tests/random.js`): changes of the schema, transactions that nest, fail and roll back, statements
  that are used after `finalize()` and after `close()`, iterators left in the middle, parameters of every kind in every form,
  wrong counts and names, texts with NUL, of every plane of Unicode and of broken UTF-8, integers at every boundary. 100,000
  sequences of 68 calls on average, 6.8 million calls, on each of Node.js 22, 24 and 26: each gives what it gives on Bun.
- **Memory errors and lost memory**: with AddressSanitizer, UndefinedBehaviorSanitizer and leak detection on Node.js 22, 24
  and 26: the results above, lifetimes, threads, and 20,000 random sequences, each with the output it has without them. No
  report, and no lost block of this addon: Node.js 24 and 26 lose one of 24 bytes of their own (OpenSSL), also with an empty
  program. With an earlier state also 20,000 rounds of each loop of `leaks.js`, and 100,000 random sequences on Node.js 26. A
  block that was lost on purpose was found on each version.
- **Memory over many rounds** (`tests/leaks.js`): each of 19 operations again and again in a process of its own, such as a
  database opened and closed, statements finalized, dropped, reused and prepared again, an error in the middle of a
  transaction, blobs in and out, a function replaced, and a worker that ends with a database open.
  The memory of the process is level over a million rounds of 18 of them and over 2,000 workers, on Node.js 22, 24 and 26. A
  database as bytes and back takes one step of some 11 MB in the first million, and nothing more in the three million after
  it. For dropped statements and for blobs the loop asks for a collection every 1,000 rounds: left to V8, up to 40 and 133 MB
  of them wait, and the C library keeps much of what that took. It is no leak. After a collection 2.8 to 4.5 MB are in use,
  from the first tenth of two million and of 500,000 rounds to the last, of the 47 to 53 and 85 to 102 MB that `malloc()`
  holds then.
- **Lifetimes** (`tests/lifetimes.js`): statements, databases, iterators and transactions dropped, closed and collected in
  every order, with a collection between every two calls. A kept row of `iterate()` takes no more than one of `all()`.
- **Threads** (`tests/worker.js`): eight workers with databases of their own and one file together, and forty workers that
  are ended in the middle of their work. The main addon works in workers too.
- **Types** (`tests/types`): a program that uses the whole API compiles against the types of Bun and of this package, with
  TypeScript 5 and 6, as CommonJS and as an ES module, and without any other types.
- **The main package**: its suites pass with the getter `sqlite` on Node.js 22, 24 and 26 and on Bun, the one of Express on
  the three versions of Node.js (1,261 of 1,261 tests on each, again on 26 with the final code), and its type tests.

## Tried and dropped

| What | Why not |
| --- | --- |
| Objects made by the addon (`Object::New` with names and values) | Objects of that kind are dictionaries for V8, slow to make and slow to read |
| `DictionaryTemplate` of V8 for the rows of `iterate()` | 580 to 590 ns per row, where the call of the constructor took 520 to 530 |
| A generator for `iterate()`, as Bun has | 30 to 40 ns more per row: V8 does not compile one into the loop that reads it |
| To read rows ahead in `iterate()` | What is written, or run on the same connection, between two rows would be seen otherwise than in Bun |
| A cache of `query()` in the order of its use, by `delete()` and `set()` of a `Map` | A `Map` is copied after every few deletions: 1.22 times the time of Bun in place of 0.88. The last use is noted instead |
| Buffers of 16 or 32 KiB for the blobs, in place of 64 | 1,058, 1,077, 1,038 and 987, 989, 934 ns per row on Node.js 22, 24 and 26, in place of 943, 916, 914 |
| To clear these buffers first on Node.js 24 and 26 as well | 1,016 and 1,040 ns, in place of 916 and 914, about what Bun takes. Without it `blob.buffer` can show bytes of freed memory where no blob has been written yet, as that of `Buffer.from()` does. To clear them after all is to leave out `kUninitialized` in `createBuffer()` |
| `SetDetachKey()` for these buffers on Node.js 22 as well | `buffer.transfer()` ends the process there |
| Garbage beside each buffer, so that V8 collects its young objects in time and not its whole heap | 8 KB of it took 1.20 times the time of Bun in place of 1.08 on Node.js 24 and 1.00 in place of 0.93 on 26 (13 passes), and nothing off with a million live objects on 24. For Node.js 22 there is a better way: [What misses the bar](#what-misses-the-bar) |

## Platforms

| Target | What was done | One binary |
| --- | --- | ---: |
| Linux x64, glibc | built with gcc 14.2, all tests | 2.43 MB |
| the same | built with clang 18.1, all tests and 3,000 random sequences on each version | 2.29 MB |
| Linux arm64, glibc | compiled and linked with `zig cc` for all three versions, not run | |
| Linux x64 and arm64, musl | the same | |
| macOS x64 and arm64 | the same | |
| Windows x64 | compiled for all three versions, not linked: `node.lib` needs the ABI of Microsoft's compiler, which `zig cc` does not have | – |

`build.c` builds the package when it is given the argument `sqlite` (`make sqlite_addon`), with the compiler and the options
that the main addon has on that platform. The job `sqlite` of `.github/workflows/build.yml` does so on Linux (x64 and arm64),
macOS and Windows, runs `lifetimes.js`, `worker.js` and `esm.mjs` with Node.js 26 and keeps the binaries with the run. It
publishes nothing, and has not run yet.

## What is left

The code is whole: it builds, and its tests pass on Node.js 22, 24 and 26, as do the suites of the main package. Open are:

- **To decide**: the name of the package and where it lives. `@nanoexpress/sqlite` and `sqlite/` are provisional. The name is
  in `package.json`, in the two pages here, in `src/index.js` and `docs/index.d.ts` of the main package, in `tests/sqlite.js`
  and in the type tests of both.
- **To decide**: whether the buffers that blobs share are cleared on Node.js 24 and 26 too, see [Tried and
  dropped](#tried-and-dropped). On Node.js 22 they are.
- **To publish it**: nothing has run on arm64, musl, macOS or Windows, and no workflow builds for musl or publishes.
- **Above the bar**: [What misses the bar](#what-misses-the-bar). Of that only `db.run()` on Node.js 22 is not explained.
