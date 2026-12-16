'use strict';

/* What each subject takes of memory, as a table in MB: node memory.js [--passes=3] (the environment as for run.js, Linux)
 *   idle    what a process takes more once it has opened a database and read from it
 *   held    200,000 rows of all(), kept: in the heap, and of the process
 *   peak    the most that a process had while it ran so many operations of a workload
 *   dropped the most after 5,000 databases that were used and left to the collector */

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');

const { open } = require('./subjects.js');
const { fill, workloads } = require('./workloads.js');

const ROWS = 200000;
const peaks = {
  'get: a row by key': 200000, 'prepare each time, get': 20000, 'all: 1000 rows': 500, 'values: 1000 rows': 500, 'iterate: 1000 rows': 300,
  'all: 100 rows of long texts': 2000, 'all: 100 rows of blobs': 1500, 'run: 100 inserts in a transaction': 2000,
};

const collect = () => { for (let i = 0; i < 4; i++) globalThis.Bun ? Bun.gc(true) : gc(); };
/* VmRSS or VmHWM, the highest it was */
const resident = (name = 'VmRSS') => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'latin1'))[1]) / 1024;
const heap = () => process.memoryUsage().heapUsed / 1048576;

const jobs = {
  idle(subject) {
    collect();
    const before = resident();
    const db = open[subject](':memory:');
    db.exec('create table t (a, b)');
    db.prepare('insert into t values (?, ?)').run(1, 'text');
    db.prepare('select * from t where a = ?').get(1);
    collect();
    return { 'idle': resident() - before };
  },
  held(subject) {
    const db = open[subject](':memory:');
    db.exec('create table people (id integer primary key, name text, score real, note text, visits integer, left_at text)');
    const insert = db.prepare('insert into people values (?, ?, ?, ?, ?, ?)');
    db.transaction(() => { for (let i = 0; i < ROWS; i++) insert.run(i, `name-${i}`, i * 1.5, `a note of some length for row ${i}`, i % 97, i % 3 ? null : '2026-12-16'); })();
    const statement = db.prepare('select * from people');
    statement.get();
    collect();
    const before = { heap: heap(), resident: resident() };
    const rows = statement.all();
    collect();
    const held = { 'held: heap': heap() - before.heap, 'held: resident': resident() - before.resident };
    if (rows.length !== ROWS) throw new Error(`${rows.length} rows`);
    return held;
  },
  peak(subject, name) {
    const db = open[subject](':memory:');
    fill(db);
    const { run } = workloads[name](db);
    for (let i = 0; i < peaks[name]; i++) run();
    return { [`peak: ${name}, ${peaks[name]} times`]: resident('VmHWM') };
  },
  dropped(subject) {
    for (let i = 0; i < 5000; i++) {
      const db = open[subject](':memory:');
      db.exec('create table t (a, b)');
      db.prepare('insert into t values (?, ?)').run(1, 'text');
      db.prepare('select * from t where a = ?').get(1);
    }
    return { 'dropped': resident('VmHWM') };
  },
};

const [job, ...rest] = process.argv.slice(2);
if (job in jobs) {
  console.log(JSON.stringify(jobs[job](...rest)));
} else {
  const passes = Number(job?.split('=')[1] ?? 3);
  const subjects = [{ name: 'bun:sqlite', path: process.env.BUN ?? 'bun', subject: 'sqlite' }];
  for (const path of (process.env.NODES ?? process.execPath).split(' ')) {
    const major = execFileSync(path, ['-p', 'process.versions.node.split(".")[0]']).toString().trim();
    for (const subject of ['sqlite', 'node:sqlite', ...process.env.BETTER_SQLITE3 ? ['better-sqlite3'] : []]) subjects.push({ name: `${{ sqlite: 'this', 'better-sqlite3': 'better' }[subject] ?? subject} ${major}`, path, subject });
  }
  const results = {};
  for (let pass = 0; pass < passes; pass++) {
    for (const { name, path, subject } of subjects) {
      for (const args of [['idle'], ['held'], ['dropped'], ...Object.keys(peaks).map((name) => ['peak', name])]) {
        const output = execFileSync(path, ['--expose-gc', __filename, args[0], subject, ...args.slice(1)], { stdio: ['ignore', 'pipe', 'ignore'] });
        for (const [what, size] of Object.entries(JSON.parse(output))) ((results[what] ??= {})[name] ??= []).push(size);
      }
    }
  }
  console.log(`| MB, median of ${passes} | ${subjects.map(({ name }) => name).join(' | ')} |`);
  console.log(`| --- |${' ---: |'.repeat(subjects.length)}`);
  for (const [what, bySubject] of Object.entries(results)) {
    const cells = subjects.map(({ name }) => bySubject[name].toSorted((a, b) => a - b)).map((list) => `${list[list.length >> 1].toFixed(1)} (${list[0].toFixed(1)}–${list.at(-1).toFixed(1)})`);
    console.log(`| ${what} | ${cells.join(' | ')} |`);
  }
}
