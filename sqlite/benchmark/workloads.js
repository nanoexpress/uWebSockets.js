'use strict';

/* Each workload prepares what it needs and returns the operation to measure, which returns what it read. `units` is the
 * number of rows in one operation, for those that are given per row */

const KEYS = 10000;

const people = 'create table people (id integer primary key, name text, score real, note text, visits integer, left_at text)';
const texts = 'create table texts (id integer primary key, title text, body text, summary text)';
const numbers = 'create table numbers (id integer primary key, a integer, b integer, c integer, d real, e real, f real, g integer, h real)';
const blobs = 'create table blobs (id integer primary key, small blob, large blob)';

const sentence = 'The quick brown fox jumps over the lazy dog, and «the dog» lets it: Größe, naïveté, 東京, 🦊. ';

function fill(db) {
  db.exec(people);
  db.exec(texts);
  db.exec(numbers);
  db.exec(blobs);
  const person = db.prepare('insert into people values (?, ?, ?, ?, ?, ?)');
  const text = db.prepare('insert into texts values (?, ?, ?, ?)');
  const number = db.prepare('insert into numbers values (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const blob = db.prepare('insert into blobs values (?, ?, ?)');
  db.transaction(() => {
    for (let i = 0; i < KEYS; i++) person.run(i, `name-${i}`, i * 1.5, `a note of some length for row ${i}`, i % 97, i % 3 ? null : '2026-12-16');
    for (let i = 0; i < 2000; i++) {
      text.run(i, `Title ${i}`, 'A body of plain words that goes on for a while. '.repeat(10 + i % 30), sentence.repeat(1 + i % 5));
      number.run(i, i, -i * 1000, i * 5000000000, i / 7, i * 1e100, -i / 3, i % 2, i + 0.5);
      blob.run(i, new Uint8Array(16).fill(i), new Uint8Array(1000 + i % 1000).fill(i));
    }
  })();
}

/* The next key, the same ones for every subject */
function keys(max) {
  let key = 1;
  return () => (key = (key * 48271) % 2147483647) % max;
}

/* Reads every field, as a program that uses the rows does */
function readPeople(rows) {
  let sum = 0;
  for (const row of rows) sum += row.id + row.name.length + row.score + row.note.length + row.visits + (row.left_at === null ? 0 : 1);
  return sum;
}

const page = 'select * from people where id >= ? limit';

const workloads = {
  'get: a row by key'(db) {
    const statement = db.prepare('select * from people where id = ?'), next = keys(KEYS);
    return { run: () => statement.get(next()) };
  },
  'get: a row by key, named parameter'(db) {
    const statement = db.prepare('select * from people where id = $id'), next = keys(KEYS);
    return { run: db.takesPrefix === false ? () => statement.get({ id: next() }) : () => statement.get({ $id: next() }) };
  },
  'get: a scalar'(db) {
    const statement = db.prepare('select 1 as one');
    return { run: () => statement.get() };
  },
  'all: 20 rows'(db) {
    const statement = db.prepare(`${page} 20`), next = keys(KEYS - 20);
    return { run: () => statement.all(next()), units: 20 };
  },
  'all: 20 rows, every field read'(db) {
    const statement = db.prepare(`${page} 20`), next = keys(KEYS - 20);
    return { run: () => readPeople(statement.all(next())), units: 20 };
  },
  'all: 1000 rows'(db) {
    const statement = db.prepare(`${page} 1000`), next = keys(KEYS - 1000);
    return { run: () => statement.all(next()), units: 1000 };
  },
  'all: 1000 rows, every field read'(db) {
    const statement = db.prepare(`${page} 1000`), next = keys(KEYS - 1000);
    return { run: () => readPeople(statement.all(next())), units: 1000 };
  },
  'all: 1000 rows, JSON.stringify'(db) {
    const statement = db.prepare(`${page} 1000`), next = keys(KEYS - 1000);
    return { run: () => JSON.stringify(statement.all(next())), units: 1000 };
  },
  'values: 20 rows'(db) {
    const values = db.arrays(`${page} 20`), next = keys(KEYS - 20);
    return values && { run: () => values(next()), units: 20 };
  },
  'values: 1000 rows'(db) {
    const values = db.arrays(`${page} 1000`), next = keys(KEYS - 1000);
    return values && { run: () => values(next()), units: 1000 };
  },
  'iterate: 20 rows'(db) {
    const statement = db.prepare(`${page} 20`), next = keys(KEYS - 20);
    return { run: () => readPeople(statement.iterate(next())), units: 20 };
  },
  'iterate: 1000 rows'(db) {
    const statement = db.prepare(`${page} 1000`), next = keys(KEYS - 1000);
    return { run: () => readPeople(statement.iterate(next())), units: 1000 };
  },
  'iterate: 1000 rows of two numbers'(db) {
    const statement = db.prepare('select id, visits from people where id >= ? limit 1000'), next = keys(KEYS - 1000);
    return {
      run: () => { let sum = 0; for (const row of statement.iterate(next())) sum += row.id + row.visits; return sum; },
      units: 1000,
    };
  },
  'iterate: 1000 rows of two texts'(db) {
    const statement = db.prepare('select name, note from people where id >= ? limit 1000'), next = keys(KEYS - 1000);
    return {
      run: () => { let sum = 0; for (const row of statement.iterate(next())) sum += row.name.length + row.note.length; return sum; },
      units: 1000,
    };
  },
  'all: 100 rows of long texts'(db) {
    const statement = db.prepare('select * from texts where id >= ? limit 100'), next = keys(1900);
    return { run: () => statement.all(next()), units: 100 };
  },
  'all: 100 rows of numbers'(db) {
    const statement = db.prepare('select * from numbers where id >= ? limit 100'), next = keys(1900);
    return { run: () => statement.all(next()), units: 100 };
  },
  'all: 100 rows of blobs'(db) {
    const statement = db.prepare('select * from blobs where id >= ? limit 100'), next = keys(1900);
    return { run: () => statement.all(next()), units: 100 };
  },
  'run: 100 inserts in a transaction'(db) {
    db.exec('create table written (id integer primary key, name text, score real)');
    const insert = db.prepare('insert into written (name, score) values (?, ?)'), clear = db.prepare('delete from written');
    const all = db.transaction((start) => { for (let i = start; i < start + 100; i++) insert.run(`name-${i}`, i * 1.5); });
    let start = 0;
    return {
      run: () => { all(start); if ((start += 100) % 100000 === 0) clear.run(); },
      units: 100,
      check: () => { clear.run(); all(0); return db.prepare('select name, score from written order by id').all(); },
    };
  },
  'run: an insert'(db) {
    db.exec('create table written_alone (id integer primary key, name text, score real)');
    const insert = db.prepare('insert into written_alone (name, score) values (?, ?)'), clear = db.prepare('delete from written_alone');
    let i = 0;
    return { run: () => { if (++i % 10000 === 0) clear.run(); return insert.run(`name-${i % 10}`, i * 1.5).changes; } };
  },
  'run: an update by key'(db) {
    const update = db.prepare('update people set visits = visits + 0 where id = ?'), next = keys(KEYS);
    return { run: () => update.run(next()).changes };
  },
  'prepare each time, get'(db) {
    const next = keys(KEYS);
    return { run: () => db.prepare('select * from people where id = ?').get(next()) };
  },
  'query from the cache, get'(db) {
    const next = keys(KEYS);
    return db.query && { run: () => db.query('select * from people where id = ?').get(next()) };
  },
  'db.run: an update with values'(db) {
    const next = keys(KEYS);
    return db.runOnce && { run: () => db.runOnce('update people set visits = visits + 0 where id = ?', [next()]).changes };
  },
};

module.exports = { fill, workloads };
