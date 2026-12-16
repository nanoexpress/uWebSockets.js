'use strict';

/* Memory of the process while one operation runs again and again, each operation in a process of its own:
 *   node leaks.js [--rounds=1000000] [--workers=2000] [--jobs=4] [part of a name]
 * Prints it after each tenth of the rounds, in MB, and fails when it still grows after the first fifth, in both halves of
 * what is left: a single step, of some 11 MB for a database as bytes, is none. The space for young objects is not in it:
 * V8 makes that larger when it likes, up to 32 MB. */

const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { getHeapSpaceStatistics } = require('node:v8');
const { Worker, isMainThread, workerData } = require('node:worker_threads');

const { Database } = require('..');

/* More than the heap of V8 and of the C library move about */
const MAX_GROWTH = 8;

const bytes = [10, 3000, 8192, 100_000].map((length) => new Uint8Array(length).fill(length));
const texts = ['short', 'a text of some length, as a column has it', 'é and 東京 🦊', 'x'.repeat(5000)];

/* Each gives the function for one round */
const operations = {
  'a database opened and closed': () => () => {
    const db = new Database();
    db.run('create table t (a)');
    db.query('select * from t').all();
    db.close();
  },
  'a database opened and closed, statements of prepare() too': () => () => {
    const db = new Database();
    const statement = db.prepare('select 1 as a');
    statement.get();
    db.close(true);
  },
  'a database dropped': () => () => {
    const db = new Database();
    db.prepare('select 1 as a').get();
    db.query('select 2 as a').iterate().next();
  },
  'a statement prepared and finalized': () => {
    const db = new Database();
    return (i) => db.prepare(`select ${i} as a`).finalize();
  },
  /* V8 lets some 40 MB of these wait, and the C library keeps what it had: that moves about by more than a leak takes */
  'a statement prepared and dropped': () => {
    const db = new Database();
    return (i) => {
      if (i % 1000 === 0) gc();
      db.prepare(`select ${i} as a, ? as b`).get('text');
    };
  },
  'a statement prepared again, the older one dropped': () => {
    const db = new Database();
    return (i) => db.prepare('select ? as a').get(i);
  },
  'a statement prepared again, the older one used and finalized': () => {
    const db = new Database();
    let older = db.prepare('select ? as a');
    return (i) => {
      const statement = db.prepare('select ? as a');
      statement.get(i);
      older.get('text');
      older.finalize();
      older = statement;
    };
  },
  'a statement of query(), more than its cache holds': () => {
    const db = new Database();
    return (i) => db.query(`select ${i % 50} as a, ? as b`).get(i);
  },
  'a statement reused': () => {
    const db = new Database();
    db.run("create table t (id integer primary key, a, b); insert into t values (1, 1.5, 'text'), (2, 2.5, null), (3, 3.5, 'é')");
    const read = db.prepare('select * from t where id >= ?'), named = db.prepare('select * from t where id = $id'), write = db.prepare('update t set a = ? where id = 2');
    return (i) => {
      read.all(1);
      read.values(2);
      read.get(i % 3);
      named.get({ $id: 3 });
      write.run(i);
      for (const row of read.iterate(1)) if (row.id === 2) break;
    };
  },
  'columns of other names each time': () => {
    const db = new Database();
    return (i) => db.prepare(`select 1 as a${i}, 2 as b`).get();
  },
  'an error in the middle of a transaction': () => {
    const db = new Database();
    db.run('create table t (a unique); insert into t values (1)');
    const insert = db.prepare('insert into t values (?)');
    const fails = db.transaction((isOwn) => {
      insert.run(2);
      if (isOwn) throw new Error('of the user');
      insert.run(1);
    });
    return (i) => { try { fails(i % 2 === 0); } catch {} };
  },
  'an error of SQL': () => {
    const db = new Database();
    return (i) => { try { db.run(`select nothing${i}`); } catch {} };
  },
  'blobs in and out': () => {
    const db = new Database();
    db.run('create table t (id integer primary key, a)');
    const write = db.prepare('insert or replace into t values (?, ?)'), read = db.prepare('select a from t where id = ?'), all = db.prepare('select * from t');
    return (i) => {
      /* As with the statements that are dropped */
      if (i % 1000 === 0) gc();
      write.run(i % 4, bytes[i % 4]);
      read.get(i % 4);
      if (i % 10 === 0) { all.all(); all.raw(); }
    };
  },
  'texts in and out': () => {
    const db = new Database();
    const statement = db.prepare('select ? as a');
    return (i) => statement.get(texts[i % 4]);
  },
  'a function and an aggregate replaced': () => {
    const db = new Database();
    return (i) => {
      const value = new Uint8Array(100);
      db.function('f', (a) => a + value.length);
      db.aggregate('g', { start: () => [i], step: (list, a) => { list.push(a); }, result: (list) => list.length });
      db.query('select f(1) as a, g(2) as b').get();
    };
  },
  'a function that throws': () => {
    const db = new Database();
    db.function('f', () => { throw new Error('of the user'); });
    const statement = db.prepare('select f() as a');
    return () => { try { statement.get(); } catch {} };
  },
  'a hook replaced': () => {
    const db = new Database();
    db.run('create table t (a)');
    const write = db.prepare('insert into t values (?)'), clear = db.prepare('delete from t');
    return (i) => {
      const value = new Uint8Array(100);
      db.onInsert = () => value.length;
      write.run(i);
      if (i % 100 === 0) clear.run();
    };
  },
  'a database as bytes and back': () => {
    const db = new Database();
    db.run('create table t (a)');
    return () => Database.deserialize(db.serialize()).close();
  },
  /* With a statement that is on a row and a function. It is the thread that takes the time */
  'a worker that ends with a database open': () => async (i) => {
    const worker = new Worker(__filename, { workerData: i });
    await once(worker, i % 2 === 0 ? 'exit' : 'online');
    await worker.terminate();
  },
};

