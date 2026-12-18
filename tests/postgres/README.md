# `SQL` compared with Bun's, on a real PostgreSQL

`tests/sql.js` is the test that a suite runs: it needs no PostgreSQL. The scripts here are for a developer. Each prints a
line per case, with the JavaScript types of all values and all fields of an error; `cmp.sh` runs one on Bun and on Node.js,
against a fresh server each, and compares the lines. All run from the root of the repository.

```bash
PGV=16 TMPDIR=/tmp tests/postgres/cmp.sh tests/postgres/types.js        # /tmp/d/types.bun, .node and .diff
PGV=18 NODE=/path/to/node22 TZ=America/New_York DTZ=Europe/Berlin TMPDIR=/tmp tests/postgres/cmp.sh tests/postgres/tx.js
bun tests/postgres/sqlite.js > /tmp/d/sqlite.bun; node tests/postgres/sqlite.js | diff /tmp/d/sqlite.bun -   # no server
tests/postgres/withpg 16 node my-script.js                              # a server on port $PGTEST_PORT while it runs
```

`LIMIT`: the seconds a script may take (120). `NODEOPT`: options of Node.js. `REUSE=1` keeps the lines of Bun.

| Script | What it compares |
| --- | --- |
| `types.js` | Types, arrays, ranges, enums, domains, composites; simple, prepared, `values()`, `raw()`, `bigint`, `prepare: false` |
| `params.js` | 70 values as parameters of 36 types, declared and not |
| `helpers.js` | `sql()` in its places, fragments, `sql.array()`, `sql.json()`, `transform` |
| `tx.js` | Transactions, savepoints, distributed ones, `reserve()`, lost sessions, `close()` |
| `net.js` | Cancelling, faults of the network (through `proxy.js`), timeouts, `LISTEN`, `COPY`, changed schemas, files |
| `login.js` | Every login, and TLS with good and bad certificates. With `PGTEST_HBA=tests/postgres/login.hba`; with `PGTEST_UNIX=1` over a unix socket too. Needs `openssl`. Passwords are looked for in every error |
| `faults.js` | A session whose replies are cut, changed or split at every byte: `FAULT=cut`, `xor` or `chunk`, `LIMIT=1500` |
| `hostile.js` | Names and values that try to become a part of the query, under nine settings of the server |
| `random.js` | Random queries on random clients: `SEED=1 ROUNDS=400` |
| `surface.js`, `misuse.js` | The properties of what there is; what is refused |
| `sqlite.js` | SQLite, with no server: addresses and options, types, results, helpers, `unsafe()` with several statements, errors, transactions, `close()`. Needs `sqlite/dist` built (`make sqlite_addon`) |

What is left of differences, and why, is in
[benchmark/optimizations/postgres.md](../../benchmark/optimizations/postgres.md).

## The servers

`withpg` starts them from `.tools/pg/16.16` and `.tools/pg/18.7` (`PG_ROOT` in place of `.tools/pg`), with `trust` for
`postgres`. To build one, put its source into `.tools/pg/src/` and check it against the `.sha256` beside it on
`https://ftp.postgresql.org/pub/source/v<version>/`:

- `postgresql-16.16.tar.bz2` `9d5cd8633043b75740d5d59749c6b7365e6aeb53c47098b1a5e80bb18f87881a`
- `postgresql-18.7.tar.bz2` `441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd`

Then `tests/postgres/build-pg.sh 16.16`. It takes less than 10 minutes and wants a C compiler, m4, bison, flex and the
headers of OpenSSL.
