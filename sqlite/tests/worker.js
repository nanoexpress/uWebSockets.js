'use strict';

/* Worker threads: each loads the package and has databases of its own, beside the main thread and each other */

const assert = require('node:assert');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const { Database, SQLiteError } = require('..');

function work(db, number) {
  db.run('create table if not exists t (id integer primary key, thread, text, bytes)');
  const insert = db.prepare('insert into t (thread, text, bytes) values (?, ?, ?)');
  db.function('mine', () => number);
  db.transaction(() => { for (let i = 0; i < 1000; i++) insert.run(number, `row ${i} of ${number}`, new Uint8Array([i, number])); }).immediate();
  const rows = db.query('select * from t where thread = mine() order by id').all();
  assert.strictEqual(rows.length, 1000);
  rows.forEach((row, i) => { assert.strictEqual(row.text, `row ${i} of ${number}`); assert.deepStrictEqual(row.bytes, new Uint8Array([i, number])); });
  assert.throws(() => db.run('nothing'), SQLiteError);
  return db.serialize();
}

async function main() {
  const folder = mkdtempSync(join(tmpdir(), 'sqlite-worker-'));
  process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
  const shared = join(folder, 'shared.db');
  const db = new Database(shared);
  db.run('pragma journal_mode = wal');

  /* All at once: own databases in memory, and one file */
  const workers = Array.from({ length: 8 }, (_, number) => new Worker(__filename, { workerData: { number, shared } }));
  const results = await Promise.all(workers.map(async (worker) => {
    const ends = once(worker, 'exit');
    const [bytes] = await once(worker, 'message');
    assert.deepStrictEqual(await ends, [0]);
    return bytes;
  }));
  results.forEach((bytes, number) => assert.deepStrictEqual(Database.deserialize(bytes).query('select thread, count(*) as n from t').values(), [[number, 1000]]));
  assert.deepStrictEqual(db.query('select count(*) as n, count(distinct thread) as threads from t').values(), [[8000, 8]]);
  console.log('ok  eight workers with databases of their own and a file in common');

  /* Ended in the middle of it, with statements, iterators, functions and hooks that are still in use */
  for (let i = 0; i < 40; i++) {
    const worker = new Worker(__filename, { workerData: { number: i, isEndless: true } });
    await once(worker, 'message');
    if (i % 2 === 0) await new Promise((resolve) => setTimeout(resolve, i % 5));
    await worker.terminate();
  }
  console.log('ok  forty workers ended in the middle of their work');

  assert.deepStrictEqual(db.query('select count(*) as n from t').values(), [[8000]]);
  db.close();
}

if (isMainThread) {
  main();
} else if (workerData.isEndless) {
  const db = new Database();
  db.run('create table t (a)');
  db.function('twice', (a) => a * 2);
  db.onInsert = () => {};
  const iterator = db.query('with recursive n(i) as (select 1 union all select i + 1 from n) select twice(i) as a from n').iterate();
  iterator.next();
  parentPort.postMessage('started');
  for (let i = 0; ; i++) {
    db.query('insert into t values (?)').run(i);
    iterator.next();
    new Database().prepare('select 1 as a').get();
  }
} else {
  assert.strictEqual(new Database().query("select x'' as first").get().first.length, 0);
  const bytes = work(new Database(), workerData.number);
  const db = new Database(workerData.shared);
  db.run('pragma busy_timeout = 20000');
  work(db, workerData.number);
  parentPort.postMessage(bytes);
}
