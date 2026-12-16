'use strict';

/* Runs the subjects in turns and prints a table: node run.js [memory|file] [--passes=5] [--time=200] [--only=part of a name]
 *   NODES   paths of Node.js for this package and node:sqlite, with a space between (default: this one)
 *   BUN     path of Bun (default: bun)
 *   BETTER_SQLITE3, BETTER_SQLITE3_BINDING   its folder and its addon, with %abi% in the name, when it is there */

const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

const options = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')));
const place = 'file' in options ? 'file' : 'memory';
const passes = Number(options.passes ?? 5);
const time = options.time ?? '200';

const subjects = [{ name: 'bun:sqlite', path: process.env.BUN ?? 'bun', subject: 'sqlite' }];
for (const path of (process.env.NODES ?? process.execPath).split(' ')) {
  const major = execFileSync(path, ['-p', 'process.versions.node.split(".")[0]']).toString().trim();
  subjects.push({ name: `this ${major}`, path, subject: 'sqlite' });
  if (!('self' in options)) subjects.push({ name: `node:sqlite ${major}`, path, subject: 'node:sqlite' });
  if (process.env.BETTER_SQLITE3 && !('self' in options)) subjects.push({ name: `better ${major}`, path, subject: 'better-sqlite3' });
}

const times = {}, checksums = {};
for (let pass = 0; pass < passes; pass++) {
  for (const { name, path, subject } of subjects) {
    const output = execFileSync(path, [join(__dirname, 'pass.js'), subject, place, time, options.only ?? ''], { stdio: ['ignore', 'pipe', 'ignore'] });
    for (const [workload, { time, checksum }] of Object.entries(JSON.parse(output).result)) {
      ((times[workload] ??= {})[name] ??= []).push(time);
      (checksums[workload] ??= new Set()).add(checksum);
    }
  }
}

const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];
const digits = (time) => time < 100 ? time.toFixed(1) : time.toFixed(0);
console.log(`| ns per operation or row, ${place}, ${passes} passes | ${subjects.map(({ name }) => name).join(' | ')} |`);
console.log(`| --- |${' ---: |'.repeat(subjects.length)}`);
for (const [workload, bySubject] of Object.entries(times)) {
  const bun = median(bySubject['bun:sqlite']);
  const cells = subjects.map(({ name }) => {
    const list = bySubject[name];
    if (list === undefined) return '–';
    const middle = median(list);
    return `${digits(middle)} (${digits(Math.min(...list))}–${digits(Math.max(...list))})${name === 'bun:sqlite' ? '' : ` ${(middle / bun).toFixed(2)}×`}`;
  });
  console.log(`| ${workload} | ${cells.join(' | ')} |`);
  if (checksums[workload].size !== 1) console.log(`| CHECKSUMS DIFFER: ${[...checksums[workload]].join(' ')} |`);
}
