'use strict';

/* Runs a test on Bun, where it is of `bun:sqlite`, and on each Node.js, and compares every line:
 *   node run.js api | functions | random [arguments of the test]
 *   NODES   paths of Node.js with a space between (default: this one)
 *   BUN     path of Bun (default: bun)
 *   SHOW    how many differences are printed (default: 20)
 * A line of random.js is a whole sequence: `node run.js random <its number> 1 log` shows the call that differs. */

const { execFile, execFileSync } = require('node:child_process');
const { join } = require('node:path');

const { kept } = require('./kept.js');

const [test, ...args] = process.argv.slice(2);

function run(path) {
  return new Promise((resolve, reject) => {
    execFile(path, [join(__dirname, `${test}.js`), ...args], { maxBuffer: 2 ** 30 }, (error, output, errors) => {
      if (error) reject(new Error(`${path}: ${error.signal ?? error.code}\n${errors}`));
      else resolve(output.trimEnd().split('\n'));
    });
  });
}

async function main() {
  const paths = (process.env.NODES ?? process.execPath).split(' ');
  const [expected, ...results] = await Promise.all([process.env.BUN ?? 'bun', ...paths].map(run));
  results.forEach((lines, at) => {
    const differences = Array.from({ length: Math.max(expected.length, lines.length) }, (_, i) => i).filter((i) => lines[i] !== expected[i]);
    const others = differences.filter((i) => !kept.some(({ line }) => line.test(expected[i])));
    console.log(`${test}, Node.js ${execFileSync(paths[at], ['--version']).toString().trim()}: ${expected.length} lines, ${others.length} different, ${differences.length - others.length} as tests/kept.js says`);
    for (const i of others.slice(0, Number(process.env.SHOW ?? 20))) console.log(`  Bun     ${expected[i]}\n  Node.js ${lines[i]}`);
    if (others.length > 0) process.exitCode = 1;
  });
}

main();
