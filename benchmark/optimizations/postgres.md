# PostgreSQL with Bun's API (`SQL`, `sql`)

The client in `src/sql/`, which `SQL` and `sql` of the package are under Node.js (under Bun they are Bun's own). The
specification is `SQL` of Bun 1.4.5 with a `postgres://` address: what it does, not what its docs say. For users:
[docs/sql.md](../../docs/sql.md). How it is compared with Bun: [tests/postgres](../../tests/postgres/README.md).

## Design

JavaScript on `node:net` and `node:tls`. The addon is not changed and not needed: in a prototype, reading rows in
JavaScript out of one latin1 string per read of the socket was as fast as a native reader, or faster.

| File in `src/sql/` | What it does |
| --- | --- |
| `index.js` | `SQL`, `sql`. Loads the rest with the first client: an `import` of the package, which reads every export, costs 2 ms and not 11 |
| `client.js` | The function with methods that a client, reservation, transaction or savepoint is |
| `options.js` | Address, options and environment into settings |
| `text.js` | Template, `sql(object)`, `sql([...])` and `sql('name')` into query text and parameters |
| `query.js` | The promise of a query, its state, and the result array |
| `pool.js`, `scope.js` | Connections and who gets one; `reserve()`, `begin()`, savepoints |
| `connection.js` | One session: login, pipelining, prepared statements, replies, cancelling, timeouts |
| `encode.js`, `decode.js` | Values to bytes, rows to values |
| `auth.js`, `transport.js` | md5 and SCRAM-SHA-256 with channel binding; socket and TLS |
| `listen.js`, `copy.js`, `parameters.js`, `errors.js` | `LISTEN`, `COPY`, `sql.array()` and `sql.json()`, the error classes |
| `sqlite.js` | SQLite: what `pool.js` and `connection.js` are to PostgreSQL ([below](#sqlite)) |

- **Queries wait in one list per connection, and prepared ones are pipelined.** For the queries and
  transactions of the tables below the bytes sent are Bun's, byte for byte.
- **A reader is compiled for each list of columns** after 50 rows (`new Function`; names of columns are in it as JSON
  strings only). With `--disallow-code-generation-from-strings` a loop reads them, with the same results.
- **One read buffer per thread** for connections without TLS, so an idle connection holds no memory for reading.
- **Values are never text of the query**, but for `unsafe()`.

## Speed

`benchmark/postgres.js`, clients and server on one machine, client pinned to a core. Each cell: µs per operation, the
median of 9 rounds of 200 ms after 2.5 s of warm-up (lowest - highest) / µs of CPU of the client. PostgreSQL 16.16.

| | Bun 1.4.5 | Node 26 | Node 24 | Node 22 | `postgres` 4.3.0 | `pg` 8.23.1 |
| --- | --- | --- | --- | --- | --- | --- |
| one row, awaited | 87.6 (85.6 - 95.8) / 41.2 | 95.5 (89.7 - 104) / 52.4 | 97.4 (84.7 - 104) / 57.2 | 94.0 (88.2 - 108) / 53.3 | 99.2 (96.8 - 105) / 57.9 | 128 (114 - 133) / 85.2 |
| one row, awaited, `prepare: false` | 127 (106 - 180) / 55.4 | 157 (127 - 230) / 75.9 | 157 (130 - 226) / 76.4 | 155 (119 - 193) / 76.8 | 277 (188 - 304) / 169 | 173 (129 - 210) / 93.3 |
| 100 at once, max 1 | 1,635 (1,587 - 1,775) / 1,453 | 1,386 (1,359 - 1,830) / 1,255 | 1,405 (1,381 - 1,902) / 1,297 | 1,427 (1,408 - 1,912) / 1,333 | 1,623 (1,579 - 1,940) / 1,481 | 8,124 (7,123 - 10,258) / 5,974 |
| 100 at once, max 10 | 1,806 (1,773 - 1,927) / 1,557 | 1,619 (1,577 - 2,020) / 1,388 | 1,590 (1,549 - 2,068) / 1,424 | 1,600 (1,579 - 1,634) / 1,410 | 1,882 (1,816 - 1,916) / 1,707 | 5,014 (4,969 - 5,190) / 4,991 |
| 10,000 rows of 5 | 6,647 (6,479 - 7,625) / 5,390 | 6,324 (6,249 - 7,615) / 4,461 | 6,380 (6,321 - 8,360) / 4,168 | 6,397 (6,332 - 7,468) / 4,550 | 8,864 (8,786 - 8,996) / 8,100 | 30,852 (28,006 - 32,853) / 29,739 |
| the same, simple protocol | 8,258 (8,141 - 10,690) / 6,819 | 8,226 (8,013 - 13,396) / 7,088 | 8,112 (7,938 - 11,741) / 6,853 | 8,622 (8,405 - 9,084) / 7,807 | 8,958 (8,865 - 13,013) / 8,152 | 30,524 (29,088 - 38,128) / 29,896 |
| the same, as bytes (`raw()`) | 9,118 (8,145 - 10,020) / 7,507 | 6,677 (6,557 - 7,603) / 5,837 | 8,065 (6,383 - 12,168) / 7,259 | 8,142 (7,964 - 10,835) / 7,292 | 12,922 (12,747 - 14,162) / 12,174 | 29,770 (28,974 - 40,023) / 29,302 |
| 1,000 rows of 60 | 4,702 (4,559 - 5,151) / 4,556 | 4,715 (4,536 - 5,587) / 4,445 | 4,145 (4,100 - 5,412) / 3,988 | 4,239 (4,191 - 5,081) / 4,118 | 7,936 (7,865 - 9,525) / 7,799 | 19,107 (18,468 - 20,855) / 18,946 |
| insert | 177 (157 - 187) / 90.7 | 190 (161 - 200) / 98.9 | 189 (149 - 198) / 103 | 182 (162 - 205) / 99.4 | 212 (182 - 266) / 118 | 215 (198 - 233) / 119 |
| insert 1,000 rows | 4,294 (3,940 - 4,420) / 1,313 | 3,959 (2,941 - 6,063) / 1,283 | 3,379 (2,954 - 5,432) / 1,165 | 3,531 (2,342 - 3,661) / 1,127 | 6,487 (4,259 - 6,583) / 3,431 | 6,464 (6,216 - 7,138) / 3,178 |
| transaction of 10 | 844 (700 - 922) / 471 | 910 (726 - 1,076) / 577 | 908 (736 - 1,457) / 706 | 1,009 (688 - 1,317) / 571 | 856 (694 - 1,211) / 632 | 1,156 (876 - 1,339) / 751 |

On PostgreSQL 18.7 the picture is the same. 31 more operations were run on Bun and Node 26 twice (types, parameters,
`COPY`, small operations): reading `int8`, `bigint`, `NULL`, renamed and single columns is 13 % to 29 % faster than in Bun,
most others are within 5 %.

**What misses the bar of 10 %.** Whatever waits for a round trip of its own costs about 10 µs of CPU more than in Bun. That is
within the bar for a prepared query and an insert. It is at the bar or over it for:

| | Against Bun, in the runs that were made |
| --- | --- |
| one row with `prepare: false` | +3 % to +24 %, mostly about +10 % |
| transaction of 10 | +8 % to +20 % (12 round trips); −3 % in one run |
| `reserve()` | +6 % to +29 % |
| `notify()`, an error, `savepoint()`, a text that was never sent before | +3 % to +20 %, and as fast in some runs |
| `date`, an array of 10,000 as a parameter, a `Buffer` of 1 MB as a parameter | about +5 % to +13 % |

A bare `node:net` socket with the same bytes takes 25 µs of CPU for a round trip, of which its `write()` is 9. The client adds
24, of which 10 can be measured without a server; the rest is the same code running from cold caches, after the process has
slept for the answer. On this machine each µs of CPU shows up as about two of time, since the server's core falls into a deeper sleep
meanwhile. To get below Bun here the socket itself would have to be another: uSockets in the addon, as Bun has it, at the
price of an addon for a client that runs without one today. Not done.

Measured since (`.tools/goal/ref-rtt/rtt.js`, Node 26.15, client and an echo server of `node:net` on a core each, 30
bytes each way, 40,000 round trips, three turns): `node:net` with `onread` 19.8–24.3 µs of CPU per round trip, the
addon's own socket (`uws.connect()`, uSockets) 22.2–25.4. The addon's socket is no faster for one round trip at a time,
so moving the client onto it would not close this gap. Redis is faster through the addon because it reads the replies
in C++, not because of the socket.

### What made it faster

| Change | Effect |
| --- | --- |
| The request of a query is in a private field, not under a symbol. With the symbol Node 22 compiled the constructor of `Query` again and again and threw the code away each time ("dependency change") | 100 at once on Node 22: 3,800 → 1,400 µs |
| A row is made by a constructor, or by a rest parameter for arrays, not by a literal. V8 counts for each literal how many of its objects live on; once many did, it made all rows in the old generation, and collected that every few results | `raw()` on Node 26: 9.5 → 6.3 ms, CPU 21 → 6 ms. 150 to 300 columns: twice as fast, in a separate run |
| Dates in text form are read from the bytes, without a regular expression and a second `Date`. 1.7 million texts give what the old way gave | Simple protocol: 17 → 8.2 ms |
| `raw()` makes one `Buffer` per value, not two | 16.6 → 7.4 ms |
| With `bigint: true`, `int8` is asked for in binary form | 5.3 → 3.1 ms |
| The statement to evict is found without looking at all 1,024 | 35 µs for each new text |
| Room behind a long value, so that the rest of the message does not double and copy the buffer | A `Buffer` of 1 MB: 2.1 → 1.8 ms |
| The list of columns of the last `sql(object)` is kept; no `require()` in `begin()`, and no snapshot of the async context where it does not wait | Without a server: insert 13.5 → 10.1 µs, empty transaction 51 → 25 µs |

Tried and dropped: writing without a callback (no difference outside the spread).

## Memory

`benchmark/postgres-memory.js`, each cell a process of its own, median of 3: MB held after a collection (JavaScript heap
and buffers in brackets) / peak.

| | Bun | Node 26 | Node 22 | `postgres` | `pg` |
| --- | --- | --- | --- | --- | --- |
| a pool of 10, idle | 2.4 (0.6) / 2.4 | 1.5 (1.2) / 1.8 | 6.8 (1.2) / 6.8 | 0.9 (2.0) / 0.9 | 0.6 (0.7) / 0.6 |
| a pool of 100, idle | 5.1 (1.0) / 5.7 | 5.0 (1.6) / 5.0 | 9.1 (1.5) / 9.1 | 7.5 (11.8) / 8.0 | 4.1 (1.5) / 4.2 |
| 200 pools of 1, idle | 8.8 (2.1) / 10.1 | 8.0 (2.9) / 8.0 | 11.8 (2.7) / 12.0 | 26.3 (30.4) / 26.3 | 8.0 (2.7) / 8.0 |
| a pool of 10 after 1,000,000 queries | 10.3 (1.0) / 35.5 | 43.7 (1.7) / 43.7 | 35.9 (1.8) / 35.9 | 74.9 (2.6) / 82.2 | 75.2 (1.2) / 75.2 |
| after 10,000 pools that came and went | 13.2 (1.8) / 24.2 | 101 (1.9) / 102 | 45.9 (2.2) / 48.8 | 98.9 (0.5) / 100 | 99.8 (1.3) / 99.9 |
| 100,000 queries at once | 21.1 (2.1) / 189 | 200 (1.4) / 201 | 173 (1.6) / 174 | 353 (2.6) / 356 | 225 (1.2) / 226 |
| a result of 1,000,000 rows, held | 116 (98) / 135 | 180 (117) / 188 | 162 (117) / 170 | 189 (116) / 207 | 184 (110) / 196 |
| a row with a text of 100 MB, held | 205 (201) / 298 | 102 (101) / 202 | 106 (101) / 206 | 102 (101) / 201 | 148 (100) / 333 |
| a row with a `bytea` of 100 MB, held | 304 (201) / 405 | 102 (101) / 501 | 107 (101) / 906 | 103 (101) / 502 | 157 (100) / 692 |
| after that text | 104 (0.6) / 297 | 1.9 (1.0) / 202 | 5.9 (0.9) / 206 | 1.9 (0.7) / 202 | 48.0 (0.5) / 332 |

It is the lowest of the three clients for Node.js, or level with the lowest, but for idle pools, where `pg` holds about
1 MB less. What Node.js keeps beside a small heap is memory that V8 and malloc do not give back.

- **No leak**: five million queries, with errors, transactions and new texts among them, hold 112 MB resident from the second
  million on; 300,000 and 20,000 repeats of one kind leave the heap where it was. 30,000 pools that came and went: 132 MB after
  10,000, 128 after 30,000 (a bare socket: 68 and 78).
- **Worker threads** that are ended, throw or exit with a query, a `COPY`, a result, a transaction or a `LISTEN` under way, 320
  of them: no crash, and the main thread goes on. The server ends `pg_sleep()` in its own time, as with any client.

## SQLite

`sqlite://`, `file:` and `:memory:` addresses and `{ adapter: 'sqlite', filename }` are Bun's SQLite adapter, on the package
`@nanoexpress/sqlite` (`sqlite/`, the API of `bun:sqlite`), loaded with the first such client. Without the package
`new SQL()` throws and names it, as `uWS.sqlite` does.

- **`sqlite.js` is a pool of one connection** with the interface of `pool.js`: `wait()`, `release()`, `giveUp()`, `close()`,
  `error()`. A query runs when it starts, inside `then()`, as in Bun. A transaction has the connection to itself against
  other transactions only: the next `begin()` waits, a plain query of the client runs at once, in the open transaction.
- **`scope.js` and `client.js` are shared.** What is new there is what Bun's generic part does for an adapter that knows
  whether a transaction is open: a scope whose transaction a statement of the program ended refuses queries, a `ROLLBACK`
  of one that is over is not sent, and a `COMMIT` that left it open is followed by a `ROLLBACK`. The errors that the client
  makes itself come from the pool: `ERR_SQLITE_` and `errno` 0 here.
- **`text.js`** writes `?` in place of `$1`, `()` for an empty `IN` list, and lets a nested `sql.unsafe()` with values follow
  other parameters; named parameters there are refused, as in Bun.
- **Several statements**: Bun runs the first with the values and gets its rows, then each statement behind it with a native
  method that the package does not have. `sqlite.js` finds where the first ends with the state machine of
  `sqlite3_complete()` (quotes, brackets, comments, and the semicolons of `CREATE TRIGGER … BEGIN … END`), then prepares and
  runs one statement after the other, which refuses parameters and counts the changes as Bun does; a `byteOffset` is of the
  whole text. Only the public API of the package is used.
- Options: `?mode=ro|rw|rwc`, `readonly`, `create`, `readwrite`, `safeIntegers` (or `bigint`), `strict`, `transform`, and
  `onconnect`/`onclose`, called as Bun calls them. `sql.options` is the object of the arguments with `adapter` and
  `filename`, as in Bun.

## Compared with Bun

Each script prints one line per case on Bun and on Node.js, against a fresh server each, and the lines are compared: values
with their JavaScript types, result properties, columns, and all fields of errors. Up to `net.js`, and `random.js`: Node 26
on PostgreSQL 16.16, Node 22 and 24 on 18.7. `login.js`: Node 26 on both, 22 and 24 on 16.16. The others: Node 26 on 16.16.

| Script | Cases | Differ | What |
| --- | --- | --- | --- |
| `types.js` | 4,143 | 0 | |
| `params.js` | 13,929 | 432 | What `JSON.stringify()` says of a BigInt or a cycle; the source text of a function |
| `helpers.js` | 203 | 1 | Text of an error of the engine |
| `tx.js` | 200 | 2 - 4 | Text of an abort; `int4[]` as `Int32Array` or array, by whether that connection has the statement yet, which flips on both |
| `net.js` | 223 | 3 - 6 | Error code of a login message that is cut short; text of an abort; `sqlite://` and `mysql://` throw. The others are races of the script, which come out either way on both |
| `login.js` | 446 | 3 | Texts of TLS and of a missing file. No password is in any error. Over a unix socket too |
| `faults.js`, cut / split | 1,724 / 8 | 0 | |
| `faults.js`, one byte changed | 5,170 | 92 | 64: how a command that is no ASCII prints. The rest: which error. 302 hang on both, where the changed byte announces more than comes |
| `hostile.js` | 56,754 | 2,981 | Control characters in `inspect()`. The table to protect is whole under all 18 settings |
| `random.js`, three seeds | 51,464 | 0 | |
| `misuse.js` | 73 | 33 | `code` is enumerable |
| `sqlite.js`, no server, Node 22, 24 and 26 | 570 | 10 | 6: `code` of an `ERR_INVALID_ARG_*` is enumerable. 2: text of an error of the engine (`trim` of a `filename` that is a number; `JSON.stringify()` of a BigInt). 1: quotes of `inspect()` in the message of a template with an enumerable `raw`. 1: `Bun.SQL cannot be subclassed` says `SQL` |

With `--disallow-code-generation-from-strings` an earlier state of the code gave the same; `tests/sql.js` passes with it.

Faults found on the way and fixed: `close()` waited forever after `cancel()` of a query that had ended; `COPY TO STDOUT` lost
the connection when a message came in two reads; two columns of one name came in another order than in Bun; corrupted messages
about session parameters went unnoticed.

## Not there

- MySQL and MariaDB, GSSAPI and SSPI, several hosts in an address, streaming replication.
- Of SQLite: speed was not measured against Bun. A text of several statements is split in JavaScript (see above); where that
  split and SQLite's parser could disagree, on text that SQLite refuses anyway, the error can differ.
- Measured over a network, with TLS, or on another processor: none of the tables above.
