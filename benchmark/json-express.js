'use strict';

// End-to-end benchmark of express.json() and express.validate(): an application whose express.json() is global and whose
// route checks the body, in several ways, under the load generator of benchmark/express. For
// benchmark/optimizations/json.md.
//
//   node benchmark/json-express.js [candidates] [sizes] [starts] [seconds]     e.g. json,validate,ajv,zod 100B,2kB 7 2
//
// The candidates, all with app.use(express.json()) and a route that answers with two members read from req.body:
//
//   json        no check of the body
//   validate    express.validate({ body: schema })
//   ajv         a validator compiled by Ajv (ownProperties) on req.body
//   zod         schema.parse(req.body) of Zod 4, the schema made from the same JSON Schema
//
// json@<the index.js of another build> runs a candidate on that build. Each candidate is a server process of its own,
// as one express.validate() changes how express.json() works for a whole process. One start of a server may be 10%
// slower than the next: in each of [starts] rounds every candidate is started, warmed up for 1.5 s, loaded for
// [seconds] and stopped, in an order that alternates. Printed: the medians (min–max) over the starts.
//
// Servers are pinned to BENCH_SERVER_CPU, the generator to BENCH_CLIENT_CPU, when they are set. Ajv with ajv-formats and
// Zod are looked up from JSON_BENCH_MODULES=<a node_modules>. The generator is built by `node benchmark/express/run.js`.
// SHAPE=users: records with formats and patterns, as in benchmark/json-e2e.js.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GENERATOR = path.join(__dirname, 'express', 'build', 'load');
const modules = process.env.JSON_BENCH_MODULES && path.resolve(process.env.JSON_BENCH_MODULES);
const load = (name) => require(require.resolve(name, { paths: [modules ? path.dirname(modules) : __dirname] }));

const { body, schema } = require('./json-e2e.js');

// ---------- the server ----------

function serve(candidate, target, port) {
  const express = require(target);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const checks = {
    json: () => [],
    validate: () => [express.validate({ body: schema })],
    ajv: () => {
      const check = load('ajv-formats')(new (load('ajv/dist/2020'))({ ownProperties: true })).compile(schema);
      return [(req, res, next) => next(check(req.body) ? undefined : new Error('invalid'))];
    },
    zod: () => {
      const parsed = load('zod').fromJSONSchema(schema);
      return [(req, res, next) => {
        req.body = parsed.parse(req.body);
        next();
      }];
    },
  };
  app.post('/', ...checks[candidate](), (req, res) => res.json({ items: req.body.length, first: req.body[0].name }));
  app.listen(port, '127.0.0.1', () => console.log('listening'));
}

// ---------- the load ----------

const pinned = (cpu, command) => (cpu ? ['taskset', '-c', cpu, ...command] : command);

async function measure(name, port, file, seconds) {
  const [candidate, target = path.join(__dirname, '..', 'dist', 'index.js')] = name.split('@');
  const [command, ...args] = pinned(process.env.BENCH_SERVER_CPU, [process.execPath, __filename, 'server', candidate, path.resolve(target), String(port)]);
  const server = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      server.stdout.once('data', resolve);
      server.once('exit', () => reject(new Error(`${name} did not start`)));
    });
    const cpu = process.env.BENCH_CLIENT_CPU || String(os.cpus().length - 1);
    const [run, ...rest] = pinned(cpu, [GENERATOR, '50', '127.0.0.1', String(port), file, '200', '1500', String(seconds * 1000), String(server.pid), cpu]);
    let output = '';
    await new Promise((resolve, reject) => {
      const generator = spawn(run, rest, { stdio: ['ignore', 'pipe', 'inherit'] });
      generator.stdout.on('data', (chunk) => (output += chunk));
      generator.once('error', reject);
      generator.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the load on ${name} failed`))));
    });
    const result = JSON.parse(output.trim().split('\n').pop());
    if (result.unexpectedStatus || result.errors) throw new Error(`${name} answered ${result.unexpectedStatus} requests with another status than 200`);
    return result;
  } finally {
    server.kill('SIGKILL');
  }
}

async function main() {
  const [candidates = 'json,validate,ajv,zod', sizes = '100B,2kB', starts = '5', seconds = '2'] = process.argv.slice(2);
  const names = candidates.split(',');
  const file = path.join(os.tmpdir(), `json-express-${process.pid}.http`);
  console.log(`## express: node ${process.versions.node}, 50 connections, ${starts} starts of ${seconds} s, median (min–max)`);
  let port = 10000 + (process.pid % 20000);
  for (const size of sizes.split(',')) {
    const text = body(size);
    fs.writeFileSync(file, `POST / HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
    const runs = Object.fromEntries(names.map((name) => [name, []]));
    for (let r = 0; r < Number(starts); r++) {
      for (const name of r % 2 ? names.slice().reverse() : names) runs[name].push(await measure(name, port++, file, Number(seconds)));
    }
    const column = (name, of, digits) => {
      const values = runs[name].map(of).sort((a, b) => a - b), show = (v) => v.toFixed(digits).replace(/\B(?=(\d{3})+$)/g, digits ? '' : ',');
      return { median: values[values.length >> 1], text: `${show(values[values.length >> 1])} (${show(values[0])}–${show(values[values.length - 1])})` };
    };
    for (const name of names) {
      const rate = column(name, (x) => x.responses / x.seconds, 0);
      const cpu = column(name, (x) => ((x.serverUserSeconds + x.serverSystemSeconds) * 1e6) / x.responses, 2);
      const instructions = column(name, (x) => x.serverInstructions / x.responses, 0);
      console.log(`| ${size} (${Buffer.byteLength(text)} B) | ${name} | ${rate.text} req/s | ${cpu.text} µs of cpu | ${instructions.text} instructions |`);
    }
  }
  fs.rmSync(file, { force: true });
}

if (process.argv[2] === 'server') serve(process.argv[3], process.argv[4], Number(process.argv[5]));
else main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
