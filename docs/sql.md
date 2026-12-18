# PostgreSQL and SQLite: `SQL` and `sql`

The API of [Bun's SQL client](https://bun.sh/docs/api/sql) for PostgreSQL and SQLite. Under Bun the two exports are Bun's
own; under Node.js (22, 24 and 26) they are a client of this package with the same behaviour, written in JavaScript on
`node:net` and `node:tls`. It has no dependencies, does not need the addon, and is loaded when the first client is made.
SQLite needs the package `@nanoexpress/sqlite` ([below](#sqlite)).

```js
const { SQL } = require('@nanoexpress/uWebSockets.js');

const sql = new SQL('postgres://user:password@localhost:5432/database', { max: 20 });

const users = await sql`SELECT id, name FROM users WHERE age > ${18}`;
await sql`INSERT INTO users ${sql({ name: 'Ada', age: 36 })}`;
await sql.close();
```

`sql`, the other export, is the client of the environment: `DATABASE_URL` (or `POSTGRES_URL`, `PGURL`, …), else `PGHOST`,
`PGPORT`, `PGUSER`, `PGPASSWORD` and `PGDATABASE`. It is made when it is first used.

Every method and option is described in the typings ([index.d.ts](index.d.ts), "PostgreSQL and SQLite").

## Queries

A value in a template is a parameter of the query. It is sent apart from the text, so it cannot become a part of it.

```js
const [user] = await sql`SELECT * FROM users WHERE id = ${id}`;

await sql`INSERT INTO users ${sql([{ name, email }, { name: name2, email: email2 }])}`;   // columns from the keys
await sql`INSERT INTO users ${sql(body, 'name', 'email')}`;                               // only these columns
await sql`UPDATE users SET ${sql({ name })} WHERE id = ${id}`;
await sql`SELECT * FROM users WHERE id IN ${sql([1, 2, 3])}`;
await sql`SELECT * FROM users WHERE id = ANY(${sql.array([1, 2, 3], 'int')})`;

const older = age ? sql`AND age > ${age}` : sql``;                                        // a part of another query
await sql`SELECT * FROM ${sql('users')} WHERE active ${older}`;                           // sql('name') is a quoted name
```

**Name the columns of an object that comes from a request**, as in the second line: without them, whoever sends the
object chooses which columns are written.

- A result is an array of objects with `count`, `command`, `columns` and `statement`. `.values()` gives arrays in place of
  objects, `.raw()` the bytes of each value.
- A query is sent when somebody waits for it (`await`, `then()`), or with `.execute()`.
- `sql.unsafe(text, values)` takes the text as it is, with `$1`, `$2`, … for the values. Without values it can be several
  statements. Never put input into the text.
- `query.cancel()` takes a query back, or asks the server to stop it.
- Queries that run at the same time share connections: up to `max` (10), and several on their way on each.

### Types

| PostgreSQL | JavaScript |
| --- | --- |
| `int2`, `int4`, `float4`, `float8`, `oid` | number |
| `int8`, `numeric` | string. `int8` is a bigint with `{ bigint: true }` |
| `bool`, `text` and what has no line of its own here | boolean, string |
| `date`, `timestamp`, `timestamptz` | `Date`. Those without a zone are read as UTC |
| `json`, `jsonb` | the parsed value |
| `bytea` | `Buffer` |
| arrays | an array; of `int4` and `float4` an `Int32Array` or `Float32Array` where the statement is prepared |

As a parameter an object becomes JSON, a `Date` a timestamp and an array a PostgreSQL array. `sql.json(value)` is for an
array that is to be JSON. `undefined` is `NULL` in a template, and in `sql(object)` the column is left out.

## Transactions

```js
const user = await sql.begin(async (tx) => {
  const [user] = await tx`INSERT INTO users ${tx({ name })} RETURNING *`;
  await tx.savepoint(async (sp) => sp`INSERT INTO greetings ${sp({ user_id: user.id })}`).catch(() => {});
  return user;
});
```

`COMMIT` when the callback resolves, `ROLLBACK` when it throws. Use `tx` inside: a query of `sql` is on another connection.
`sql.begin('read only', fn)` adds options, `sql.beginDistributed(name, fn)` ends with `PREPARE TRANSACTION`, and
`sql.reserve()` gives a connection for yourself until its `release()`.

## `LISTEN`, `COPY`, cursors

```js
const subscription = await sql.listen('jobs', (payload) => run(payload), () => catchUp());   // each time it listens again
await sql.notify('jobs', 'hello');

const writer = sql`COPY users (name, age) FROM STDIN`.writable().getWriter();
await writer.write('Ada\t36\n');
await writer.close();                                                                       // the rows are in
for await (const bytes of sql`COPY users TO STDOUT`.readable()) file.write(bytes);

await sql.begin(async (tx) => {                                                             // more rows than fit in memory
  await tx`DECLARE c CURSOR FOR SELECT * FROM events`;
  for (let rows; (rows = await tx`FETCH 1000 FROM c`).length > 0;) await handle(rows);
});
```

## Connecting

- **TLS**: `tls: true`, `'require'` and `?sslmode=require` encrypt, but **do not check who the server is**, as in libpq
  and Bun. Over
  a network that is not yours use `?sslmode=verify-full`, with `tls: { ca }` or `caFile` where the certificate is not from
  a public authority.
- **Logins**: `trust`, password, md5, SCRAM-SHA-256 (with `channelBinding: 'require'` bound to the TLS connection), client
  certificates, unix sockets (`path`). `password` can be a function, for tokens that expire. GSSAPI, SSPI and Kerberos are
  refused with `ERR_POSTGRES_UNSUPPORTED_AUTHENTICATION_METHOD`.
- **PgBouncer** in transaction mode, or another pooler that gives each query another session: `prepare: false`.
- **Schema changes**: a prepared statement whose columns have changed is prepared again, once, and the query repeated.
- **Closing**: `await sql.close()` waits for what runs; `sql.close({ timeout: 5 })` for 5 seconds. Open connections keep the
  process alive only while something waits on them.

## SQLite

```js
const sql = new SQL('sqlite://app.db');                    // or 'file:app.db', ':memory:', { filename: 'app.db' }

await sql`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT)`;
const { lastInsertRowid } = await sql`INSERT INTO users ${sql({ name: 'Ada' })}`;
const [user] = await sql`SELECT * FROM users WHERE id = ${lastInsertRowid}`;
```

Under Node.js SQLite is the package `@nanoexpress/sqlite` (`npm install @nanoexpress/sqlite`), the API of `bun:sqlite`,
which `uWS.sqlite` is too. Without it `new SQL('sqlite://…')` throws and says so. The same templates, helpers,
transactions and savepoints; what is different:

- **Opening**: `sqlite://app.db`, `sqlite:app.db`, `file:app.db`, `file:///abs/app.db`, `:memory:` (also `sqlite://:memory:`
  and an empty name), or `{ filename }`. `?mode=ro`, `rw` or `rwc`, or `readonly: true` and `create: false`. The file is
  opened by `new SQL()`; where that fails, every query and `connect()` fail with the error, which `onconnect` gets too.
- **Values**: numbers, strings, `null` (and `undefined`), booleans as 1 and 0, bigints, and bytes (`Uint8Array`, `Buffer`)
  come back as `Uint8Array`. A `Date` or an object is refused with a `TypeError`: `sql.json(value)` and
  `date.toISOString()` give their text. Integers beyond 2^53 are bigints with `safeIntegers: true` (or `bigint: true`).
- **Results** have `lastInsertRowid` beside `count`, `command` and `affectedRows`; `columns` and `statement` are `null`.
- **`sql.unsafe(text, values)`** takes `?`, `$1` or an object of named parameters: `sql.unsafe('… $id', { $id: 1 })`. A text
  of several statements runs them all, with the values for the first only, and the result is that of the first.
- **One connection**: queries run at once, one after the other. One transaction runs at a time; the next `begin()` waits for
  it, and a query of `sql` that runs meanwhile is a part of it. `sql.begin('immediate', fn)` (or `deferred`, `exclusive`).
- **Errors** are `SQL.SQLiteError`: `code` is SQLite's (`SQLITE_CONSTRAINT_UNIQUE`), `errno` its number and `byteOffset`
  where in the text, or `ERR_SQLITE_` and a name for one of the client (`ERR_SQLITE_CONNECTION_CLOSED`).
- **Not there**: `reserve()`, `listen()`, `notify()`, `sql.array()`, distributed transactions, `readable()` and `writable()`:
  each rejects or throws, as in Bun. `close()` closes at once.

## Errors

Errors of the server are `SQL.PostgresError`: the SQLSTATE is `errno`, next to `detail`, `constraint`, `table`, `column`,
`hint` and `severity`. `code` is `ERR_POSTGRES_SERVER_ERROR` for them, and names the failure where it is one of the
client (`ERR_POSTGRES_CONNECTION_CLOSED`, `ERR_POSTGRES_CONNECTION_TIMEOUT`, …). No password is in a message, and none is
printed with the options of a client.

```js
try {
  await sql`INSERT INTO users ${sql({ name })}`;
} catch (error) {
  if (error.errno !== '23505') throw error;   // unique_violation
}
```

## Coming from `postgres` (postgres.js)

Templates, `sql(...)`, `unsafe`, `begin`, `savepoint`, `reserve`, `listen`, `notify`, `array`, `json`, `file`, `end` and the
options with underscores (`idle_timeout`, `connect_timeout`, `max_lifetime`) are the same. What to change:

| `postgres` | Here |
| --- | --- |
| `postgres(url, options)` | `new SQL(url, options)`, or `SQL(url, options)` |
| `error.code === '23505'` | `error.errno === '23505'` |
| `error.constraint_name`, `table_name`, `column_name`, `schema_name` | `error.constraint`, `table`, `column`, `schema` |
| `transform: postgres.camel` | `transform: SQL.camel` |
| `max_lifetime` random, `connect_timeout` 30 | `maxLifetime` 0 (never), `connectionTimeout` 30 |
| `undefined` in a template throws | it is `NULL` |
| `types: { bigint: postgres.BigInt }` | `bigint: true` |
| `sql.cursor()`, `.forEach()` | `DECLARE` and `FETCH` in a transaction, see above |
| `.describe()`, `sql.subscribe()`, `sql.largeObject()`, `types`, `debug`, `onnotice`, `fetch_types` | not there |
| several hosts, `target_session_attrs` | not there |

## Coming from `pg`

| `pg` | Here |
| --- | --- |
| `new Pool({ host, user, … })` | `new SQL({ host, user, … })`: one object for what `Pool` and `Client` are |
| `pool.query('… WHERE id = $1', [id])` | ``sql`… WHERE id = ${id}` ``, or `sql.unsafe('… WHERE id = $1', [id])` |
| `result.rows`, `result.rowCount`, `result.fields` | the result itself, `result.count`, `result.columns` |
| `{ name, text, values }` | all queries with parameters are prepared, without a name |
| `{ rowMode: 'array' }` | `.values()` |
| `client = await pool.connect()` … `client.release()` | `sql.begin(fn)`, or `sql.reserve()` … `release()` |
| `BEGIN`, `COMMIT` by hand | `sql.begin(fn)`. On a pool a `BEGIN` by hand is refused with `ERR_POSTGRES_UNSAFE_TRANSACTION` |
| `client.on('notification', …)` | `sql.listen(channel, fn)`, which reconnects |
| `error.code === '23505'` | `error.errno === '23505'` |
| `date`, `timestamp` in the zone of the process | in UTC |
| `pg-copy-streams`, `pg-cursor` | `.readable()` and `.writable()`, `FETCH` in a transaction |
| `types.setTypeParser()`, `pg-native` | not there |

## What differs from Bun

The client was compared with Bun 1.4.5 on PostgreSQL 16 and 18 in some 130,000 cases
([how](../tests/postgres/README.md), [results](../benchmark/optimizations/postgres.md)). What is left:

- **No MySQL or MariaDB.** An address of one throws under Node.js.
- SQLite was compared in 570 cases (`tests/postgres/sqlite.js`): the 10 that differ are of the kinds above.
- A `bytea` or `raw()` value can share its `ArrayBuffer` with others, as every small `Buffer` of Node.js does: use
  `byteOffset` and `length`, or copy it.
- What the engine words: errors of TLS, of files, of an abort and of `JSON.stringify()`. `code` of an
  `ERR_INVALID_ARG_TYPE` is enumerable, as everywhere in Node.js.
- Of a reply that breaks the protocol, which of its errors is reported.
- `SQL.length`, and methods of Bun's query objects that it does not document (`resolve`, `reject`, `setText`).

## Speed

Per operation within about 10 % of Bun's client where one query waits for the one before it, and faster than it for many queries
at once, large results and large inserts; faster than `postgres` and `pg` in almost every case. The numbers, with those of the
memory, are in the [write-up](../benchmark/optimizations/postgres.md), and `benchmark/postgres.js` measures your server.
