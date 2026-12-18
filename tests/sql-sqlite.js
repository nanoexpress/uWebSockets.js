/* SQL on SQLite: sqlite://, file: and :memory:, with no server. On Bun the same checks run on Bun's own client, which
 * tests/postgres/sqlite.js compares this one with case by case. On Node.js SQLite is the package in ../sqlite, built with
 * `make sqlite_addon` */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

setTimeout(() => {
    console.error('Test failed: timed out');
    process.exit(1);
}, 60000).unref();

const isBun = !!process.versions.bun;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-sql-sqlite-'));
const file = (name) => path.join(dir, name);

const { SQL } = require('../dist/index.js');

if (!isBun) {
    assert.throws(() => new SQL(':memory:'), /^Error: SQL does not open SQLite databases without the package @nanoexpress\/sqlite, which is not installed: npm install @nanoexpress\/sqlite$/);
    assert.throws(() => new SQL('mysql://a/b'), /does not connect to MySQL/);
    if (!fs.existsSync(path.join(__dirname, '..', 'sqlite', 'dist'))) {
        console.log('sqlite/dist is not built: only without the package');
        fs.rmSync(dir, { recursive: true });
        process.exit(0);
    }
    /* as after npm install */
    fs.mkdirSync(path.join(dir, 'modules', '@nanoexpress'), { recursive: true });
    fs.symlinkSync(path.join(__dirname, '..', 'sqlite'), path.join(dir, 'modules', '@nanoexpress', 'sqlite'), 'junction');
    process.env.NODE_PATH = path.join(dir, 'modules');
    require('module').Module._initPaths();
}

const rows = (result) => [...result];
const meta = ({ count, command, lastInsertRowid, affectedRows }) => ({ count, command, lastInsertRowid, affectedRows });
const failure = (promise) => promise.then(() => assert.fail('it did not fail'), (error) => error);

