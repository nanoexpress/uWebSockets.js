'use strict';

/* Compiles the declarations of this package: `node run.js`. What is written for `bun:sqlite` (usage.ts) compiles against
 * the types of Bun and, with the name of this package in its place, against these; both.ts holds the two against each
 * other; bare.ts has no other types at all. Each with TypeScript 6 and 5, for CommonJS and for ES modules, and with
 * skipLibCheck on and off. The first run installs what package.json lists (no scripts run) */

const { execFileSync, spawnSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const PACKAGE = join(__dirname, '..', '..');
const { name } = require(join(PACKAGE, 'package.json'));
const modules = join(__dirname, 'node_modules');
const scratch = join(__dirname, 'scratch');

if (!existsSync(join(modules, 'bun-types'))) execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], { cwd: __dirname, stdio: 'inherit' });

/* This package as it is installed */
const installed = join(modules, name);
mkdirSync(installed, { recursive: true });
for (const file of ['package.json', 'index.d.ts', 'index.d.mts']) copyFileSync(join(PACKAGE, file), join(installed, file));

const read = (file) => readFileSync(join(__dirname, file), 'utf8').replaceAll("'@nanoexpress/sqlite'", `'${name}'`);
const modern = { target: 'esnext', lib: ['esnext'] };
const programs = {
  'usage.ts, types of Bun': { text: read('usage.ts'), options: { ...modern, types: ['node', 'bun-types/sqlite'] } },
  'usage.ts': { text: read('usage.ts').replaceAll("'bun:sqlite'", `'${name}'`), options: { ...modern, types: ['node'] } },
  'both.ts': { text: read('both.ts'), options: { ...modern, types: ['node', 'bun-types/sqlite'] } },
  'bare.ts': { text: read('bare.ts'), options: { target: 'es2020', lib: ['es2020'], types: [] } },
};
const settings = {
  commonjs: { type: 'commonjs', options: { module: 'node16' } },
  nodenext: { type: 'module', options: { module: 'nodenext' } },
  bundler: { type: 'module', options: { module: 'esnext', moduleResolution: 'bundler' } },
};

let failures = 0;
for (const compiler of ['typescript', 'typescript-5']) {
  for (const [setting, { type, options }] of Object.entries(settings)) {
    for (const skipLibCheck of [false, true]) {
      for (const [program, { text, options: own }] of Object.entries(programs)) {
        rmSync(scratch, { recursive: true, force: true });
        mkdirSync(scratch);
        writeFileSync(join(scratch, 'package.json'), JSON.stringify({ type }));
        writeFileSync(join(scratch, 'program.ts'), text);
        writeFileSync(join(scratch, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck, ...options, ...own }, files: ['program.ts'] }));
        const { status, stdout } = spawnSync(process.execPath, [join(modules, compiler, 'bin', 'tsc'), '-p', scratch, '--pretty', 'false'], { encoding: 'utf8' });
        console.log(`${status === 0 ? 'ok  ' : 'FAIL'} ${compiler}, ${setting}, skipLibCheck ${skipLibCheck ? 'on' : 'off'}: ${program}`);
        if (status !== 0) {
          failures++;
          console.log(stdout);
        }
      }
    }
  }
}
rmSync(scratch, { recursive: true, force: true });
process.exitCode = failures === 0 ? 0 : 1;
