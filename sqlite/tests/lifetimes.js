'use strict';

/* What outlives what: objects that are collected, closed or changed while something else still uses them. Run it with
 * --expose-gc, and with an addon built for ASan to see each read of freed memory:
 *   node --expose-gc lifetimes.js
 * On Bun it runs on `bun:sqlite` (bun lifetimes.js), to see that the same is expected of both. */

const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { Database, SQLiteError } = require('..');

const isBun = process.versions.bun !== undefined;
const collect = isBun ? () => Bun.gc(true) : globalThis.gc;
assert(collect, 'run with --expose-gc');

/* Finalizers run in tasks after a collection */
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    collect();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const folder = mkdtempSync(join(tmpdir(), 'sqlite-lifetimes-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));

const numbers = (n) => `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${n}) select i, 'row ' || i as t, zeroblob(i % 100) as b from n`;

const tests = {
  /* The first one: what V8 makes of a number depends on the code that ran before */
  'rows kept of iterate() take no more than those of all()'() {
    const db = new Database();
    db.run('create table t (a integer primary key, b); insert into t with recursive n(i) as (select 1 union all select i + 1 from n where i < 100000) select i, i * 7 from n');
    const statement = db.prepare('select * from t');
    const heapOf = (read) => {
      collect();
      const before = process.memoryUsage().heapUsed;
      const rows = read();
      collect();
      const taken = process.memoryUsage().heapUsed - before;
      assert.strictEqual(rows.length, 100_000);
      return taken;
    };
    const ofAll = heapOf(() => statement.all()), ofIterate = heapOf(() => [...statement.iterate()]);
    /* An array that grew has room left */
    assert(ofIterate < ofAll * 1.2, `${ofIterate} bytes in place of ${ofAll}`);
  },

  async 'a statement outlives its database object'() {
    const statement = (() => {
      const db = new Database();
      db.run("create table t (a); insert into t values (1), ('x')");
      return db.prepare('select * from t where a <> ?');
    })();
    for (let i = 0; i < 5; i++) {
      await settle();
      assert.deepStrictEqual({ ...statement.get('x') }, { a: 1 });
      assert.deepStrictEqual(statement.values('y'), [[1], ['x']]);
    }
  },

  async 'an iterator outlives its statement and its database object'() {
    const iterator = (() => new Database().prepare(numbers(10)).iterate())();
    assert.strictEqual(iterator.next().value.t, 'row 1');
    await settle();
    assert.strictEqual(iterator.next().value.t, 'row 2');
    await settle();
    assert.deepStrictEqual([...iterator].map((row) => row.i), [3, 4, 5, 6, 7, 8, 9, 10]);
  },

  'an iterator without stack left does not stay on a row'() {
    const db = new Database();
    db.run('create table t (a, b); insert into t values (1, 2), (3, 4)');
    const statements = Array.from({ length: 2000 }, (_, i) => db.prepare(`select a, b, ${i} as i from t`));
    /* Their constructor of rows is compiled after some rows */
    for (const statement of statements.slice(0, 1000)) for (let i = 0; i < 200; i++) statement.all();
    const iterators = [];
    let failures = 0;
    const dive = () => {
      try {
        dive();
      } catch {}
      /* On the way up, with a little more stack each time */
      if (iterators.length === statements.length) return;
      const iterator = statements[iterators.length].iterate();
      iterators.push(iterator);
      try {
        iterator.next();
      } catch (error) {
        if (error instanceof RangeError) failures++;
      }
    };
    try {
      dive();
    } catch {}
    assert(isBun || failures > 0);
    for (const iterator of iterators) iterator.return();
    /* SQLite refuses it while a statement is on a row */
    db.run('drop table t');
  },

  'rows, names and texts outlive everything'() {
    const held = [];
    for (let i = 0; i < 50; i++) {
      const db = new Database();
      const statement = db.prepare(numbers(300));
      held.push(statement.all(), statement.columnNames, db.serialize());
      db.close();
    }
    collect();
    for (let i = 0; i < held.length; i += 3) {
      assert.strictEqual(held[i][299].t, 'row 300');
      assert.strictEqual(held[i][298].b.length, 99);
      assert(held[i][298].b.every((byte) => byte === 0));
      assert.deepStrictEqual(held[i + 1], ['i', 't', 'b']);
    }
  },

  'a database that is closed inside an iteration'() {
    /* close() alone lets go of the database when its last statement is gone */
    const db = new Database();
    const statement = db.prepare(numbers(5000));
    let rows = 0;
    for (const row of statement.iterate()) if (++rows === 3) { db.close(); collect(); }
    assert.strictEqual(rows, 5000);
    assert.strictEqual(statement.get().i, 1);

    for (const close of [(db) => db.close(true), (db, statement) => statement.finalize(), (db) => db[Symbol.dispose]()]) {
      const db = new Database();
      const statement = db.prepare(numbers(5000));
      let rows = 0;
      assert.throws(() => {
        for (const row of statement.iterate()) {
          assert.strictEqual(row.i, ++rows);
          if (rows === 3) {
            close(db, statement);
            collect();
          }
        }
      }, /(closed|finalized)/);
      assert.strictEqual(rows, 3);
      assert.throws(() => statement.get(), /(closed|finalized)/);
    }
  },

  'a database that is closed while its functions run'() {
    const db = new Database();
    const other = new Database();
    other.run('create table t (a); insert into t values (1), (2), (3)');
    let held = other.prepare('select * from t');
    db.function('end_other', () => { other.close(); held = undefined; collect(); return 'closed'; });
    db.function('drop_all', () => { let list = Array.from({ length: 1000 }, () => new Uint8Array(1000)); list = undefined; collect(); return new Uint8Array([1, 2, 3]); });
    assert.deepStrictEqual(db.query("select drop_all() as a, end_other() as b, 'text' as c, x'0102' as d, drop_all() as e").values(), [[new Uint8Array([1, 2, 3]), 'closed', 'text', new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])]]);
    assert.throws(() => db.query('select ?').get(Symbol('x')), TypeError);
    db.close();
  },

  'functions and hooks live as long as their database'() {
    const db = new Database();
    db.run('create table t (a)');
    let calls = 0;
    for (let i = 0; i < 100; i++) {
      const value = { i };
      db.function('which', () => value.i);
      db.aggregate('gathered', { start: () => [], step: (list, a) => { list.push(a, value.i); collect(); }, result: (list) => list.join() });
      db.onInsert = () => { calls += value.i === i ? 1 : 0; };
      if (i % 10 === 0) collect();
      assert.strictEqual(db.query('select which() as a').get().a, i);
      db.run('insert into t values (1)');
    }
    assert.strictEqual(calls, 100);
    assert.strictEqual(db.query('select gathered(a) as a from (select * from t limit 2)').get().a, '1,99,1,99');
    db.close();
  },

  'buffers that change, shrink or go after they were bound'() {
    const db = new Database();
    const statement = db.prepare('select ? as a, length(?1) as n');
    const bytes = new Uint8Array(100_000).fill(7);
    assert.strictEqual(statement.get(bytes).a[99_999], 7);
    bytes.fill(8);
    assert.strictEqual(statement.get().a[99_999], 7);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    collect();
    assert.strictEqual(statement.get().a[99_999], 7);
    assert.strictEqual(statement.get().n, 100_000);
    /* without bytes now */
    assert.strictEqual(statement.get(bytes).n, 0);

    const growing = new ArrayBuffer(8, { maxByteLength: 1 << 20 });
    const view = new Uint8Array(growing);
    growing.resize(1 << 20);
    assert.strictEqual(statement.get(view).n, 1 << 20);
    growing.resize(4);
    assert.strictEqual(statement.get(view).n, 4);
    assert.strictEqual(statement.get().n, 4);
    const fixed = new Uint8Array(growing, 2, 2);
    growing.resize(1);
    assert.strictEqual(statement.get(fixed).n, 0);

    /* A getter that takes away what was read before it */
    const first = new Uint8Array(50_000).fill(1);
    const pair = db.prepare('select length($a) as a, length($b) as b');
    const row = pair.get({ $a: first, get $b() { structuredClone(first.buffer, { transfer: [first.buffer] }); collect(); return new Uint8Array(3); } });
    assert.strictEqual(row.b, 3);

    const image = db.serialize();
    const copy = Database.deserialize(image);
    image.fill(0);
    structuredClone(image.buffer, { transfer: [image.buffer] });
    copy.run('create table t (a); insert into t values (1)');
    assert.deepStrictEqual(copy.query('select * from t').values(), [[1]]);
    copy.close();
    db.close();
  },

  'blobs that share a buffer'() {
    const db = new Database();
    db.run('create table t (id integer primary key, a, b)');
    const insert = db.prepare('insert into t values (?, ?, ?)');
    const lengths = [0, 1, 7, 8, 9, 64, 65, 1000, 4095, 8191, 8192, 8193, 70_000, 3, 0, 12, 2500];
    const stored = Array.from({ length: 300 }, (_, i) => [lengths[i % 17], lengths[i * 7 % 13]].map((length, at) => new Uint8Array(length).map((_, j) => i + at + j)));
    db.transaction(() => stored.forEach(([a, b], i) => insert.run(i, a, b)))();
    const statement = db.prepare('select a, b from t where id >= ?');
    const readers = [
      () => statement.values(0),
      () => statement.all(0).map(Object.values),
      () => [...statement.iterate(0)].map(Object.values),
      () => stored.map((_, i) => Object.values(statement.get(i))),
      () => db.query('select id, a, b from t').raw().map((row) => row.slice(1)),
    ];
    const results = readers.map((read) => read());
    for (const rows of results) assert.deepStrictEqual(rows, stored);

    /* What is written into one is in no other */
    const blobs = results.flat(2);
    blobs.forEach((blob, i) => blob.fill(i));
    collect();
    blobs.forEach((blob, i) => assert(blob.every((byte) => byte === i % 256)));
    for (const { buffer, byteOffset, length } of blobs) {
      assert.strictEqual(byteOffset % 8, 0);
      if (length > 8192) assert.strictEqual(buffer.byteLength, length);
    }
    if (isBun) return;

    /* After the last blob of a shared buffer there are zeros, not bytes of freed memory */
    for (let k = 0; k < 20; k++) {
      const { a } = db.query("select randomblob(5000) as a").get();
      assert(new Uint8Array(a.buffer, a.byteOffset + a.length).every((byte) => byte === 0));
    }

    /* It cannot be taken away from the others. Only transfer() on Node.js 22 can, also that of Buffer.from(). Then there is a new one */
    const { buffer } = db.query("select x'01' as a").get().a;
    assert.throws(() => structuredClone(buffer, { transfer: [buffer] }));
    assert.throws(() => new MessageChannel().port1.postMessage(buffer, [buffer]));
    assert.strictEqual(buffer.byteLength, 65536);
    const isTaken = process.versions.node.startsWith('22.');
    db.function('take', (id) => { if (id === 3) try { buffer.transfer(); } catch {} return buffer.byteLength; });
    const taking = db.query('select a, b, take(id) as left from t');
    if (isTaken) assert.throws(() => taking.values(), TypeError);
    taking.values().forEach((row, i) => assert.deepStrictEqual(row, [...stored[i], isTaken ? 0 : 65536]));
    for (const read of readers) assert.deepStrictEqual(read(), stored);
  },

  'a statement that is used by what its own call runs'() {
    const db = new Database();
    db.run('create table t (a); insert into t values (1), (2), (3)');
    const statement = db.prepare('select * from t where a >= $a');
    for (const use of [() => statement.finalize(), () => statement.all({ $a: 2 }), () => db.close(), () => statement.iterate({ $a: 1 }).next()]) {
      try {
        statement.all({ get $a() { use(); collect(); return 1; } });
      } catch (error) {
        assert(error instanceof Error);
      }
    }
  },

  async '10,000 databases opened and dropped without close'() {
    for (let i = 0; i < 10_000; i++) {
      const db = new Database();
      db.run('create table t (a)');
      const statement = db.query('insert into t values (?)');
      statement.run(i);
      if (i % 3 === 0) db.query('select * from t').iterate().next();
      if (i % 1000 === 0) await settle();
    }
    await settle();
    if (process.platform !== 'linux') return;
    /* Files are what runs out first */
    const open = () => require('node:fs').readdirSync('/proc/self/fd').length;
    const before = open();
    for (let i = 0; i < 2000; i++) {
      const db = new Database(join(folder, `${i % 20}.db`));
      db.query('select count(*) from sqlite_schema').get();
      if (i % 200 === 0) await settle();
    }
    await settle();
    assert(open() - before < 300, `${open() - before} files are still open`);
  },

  async 'statements by the thousand, of which none is finalized'() {
    const db = new Database();
    db.run('create table t (a)');
    for (let i = 0; i < 20_000; i++) {
      db.prepare(`select ${i % 100} as a, ? as b`).get(i);
      if (i % 2500 === 0) await settle();
    }
    await settle();
    /* The cache of query() lets go of the oldest */
    for (let i = 0; i < 500; i++) assert.strictEqual(db.query(`select ${i} as a`).get().a, i);
    db.run('drop table t');
    db.close(true);
  },

  'a collection between every two calls'() {
    const db = new Database();
    const steps = [
      () => db.run('create table t (id integer primary key, a, b)'),
      () => db.prepare('insert into t (a, b) values (?, ?)').run('text'.repeat(50), new Uint8Array(200)),
      () => db.query('insert into t (a, b) values ($a, $b)').run({ $a: 1.5, $b: null }),
      () => db.query('select * from t').all(),
      () => db.query('select * from t').values(),
      () => db.query('select * from t').raw(),
      () => [...db.query('select * from t').iterate()],
      () => db.query('select * from t').as(class Row {}).get(),
      () => db.transaction(() => { collect(); db.run('delete from t where id = 1'); collect(); })(),
      () => { try { db.run('nothing'); } catch (error) { collect(); assert(error instanceof SQLiteError); assert.strictEqual(error.byteOffset, 0); } },
      () => db.prepare('select * from t').columnTypes,
      () => Database.deserialize(db.serialize()).query('select * from t').all(),
      () => db.run('drop table t'),
    ];
    for (let round = 0; round < 20; round++) {
      for (const step of steps) {
        step();
        collect();
      }
    }
    db.close();
  },
};

(async () => {
  for (const [name, test] of Object.entries(tests)) {
    await test();
    await settle();
    console.log(`ok  ${name}`);
  }
})();