(async () => {
    /* ---- Addresses and options ---- */
    for (const address of [':memory:', 'sqlite://:memory:', 'sqlite::memory:', 'sqlite:memory', 'file::memory:', 'sqlite://']) {
        assert.deepStrictEqual({ ...new SQL(address).options }, { adapter: 'sqlite', filename: ':memory:' }, address);
    }
    assert.strictEqual(new SQL('sqlite://' + file('a.db')).options.filename, file('a.db'));
    assert.strictEqual(new SQL('file://' + file('b%20c.db')).options.filename, file('b c.db'));
    assert.strictEqual(new SQL(new URL('file://' + file('u.db'))).options.filename, file('u.db'));
    assert.deepStrictEqual({ ...new SQL('sqlite://x.db?mode=ro').options }, { adapter: 'sqlite', filename: 'x.db', readonly: true });
    assert.deepStrictEqual({ ...new SQL('sqlite://x.db?mode=rw').options }, { adapter: 'sqlite', filename: 'x.db', readonly: false, create: false });
    assert.deepStrictEqual({ ...new SQL({ filename: ':memory:', bigint: true }).options }, { filename: ':memory:', bigint: true, adapter: 'sqlite', safeIntegers: true });
    assert.throws(() => new SQL('sqlite://x.db?mode=bad'), { code: 'ERR_INVALID_ARG_VALUE', message: "The argument 'mode' must be one of: ro, rw, rwc, memory. Received 'bad'" });
    assert.throws(() => new SQL({ adapter: 'sqlite', readOnly: true }), { name: 'TypeError', message: 'Misspelled option "readOnly" should be "readonly"' });
    assert.throws(() => new SQL({ adapter: 'sqlite', channelBinding: 'require' }), /channel binding is a PostgreSQL feature/);
    fs.rmSync(file('a.db'));
    console.log('Test passed: addresses and options');

    /* ---- Types ---- */
    const sql = new SQL(':memory:');
    let [row] = await sql`select ${1} as i, ${1.5} as f, ${'ü😀'} as t, ${null} as n, ${undefined} as u, ${true} as yes, ${false} as no,
        ${new Uint8Array([1, 2])} as b, ${2n ** 60n} as big, 9007199254740993 as lost`;
    assert.deepStrictEqual(row, { i: 1, f: 1.5, t: 'ü😀', n: null, u: null, yes: 1, no: 0, b: new Uint8Array([1, 2]), big: 2 ** 60, lost: 9007199254740992 });
    assert.ok(!Buffer.isBuffer(row.b));
    assert.deepStrictEqual(rows(await sql`select ${Buffer.from('hi')} as b, typeof(${Buffer.from('hi')}) as t`), [{ b: new Uint8Array([104, 105]), t: 'blob' }]);
    for (const value of [new Date(0), { a: 1 }]) {
        const error = await failure(sql`select ${value} as v`);
        assert.strictEqual(error.constructor, TypeError);
        assert.strictEqual(error.message, 'Binding expected string, TypedArray, boolean, number, bigint or null');
    }
    [row] = await sql`select json_extract(${sql.json({ a: [1, 2] })}, '$.a[1]') as x, ${sql.json({ a: 1 })} as j`;
    assert.deepStrictEqual(row, { x: 2, j: '{"a":1}' });
    assert.throws(() => sql.array([1]), { message: "SQLite doesn't support arrays" });
    const safe = new SQL({ adapter: 'sqlite', filename: ':memory:', safeIntegers: true });
    [row] = await safe`select 1 as a, 9007199254740993 as b, 1.5 as c`;
    assert.deepStrictEqual(row, { a: 1n, b: 9007199254740993n, c: 1.5 });
    await safe`create table t (a)`;
    assert.deepStrictEqual(meta(await safe`insert into t values (1)`), { count: 1, command: 'INSERT', lastInsertRowid: 1n, affectedRows: 1 });
    await safe.close();
    console.log('Test passed: types');

    /* ---- Results and helpers ---- */
    await sql`create table h (id integer primary key, name text unique not null, n int)`;
    assert.deepStrictEqual(meta(await sql`insert into h ${sql({ name: 'a', n: 1 })}`), { count: 1, command: 'INSERT', lastInsertRowid: 1, affectedRows: 1 });
    let result = await sql`insert into h ${sql([{ name: 'b', n: 2 }, { name: 'c' }])} returning id, n`;
    assert.deepStrictEqual(rows(result), [{ id: 2, n: 2 }, { id: 3, n: null }]);
    assert.deepStrictEqual(meta(result), { count: 2, command: 'INSERT', lastInsertRowid: 3, affectedRows: 2 });
    assert.strictEqual(result.statement, null);
    assert.strictEqual(result.columns, null);
    assert.deepStrictEqual(meta(await sql`update h set ${sql({ n: 5 })} where id in ${sql([1, 3])}`), { count: 2, command: 'UPDATE', lastInsertRowid: 3, affectedRows: 2 });
    result = await sql`select id, n from h where id in ${sql([])}`;
    assert.deepStrictEqual(meta(result), { count: 0, command: 'SELECT', lastInsertRowid: null, affectedRows: 0 });
    assert.deepStrictEqual(rows(await sql`select ${sql('id')}, n from ${sql('h')} order by id`.values()), [[1, 5], [2, 2], [3, 5]]);
    assert.deepStrictEqual(rows(await sql`select id from h where id = 1`.raw()), [[new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0])]]);
    const where = sql`where n = ${2}`;
    assert.deepStrictEqual(rows(await sql`select name from h ${where}`), [{ name: 'b' }]);
    assert.deepStrictEqual(meta(await sql`delete from h where id = ${2}`), { count: 1, command: 'DELETE', lastInsertRowid: 3, affectedRows: 1 });
    const camel = new SQL({ adapter: 'sqlite', filename: ':memory:', transform: SQL.camel });
    await camel`create table c (first_name text)`;
    assert.deepStrictEqual(rows(await camel`insert into c ${camel({ firstName: 'x' })} returning *`), [{ firstName: 'x' }]);
    await camel.close();
    console.log('Test passed: results and helpers');

    /* ---- sql.unsafe() and sql.file() ---- */
    assert.deepStrictEqual(rows(await sql.unsafe('select ? as a, $2 as b', [1, 'x'])), [{ a: 1, b: 'x' }]);
    assert.deepStrictEqual(rows(await sql.unsafe('select $a as a', { $a: 5 })), [{ a: 5 }]);
    assert.deepStrictEqual(rows(await sql`select ${sql.unsafe('? + ?', [1, 2])} as s, ${3} as t`), [{ s: 3, t: 3 }]);
    /* the statements behind the first one run, and count, but give no rows */
    result = await sql.unsafe("insert into h (name) values ('d'); insert into h (name) values ('e'); select 1");
    assert.deepStrictEqual(meta(result), { count: 2, command: 'INSERT', lastInsertRowid: 5, affectedRows: 2 });
    assert.deepStrictEqual(rows(await sql.unsafe("select 1 as a; insert into h (name) values ('f')")), [{ a: 1 }]);
    assert.deepStrictEqual(rows(await sql`select count(*) as c from h`), [{ c: 5 }]);
    let error = await failure(sql.unsafe("insert into h (name) values ('p'); select :a"));
    assert.strictEqual(error.message, 'Only the first statement of a SQLite query can have parameters');
    error = await failure(sql.unsafe('delete from h where 0', [1]));
    assert.strictEqual(error.message, 'SQLite query expected 0 values, received 1');
    error = await failure(sql.unsafe('   '));
    assert.strictEqual(error.message, 'Query contained no valid SQL statement; likely empty query.');
    fs.writeFileSync(file('q.sql'), '﻿select ? as a');
    assert.deepStrictEqual(rows(await sql.file(file('q.sql'), [7])), [{ a: 7 }]);
    console.log('Test passed: sql.unsafe() and sql.file()');

    /* ---- Errors ---- */
    error = await failure(sql`selec 1`);
    assert.ok(error instanceof SQL.SQLiteError && error instanceof SQL.SQLError);
    assert.deepStrictEqual({ ...error }, { name: 'SQLiteError', code: 'SQLITE_ERROR', errno: 1, byteOffset: 0 });
    assert.strictEqual(error.message, 'near "selec": syntax error');
    error = await failure(sql.unsafe("insert into h (name) values ('g');\n  select * from h where nope = 1"));
    assert.deepStrictEqual({ ...error }, { name: 'SQLiteError', code: 'SQLITE_ERROR', errno: 1, byteOffset: 59 });
    error = await failure(sql`insert into h (name) values ('a')`);
    assert.deepStrictEqual({ ...error }, { name: 'SQLiteError', code: 'SQLITE_CONSTRAINT_UNIQUE', errno: 2067, byteOffset: -1 });
    assert.strictEqual(error.message, 'UNIQUE constraint failed: h.name');
    error = await failure(sql`insert into h (n) values (1)`);
    assert.strictEqual(error.code, 'SQLITE_CONSTRAINT_NOTNULL');
    error = await failure(sql('select 1'));
    assert.deepStrictEqual([error.constructor, error.code, error.errno, error.message], [SQL.SQLiteError, 'ERR_SQLITE_NOT_TAGGED_CALL', 0, 'Query not called as a tagged template literal']);
    assert.throws(() => sql`select 1`.readable(), { message: 'readable() and writable() are not supported by this adapter (PostgreSQL only)' });
    assert.strictEqual((await failure(sql.reserve())).message, "This adapter doesn't support connection reservation");
    assert.strictEqual((await failure(sql.listen('c', () => {}))).message, 'LISTEN/NOTIFY is not supported by this adapter (PostgreSQL only)');
    assert.strictEqual((await failure(sql.notify('c', 'x'))).message, 'LISTEN/NOTIFY is not supported by this adapter (PostgreSQL only)');
    assert.strictEqual((await failure(sql.beginDistributed('x', () => {}))).message, "This adapter doesn't support distributed transactions.");
    assert.strictEqual((await failure(sql.commitDistributed('x'))).message, "SQLite doesn't support distributed transactions.");
    const query = sql`select 1`;
    query.cancel();
    assert.strictEqual((await failure(query)).code, 'ERR_SQLITE_QUERY_CANCELLED');
    console.log('Test passed: errors');

    /* ---- Transactions ---- */
    await sql`create table tt (a int primary key)`;
    const values = async () => (await sql`select a from tt order by a`.values()).flat();
    assert.strictEqual(await sql.begin(async (tx) => {
        await tx`insert into tt values (1)`;
        return 'done';
    }), 'done');
    error = await failure(sql.begin(async (tx) => {
        await tx`insert into tt values (2)`;
        throw new Error('undo');
    }));
    assert.strictEqual(error.message, 'undo');
    error = await failure(sql.begin(async (tx) => {
        await tx`insert into tt values (3)`;
        await tx`insert into tt values (1)`;
    }));
    assert.strictEqual(error.code, 'SQLITE_CONSTRAINT_PRIMARYKEY');
    assert.deepStrictEqual(await values(), [1]);
    assert.deepStrictEqual(await sql.begin('immediate', async (tx) => {
        await tx`insert into tt values (4)`;
        const kept = await tx.savepoint((sp) => sp`insert into tt values (5) returning a`);
        const undone = await failure(tx.savepoint(async (sp) => {
            await sp`insert into tt values (6)`;
            throw new Error('only this');
        }));
        return [rows(kept), undone.message];
    }), [[{ a: 5 }], 'only this']);
    assert.deepStrictEqual(await values(), [1, 4, 5]);
    assert.strictEqual((await failure(sql.begin('readonly', () => {}))).message, "SQLite doesn't support 'readonly' transaction mode. Use DEFERRED, IMMEDIATE, or EXCLUSIVE.");
    assert.strictEqual((await failure(sql.begin((tx) => tx.begin(() => {})))).code, 'ERR_SQLITE_INVALID_TRANSACTION_STATE');
    /* one at a time; a query of the client runs in the one that is open */
    const order = [];
    const first = sql.begin(async (tx) => {
        order.push('first');
        await tx`insert into tt values (7)`;
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(rows(await sql`select count(*) as c from tt where a = 7`));
        throw new Error('undo');
    });
    const second = sql.begin(async (tx) => {
        order.push('second');
        return tx`select count(*) as c from tt where a = 7`;
    });
    await failure(first);
    assert.deepStrictEqual(rows(await second), [{ c: 0 }]);
    assert.deepStrictEqual(order, ['first', [{ c: 1 }], 'second']);
    /* a COMMIT of the program ends it */
    error = await failure(sql.begin(async (tx) => {
        await tx`commit`;
        await tx`select 1`;
    }));
    assert.deepStrictEqual([error.code, error.message], ['ERR_SQLITE_INVALID_TRANSACTION_STATE', 'cannot run a query after its transaction or savepoint ended']);
    console.log('Test passed: transactions');

    /* ---- Files ---- */
    const onfile = new SQL('sqlite://' + file('data.db'));
    await onfile`create table f (a)`;
    await onfile`insert into f values (1)`;
    await onfile.close();
    const readonly = new SQL({ adapter: 'sqlite', filename: file('data.db'), readonly: true });
    assert.deepStrictEqual(rows(await readonly`select a from f`), [{ a: 1 }]);
    error = await failure(readonly`insert into f values (2)`);
    assert.deepStrictEqual([error.code, error.message], ['SQLITE_READONLY', 'attempt to write a readonly database']);
    await readonly.close();
    const calls = [];
    const missing = new SQL({ adapter: 'sqlite', filename: file('missing.db'), create: false, onconnect: (e) => calls.push(e) });
    error = await failure(missing`select 1`);
    assert.deepStrictEqual([error.code, error.message], ['SQLITE_CANTOPEN', 'unable to open database file']);
    assert.strictEqual(await failure(missing.connect()), error);
    assert.deepStrictEqual(calls, [error]);
    assert.ok(!fs.existsSync(file('missing.db')));
    console.log('Test passed: files');

    /* ---- Close ---- */
    const closed = [];
    const closing = new SQL({ adapter: 'sqlite', filename: ':memory:', onclose: (e) => closed.push(e.message) });
    const open = closing.begin(async (tx) => {
        await tx`select 1`;
        await closing.close();
        return tx`select 2`;
    });
    error = await failure(open);
    assert.deepStrictEqual([error.code, error.message], ['ERR_SQLITE_CONNECTION_CLOSED', 'Connection closed']);
    assert.strictEqual((await failure(closing`select 1`)).code, 'ERR_SQLITE_CONNECTION_CLOSED');
    assert.strictEqual((await failure(closing.connect())).code, 'ERR_SQLITE_CONNECTION_CLOSED');
    await closing.close();
    assert.deepStrictEqual(closed, ['Connection closed']);
    assert.strictEqual((await failure(closing.close({ timeout: -1 }))).code, 'ERR_INVALID_ARG_VALUE');
    await sql.end();
    assert.strictEqual((await failure(sql`select 1`)).code, 'ERR_SQLITE_CONNECTION_CLOSED');
    console.log('Test passed: close');

    fs.rmSync(dir, { recursive: true });
    console.log('\nAll SQL tests on SQLite passed');
    process.exit(0);
})().catch((error) => {
    console.error('Test failed:', error);
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(1);
});
