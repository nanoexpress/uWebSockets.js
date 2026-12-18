# @nanoexpress/sqlite

The API of [`bun:sqlite`](https://bun.com/docs/runtime/sqlite) for Node.js 22, 24 and 26, with SQLite 3.54.1 inside. What
is written for Bun runs on Node.js without a change, at about the speed it has on Bun. On Bun this package is `bun:sqlite`
itself.

```js
const { Database } = require('@nanoexpress/sqlite');

const db = new Database('app.db', { strict: true });
db.run('pragma journal_mode = wal');
db.run('create table if not exists users (id integer primary key, name text)');

const insert = db.prepare('insert into users (name) values ($name)');
const insertAll = db.transaction((users) => { for (const user of users) insert.run(user); });
insertAll([{ name: 'Ada' }, { name: 'Grace' }]);

db.query('select * from users where id = ?').get(1); // { id: 1, name: 'Ada' }
for (const user of db.query('select * from users').iterate()) console.log(user.name);
```

The [documentation of Bun](https://bun.com/docs/runtime/sqlite) is the documentation of this package.

## How to reach it

| From | Write |
| --- | --- |
| CommonJS | `const { Database } = require('@nanoexpress/sqlite')` |
| an ES module | `import { Database } from '@nanoexpress/sqlite'` |
| `@nanoexpress/uWebSockets.js`, with this package installed beside it | `require('@nanoexpress/uWebSockets.js').sqlite`. It is loaded when it is first read |

Both give what `require('bun:sqlite')` gives: `Database` (also the default export), `Statement`, `SQLiteError` and
`constants`. The types come with the package, and code that is typed for `bun:sqlite` compiles against them.

There is a binary for each of Node.js 22, 24 and 26 on Linux (x64 and arm64, glibc), macOS (x64 and arm64) and Windows
(x64). On Linux and macOS the x64 ones need a processor with AVX2 (2013 and later). On musl libc (Alpine) the package takes
a binary for musl, which has to be built there: see [Building it](#building-it).

## Differences from Bun

Everything that is not listed here does what `bun:sqlite` of Bun 1.4.5 does, down to the messages of errors. The tests
hold the two against each other call by call.

- `Database.setCustomSQLite()` checks its argument and returns `false`. On Bun it chooses another library on macOS, and on
  its other platforms it returns `false` too.
- `statement.native` is the object of this addon, with other methods than Bun's.
- A `Proxy` of an array is the list of values that it stands for, also for parameters with names. A `Proxy` of a function
  and a `DOMException` are refused as a value with a `TypeError`. Bun stores NULL for them.
- The values of an object with named parameters are all read before the first one is bound. When a getter throws, the
  statement still has the values of its last run.
- The `buffer` of a blob of up to 8 KiB may be shared with other blobs, as that of what `Buffer.from()` returns (in Bun
  each has its own: that takes V8 five times as long). Bytes of it that no blob has are 0. So read it with its place: `new Float32Array(blob.buffer, blob.byteOffset, blob.length / 4)`. It cannot be transferred to another
  thread, but `blob.slice()` has a buffer of its own.
- `db.prepare(sql)` with SQL that was prepared before takes over what SQLite compiled for the older statement, and that one
  is compiled again when it is used after all. Nobody sees that but in one case, when the schema has changed in between:
  `columnNames`, `columnTypes` and the like of the older statement tell the schema of now, and throw SQLite's error when the
  SQL does not compile any more. Bun's tell what was compiled first.
- A statement or a database that the garbage collector finds unused is closed without a call to functions of the user: no
  `onUpdate`, and no function that an unfinished statement would still call.
- A function of `db.transaction()` has the `length` 1 (Bun: 2).

## Good to know

- **Worker threads** work, each with databases of its own. A `Database` cannot be handed to another thread, as on Bun.
- **Calls block** the thread until SQLite has answered, as on Bun.
- **Integers** beyond 2^53 lose digits as a `number`. `new Database(file, { safeIntegers: true })` gives `bigint`s.
- **`node:sqlite` or `better-sqlite3` in the same process**: each brings an SQLite of its own. Never open the same file with
  two of them in one process. On Linux and macOS the locks of a file belong to the process, and when one library closes it
  the locks of the other are gone.
- **Where code from strings is forbidden** (`--disallow-code-generation-from-strings`) everything works. Rows are then made
  without a compiled constructor, which takes longer for large results.

## What it costs

- **On the disk** 2.4 MB for each version of Node.js that has a binary. SQLite is in it, and nothing else is installed.
- **To load it** 9 to 12 ms, once, when it is first asked for. An application that does not ask pays nothing. On Node.js 22
  the first blob takes 5 ms more, unless something else has loaded `node:worker_threads`.
- **Memory**: 2 to 8 MB for the package with a database open. Rows take what they take with the other clients of Node.js.

## Speed

On one core of a Xeon E5-2696 v3, the median of 13 passes (7 for the others), in ns per operation, or per row where the name says how many:

| ns, in memory | `bun:sqlite` | this package on Node.js 22, 24, 26 | `node:sqlite` | `better-sqlite3` |
| --- | ---: | ---: | ---: | ---: |
| get: a row by key | 1,144 | 1,091, 1,049, 1,045 | 3,312, 2,664, 2,322 | 1,765, 1,946, 1,812 |
| get: a row by key, named parameter | 1,153 | 1,132, 1,085, 1,089 | 4,234, 4,133, 2,947 | 2,257, 2,474, 2,301 |
| get: a scalar | 107 | 107, 118, 106 | 823, 795, 596 | 528, 638, 560 |
| all: 20 rows | 478 | 381, 385, 426 | 1,456, 1,440, 1,484 | 776, 792, 770 |
| all: 20 rows, every field read | 494 | 385, 384, 399 | 2,455, 2,247, 1,580 | 781, 810, 760 |
| all: 1000 rows | 427 | 346, 355, 351 | 1,356, 1,343, 1,589 | 712, 796, 691 |
| all: 1000 rows, every field read | 435 | 357, 373, 357 | 2,119, 2,087, 1,417 | 698, 698, 695 |
| all: 1000 rows, JSON.stringify | 625 | 824, 815, 538 | 2,190, 2,213, 1,827 | 1,211, 1,271, 945 |
| values: 20 rows | 529 | 408, 436, 454 | 795, 886, 877 | 750, 801, 746 |
| values: 1000 rows | 477 | 371, 378, 430 | 742, 1,060, 834 | 696, 694, 695 |
| iterate: 20 rows | 529 | 454, 463, 460 | 4,361, 3,136, 2,063 | 1,435, 1,598, 1,481 |
| iterate: 1000 rows | 479 | 424, 418, 414 | 4,127, 2,843, 1,879 | 1,186, 1,291, 1,210 |
| iterate: 1000 rows of two numbers | 152 | 143, 144, 141 | 2,260, 1,563, 1,169 | 748, 772, 797 |
| iterate: 1000 rows of two texts | 274 | 272, 270, 268 | 2,704, 1,706, 1,238 | 891, 990, 917 |
| all: 100 rows of long texts | 1,418 | 963, 921, 924 | 2,943, 2,705, 2,576 | 2,261, 3,906, 3,910 |
| all: 100 rows of numbers | 442 | 410, 396, 414 | 1,530, 1,433, 1,754 | 748, 748, 768 |
| all: 100 rows of blobs | 792 | 747, 879, 627 | 4,037, 4,422, 4,684 | 3,258, 5,254, 4,396 |
| run: 100 inserts in a transaction | 753 | 701, 649, 632 | 1,648, 1,145, 1,157 | 2,124, 1,876, 1,664 |
| run: an insert | 1,268 | 1,275, 1,229, 1,233 | 2,516, 1,676, 1,644 | 2,855, 2,575, 2,352 |
| run: an update by key | 1,081 | 1,020, 974, 972 | 1,902, 1,226, 1,264 | 2,203, 1,961, 1,884 |
| prepare each time, get | 9,400 | 2,309, 2,186, 2,295 | 22,364, 14,898, 15,926 | 43,482, 41,833, 39,129 |
| query from the cache, get | 1,411 | 1,144, 1,251, 1,245 | – | – |
| db.run: an update with values | 4,216 | 4,730, 3,841, 3,778 | – | – |

Most operations take less time than on Bun. `JSON.stringify` of rows takes 1.3 times as long on Node.js 22 and 24, which is
V8's own time; on Node.js 26 it takes less than on Bun. `db.run()` with values took 1.12 times as long on Node.js 22, and
blobs 1.11 times on 24. In a process with many live objects [blobs take much longer](benchmark/README.md#what-misses-the-bar)
on Node.js 24 and 26, as every buffer does there.

How it is measured, the same on a file, `node:sqlite`, `better-sqlite3`, memory, and why it is fast:
[benchmark/README.md](benchmark/README.md).

## Building it

In a clone of the repository, with the compiler that the main package needs: `make sqlite_addon`. It downloads SQLite
(pinned by commit) and the headers of Node.js into `targets/` and writes `sqlite/dist/`. Then:

```sh
node sqlite/tests/run.js api         # each call beside bun:sqlite: needs Bun 1.4.5 on the PATH
node sqlite/tests/run.js functions   # functions, aggregates and hooks
node sqlite/tests/run.js random 1 100000   # random sequences of calls
node --expose-gc sqlite/tests/lifetimes.js # what is dropped, closed and collected in every order
node sqlite/tests/leaks.js           # the memory of the process over a million rounds of each operation
node sqlite/tests/worker.js
node sqlite/tests/esm.mjs
node sqlite/tests/types/run.js       # the declarations, beside those of Bun
```

The differences that the tests allow are in `tests/kept.js`, each with its reason.

Licence: Apache-2.0. SQLite is in the public domain.