async function measure(name, rounds) {
  const run = operations[name]();
  const sizes = [];
  for (let tenth = 0; tenth < 10; tenth++) {
    for (let i = 0; i < rounds / 10; i++) {
      const result = run(tenth * rounds / 10 + i);
      if (result instanceof Promise) await result;
      /* What the collector finds is finalized in a task */
      else if (i % 1000 === 0) await new Promise(setImmediate);
    }
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise(setImmediate);
    }
    const young = getHeapSpaceStatistics().find(({ space_name }) => space_name === 'new_space').physical_space_size;
    sizes.push((process.memoryUsage.rss() - young) / 1048576);
  }
  console.log(JSON.stringify(sizes));
}

async function main() {
  const options = { rounds: 1_000_000, workers: 2000, jobs: 4 };
  let part = '';
  for (const argument of process.argv.slice(2)) {
    const [, name, value] = /^--(\w+)=(\d+)$/.exec(argument) ?? [];
    if (name) options[name] = Number(value);
    else part = argument;
  }
  const names = Object.keys(operations).filter((name) => name.includes(part));
  console.log(`Node.js ${process.versions.node}: MB after each tenth of the rounds`);
  const next = async () => {
    for (let name; (name = names.shift()) !== undefined;) {
      const rounds = name.includes('worker') ? options.workers : options.rounds;
      const output = await new Promise((resolve, reject) => {
        execFile(process.execPath, ['--expose-gc', __filename, 'measure', name, rounds], (error, output) => (error ? reject(error) : resolve(output)));
      });
      const sizes = JSON.parse(output);
      const growth = 2 * Math.min(sizes[5] - sizes[1], sizes[9] - sizes[5]);
      if (growth > MAX_GROWTH) process.exitCode = 1;
      console.log(`${growth > MAX_GROWTH ? 'GROWS' : 'ok   '} ${name}, ${rounds} rounds: ${sizes.map((size) => size.toFixed(1)).join(' ')}`);
    }
  };
  await Promise.all(Array.from({ length: options.jobs }, next));
}

if (!isMainThread) {
  const db = new Database();
  db.run("create table t (a); insert into t values (1), (x'0203')");
  db.function('f', (a) => a);
  db.query('select f(a) as a from t').iterate().next();
  if (workerData % 2 === 1) for (;;) db.query('select f(a) as a from t').all();
} else if (process.argv[2] === 'measure') {
  measure(process.argv[3], Number(process.argv[4]));
} else {
  main();
}
