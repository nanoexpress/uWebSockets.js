'use strict';

/* One subject, once: pass.js <subject> <memory or file> <milliseconds for each workload> [part of a name]
 * Prints a line of JSON with the nanoseconds of each workload and a checksum of what it reads */

const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { open } = require('./subjects.js');
const { fill, workloads } = require('./workloads.js');

const [subject, place, milliseconds, part = ''] = process.argv.slice(2);
const folder = place === 'file' ? mkdtempSync(join(process.env.BENCH_DIR ?? tmpdir(), 'sqlite-benchmark-')) : undefined;
const db = open[subject](folder === undefined ? ':memory:' : join(folder, 'test.db'));
if (folder !== undefined) {
  db.exec('pragma journal_mode = wal');
  db.exec('pragma synchronous = normal');
}
fill(db);

const now = () => Number(process.hrtime.bigint());

function checksum(value) {
  const text = JSON.stringify(value, (key, value) => ArrayBuffer.isView(value) || value?.type === 'Buffer' ? Buffer.from(value.data ?? value).toString('hex') : value);
  return createHash('sha1').update(text ?? '').digest('hex').slice(0, 8);
}

/* On its own, as V8 compiles a function with a loop while it runs, on the core of what is measured: for this whole file that
 * takes 100 ms */
function repeat(run, count) {
  let last;
  for (let i = 0; i < count; i++) last = run();
  return last;
}

const result = {};
let kept;
for (const [name, prepare] of Object.entries(workloads)) {
  if (!name.includes(part)) continue;
  const workload = prepare(db);
  if (workload === undefined) continue;
  const { run, units = 1, check } = workload;
  const first = Array.from({ length: 20 }, run);
  /* Half of the time to warm up, and the number of operations from it */
  let count = 0;
  const start = now();
  for (; now() - start < milliseconds * 5e5; count += 10) kept = repeat(run, 10);
  const begin = now();
  kept = repeat(run, count);
  const time = (now() - begin) / count / units;
  result[name] = { time, checksum: checksum(check ? check() : first) };
}
db.close();
if (folder !== undefined) rmSync(folder, { recursive: true });
console.log(JSON.stringify({ result, kept: typeof kept }));
