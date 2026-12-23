'use strict';

// The Express benchmark: what the Express layer of this package costs on top of uWS, scenario by scenario, beside
// Express on node:http, ultimate-express and hyper-express on the same uWS. See README.md for how to run it and how
// to read what it prints.

const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const data = require('./data');
const { scenarios, requestBytes } = require('./scenarios');
const profile = require('./profile');

const HERE = __dirname;
const ROOT = path.join(HERE, '..', '..');
const HOST = '127.0.0.1';
const SUBJECTS = ['uws', 'uws-express', 'express', 'ultimate-express', 'hyper-express'];
// the subjects that run on Bun too, where uWS is src/bun.js
const BUN_SUBJECTS = ['uws', 'uws-express'];
const GENERATOR = path.join(HERE, 'build', 'load');
const USOCKETS = path.join(ROOT, 'uWebSockets', 'uSockets', 'src');
// what one call of $BENCHSLOT may take: the wrapper this was written for gives a call 8 minutes
const PIECE_BUDGET_S = 420;
const PROFILE_INTERVAL_US = 100;
const HEAP_INTERVAL_B = 8192;

const USAGE = `usage: node run.js [mode] [options]
modes:
  (none)                      measure: one scenario per call of $BENCHSLOT, results kept in --out, then the tables
  --check                     send each scenario's request to every subject, compare the answers with Express's
  --tables                    print the tables of what --out holds, measure nothing
  --generator-check           the load of the fastest subject from one and from two generator threads
  --profile <subjects> <scenarios>
                              profile the server under load: subjects and scenarios are comma lists or "all"
options:
  --engine <node|bun|path>    the runtime of the servers (default: this node)
  --target <file>             what express resolves to for uws-express, and uWebSockets.js for every subject
                              (default: dist/index.js of this checkout)
  --subjects <list>           ${SUBJECTS.join(', ')} (default: all of them; on Bun ${BUN_SUBJECTS.join(', ')})
  --scenarios <list>          (default: all) ${scenarios.map((s) => s.name).join(', ')}
  --rounds <n>                rounds per scenario, subjects interleaved within each (default 7)
  --warmup <s> --window <s>   load before and during each measured window (default 1 and 3)
  --connections <n>           keep-alive connections, one request in flight on each (default 100)
  --out <dir>                 where results go (default results/ here)
  --restart-each-round        restart and warm all servers each round (separate results directory)
  --fresh                     measure again what --out already holds`;

function options(argv) {
  const o = {
    mode: 'bench',
    engine: process.execPath,
    target: path.join(ROOT, 'dist', 'index.js'),
    subjects: null,
    scenarios: null,
    rounds: 7,
    warmup: 1,
    window: 3,
    connections: 100,
    out: path.join(HERE, 'results'),
    fresh: false,
    piece: null,
  };
  const list = (value) => (value === 'all' ? null : value.split(','));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--check') o.mode = 'check';
    else if (arg === '--tables') o.mode = 'tables';
    else if (arg === '--generator-check') o.mode = 'generator-check';
    else if (arg === '--profile') {
      o.mode = 'profile';
      o.subjects = list(next());
      o.scenarios = list(next());
    } else if (arg === '--piece') o.piece = next();
    else if (arg === '--engine') o.engine = next();
    else if (arg === '--target') o.target = path.resolve(next());
    else if (arg === '--subjects') o.subjects = list(next());
    else if (arg === '--scenarios') o.scenarios = list(next());
    else if (arg === '--rounds') o.rounds = Number(next());
    else if (arg === '--warmup') o.warmup = Number(next());
    else if (arg === '--window') o.window = Number(next());
    else if (arg === '--connections') o.connections = Number(next());
    else if (arg === '--out') o.out = path.resolve(next());
    else if (arg === '--restart-each-round') o.restart = true;
    else if (arg === '--fresh') o.fresh = true;
    else fail(`unknown argument ${arg}\n\n${USAGE}`);
  }
  if (o.engine === 'node') o.engine = process.execPath;
  if (o.engine === 'bun') o.engine = which('bun');
  o.engineName = execFileSync(o.engine, ['-p', "process.versions.bun ? 'bun-' + process.versions.bun : 'node-' + process.versions.node"], { encoding: 'utf8' }).trim();
  o.isBun = o.engineName.startsWith('bun');
  o.subjects ??= o.isBun ? BUN_SUBJECTS : SUBJECTS;
  for (const subject of o.subjects) if (!SUBJECTS.includes(subject)) fail(`no subject ${subject}`);
  o.scenarios = o.scenarios ? o.scenarios.map((name) => scenarios.find((s) => s.name === name) ?? fail(`no scenario ${name}`)) : scenarios;
  if (o.restart && (o.mode === 'profile' || o.mode === 'check')) fail('--restart-each-round requires a timing run or --tables');
  o.dir = path.join(o.out, o.engineName);
  if (o.restart) o.dir = path.join(o.dir, 'restart-each-round');
  return o;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function which(command) {
  return execFileSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).trim() || fail(`${command} is not on PATH`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// ---- the pieces every mode is made of ----

function buildGenerator() {
  const source = path.join(HERE, 'load.c');
  if (fs.existsSync(GENERATOR) && fs.statSync(GENERATOR).mtimeMs > fs.statSync(source).mtimeMs) return;
  fs.mkdirSync(path.dirname(GENERATOR), { recursive: true });
  const sources = ['', 'eventing', 'crypto'].flatMap((dir) =>
    fs.readdirSync(path.join(USOCKETS, dir)).filter((f) => f.endsWith('.c')).map((f) => path.join(USOCKETS, dir, f)),
  );
  execFileSync('cc', ['-O2', '-DLIBUS_NO_SSL', `-I${USOCKETS}`, ...sources, source, '-lpthread', '-o', GENERATOR], { stdio: 'inherit' });
}

// the hyperthread sibling of a cpu, where the second thread of the generator runs
function sibling(cpu) {
  const list = fs.readFileSync(`/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`, 'utf8').trim();
  const cpus = list.split(',').flatMap((part) => {
    const [from, to = from] = part.split('-').map(Number);
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
  return cpus.find((other) => other !== cpu);
}

// the cpus of a measurement: the ones $BENCHSLOT handed over, or the first two this process may use
function cpus() {
  let server = process.env.BENCH_SERVER_CPU;
  let client = process.env.BENCH_CLIENT_CPU;
  if (server === undefined || client === undefined) {
    const allowed = execFileSync('taskset', ['-cp', String(process.pid)], { encoding: 'utf8' }).split(':')[1].trim();
    [server, client] = allowed.split(',').flatMap((part) => {
      const [from, to = from] = part.split('-').map(Number);
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    });
    console.error(`BENCH_SERVER_CPU and BENCH_CLIENT_CPU are not set: server on cpu ${server}, generator on cpu ${client}`);
  }
  const clientSibling = sibling(Number(client));
  return { server: String(server), client: clientSibling === undefined ? [String(client)] : [String(client), String(clientSibling)] };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().listen(0, HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

const children = new Set();
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
});

// one subject serving one scenario, pinned to a cpu when one is given
async function startServer(o, subject, scenario, { cpu, control = false } = {}) {
  const port = await freePort();
  const args = [path.join(HERE, 'server.js'), subject, scenario.name, String(port), o.target];
  const [command, argv] = cpu === undefined ? [o.engine, args] : ['taskset', ['-c', cpu, o.engine, ...args]];
  const child = spawn(command, argv, {
    env: { ...process.env, NODE_ENV: 'production', BENCH_CONTROL: control ? '1' : '' },
    stdio: [control ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stderr.on('data', (chunk) => (output += chunk));
  const lines = [];
  const waiting = [];
  let rest = '';
  child.stdout.on('data', (chunk) => {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const line of parts) {
      if (waiting.length) waiting.shift()(line);
      else lines.push(line);
    }
  });
  const nextLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => waiting.push(resolve)));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(`${subject} exited (${signal ?? code}): ${output.trim()}`)));
  const ready = await Promise.race([nextLine(), exited.then((why) => Promise.reject(new Error(why))), sleep(30000).then(() => 'timeout')]);
  if (ready !== 'listening') {
    child.kill('SIGKILL');
    throw new Error(`${subject} did not start: ${ready} ${output.trim()}`);
  }
  return {
    subject,
    port,
    pid: child.pid,
    // a command of the profile mode (see server.js), answered with one line of JSON
    async command(line) {
      child.stdin.write(line + '\n');
      const answer = JSON.parse(await nextLine());
      if (!answer.ok) throw new Error(`${subject}: ${line}: ${answer.error}`);
      return answer.result;
    },
    stop() {
      child.kill('SIGKILL');
      children.delete(child);
      return exited;
    },
  };
}

const connectionsOf = (o, scenario) => Math.min(o.connections, scenario.connections ?? o.connections);

function requestFile(o, scenario) {
  fs.mkdirSync(o.dir, { recursive: true });
  const file = path.join(o.dir, `${scenario.name}.http`);
  fs.writeFileSync(file, requestBytes(scenario));
  return file;
}

// one run of the generator on a server: the warm-up, then the measured window; onWindow is called when the
// window starts
function load(o, server, scenario, { file, client, warmup = o.warmup, window = o.window, onWindow }) {
  return new Promise((resolve, reject) => {
    const args = [connectionsOf(o, scenario), HOST, server.port, file, scenario.status, Math.round(warmup * 1000), Math.round(window * 1000), server.pid, client.join(',')].map(String);
    const child = spawn('taskset', ['-c', client.join(','), GENERATOR, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let output = '';
    let errors = '';
    let started = Promise.resolve();
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (onWindow && output.startsWith('window\n')) {
        started = onWindow();
        onWindow = null;
      }
    });
    child.stderr.on('data', (chunk) => (errors += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), (warmup + window + 30) * 1000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      children.delete(child);
      const last = output.trim().split('\n').pop();
      if (code !== 0 || !last?.startsWith('{')) {
        reject(new Error(`load on ${server.subject} failed (${code}): ${errors.trim()}`));
        return;
      }
      const result = JSON.parse(last);
      if (result.unexpectedStatus || result.errors) {
        reject(new Error(`${server.subject}: ${result.unexpectedStatus} answers with another status than ${scenario.status}, ${result.errors} connections closed`));
        return;
      }
      started.then(() => resolve(result), reject);
    });
  });
}

// what a server answers to the request of a scenario, sent twice on one connection
function fetchTwice(port, bytes) {
  return new Promise((resolve, reject) => {
    const answers = [];
    let buffer = Buffer.alloc(0);
    const socket = net.connect(port, HOST, () => socket.write(bytes));
    const timer = setTimeout(() => socket.destroy(new Error('no complete answer within 10 s')), 10000);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let parsed; (parsed = parseResponse(buffer)); ) {
        answers.push(parsed.response);
        buffer = buffer.subarray(parsed.length);
        if (answers.length === 2) {
          clearTimeout(timer);
          socket.destroy();
          resolve(answers);
          return;
        }
        socket.write(bytes);
      }
    });
    socket.on('error', (err) => reject(err));
    socket.on('close', () => reject(new Error(`the connection closed after ${answers.length} answers`)));
  });
}

function parseResponse(buffer) {
  const end = buffer.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const [statusLine, ...lines] = buffer.toString('latin1', 0, end).split('\r\n');
  const status = Number(statusLine.split(' ')[1]);
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    (headers[line.slice(0, colon).trim().toLowerCase()] ??= []).push(line.slice(colon + 1).trim());
  }
  const at = end + 4;
  const response = (body, length, chunked = false) => ({ response: { status, headers, body, chunked }, length });
  if (status === 204 || status === 304) return response(Buffer.alloc(0), at);
  if (headers['transfer-encoding']?.join().includes('chunked')) {
    const parts = [];
    for (let from = at; ; ) {
      const eol = buffer.indexOf('\r\n', from);
      if (eol < 0) return null;
      const size = parseInt(buffer.toString('latin1', from, eol), 16);
      if (size === 0) return buffer.length < eol + 4 ? null : response(Buffer.concat(parts), eol + 4, true);
      if (buffer.length < eol + 2 + size + 2) return null;
      parts.push(buffer.subarray(eol + 2, eol + 2 + size));
      from = eol + 2 + size + 2;
    }
  }
  const length = Number(headers['content-length']?.[0]);
  if (!Number.isInteger(length)) throw new Error(`an answer of status ${status} without Content-Length or chunks`);
  return buffer.length < at + length ? null : response(buffer.subarray(at, at + length), at + length);
}

// which files the target is made of, hashed, so that results say what they were measured on
function targetHash(o) {
  const files = [o.target];
  const layer = path.join(path.dirname(o.target), 'express');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else files.push(path.join(dir, entry.name));
    }
  };
  if (fs.existsSync(layer)) walk(layer);
  const hash = crypto.createHash('sha1');
  for (const file of files) hash.update(file.slice(path.dirname(o.target).length)).update(fs.readFileSync(file));
  return hash.digest('hex').slice(0, 12);
}

// ---- --check ----

async function check(o) {
  data.writeStaticFile();
  let differences = 0;
  for (const scenario of o.scenarios) {
    const answers = {};
    for (const subject of o.subjects) {
      let server;
      try {
        server = await startServer(o, subject, scenario);
        const [first, second] = await fetchTwice(server.port, requestBytes(scenario));
        if (first.status !== second.status || !first.body.equals(second.body)) throw new Error('the second answer on the connection differs from the first');
        answers[subject] = first;
      } catch (err) {
        answers[subject] = { error: err.message };
      } finally {
        await server?.stop();
      }
    }
    const reference = o.subjects.includes('express') ? 'express' : o.subjects[0];
    const expected = answers[reference];
    const verdicts = o.subjects.map((subject) => {
      const answer = answers[subject];
      if (answer.error) return `${subject}: FAILED ${answer.error}`;
      const wrong = [];
      if (answer.status !== scenario.status) wrong.push(`status ${answer.status}, the scenario expects ${scenario.status}`);
      if (!expected.error && subject !== reference) {
        if (answer.status !== expected.status) wrong.push(`status ${answer.status} where ${reference} has ${expected.status}`);
        for (const name of scenario.compare) {
          const mine = answer.headers[name]?.join(', ');
          const theirs = expected.headers[name]?.join(', ');
          if (mine !== theirs) wrong.push(`${name}: ${JSON.stringify(mine)} where ${reference} has ${JSON.stringify(theirs)}`);
        }
        if (!answer.body.equals(expected.body)) wrong.push(`body of ${answer.body.length} bytes differs from the ${expected.body.length} of ${reference}`);
      }
      if (wrong.length) differences++;
      const shape = `${answer.status}, ${answer.body.length} B${answer.chunked ? ' chunked' : ''}`;
      return wrong.length ? `${subject}: DIFFERENT (${shape}) ${wrong.join('; ')}` : `${subject}: same (${shape})`;
    });
    console.log(`${scenario.name}\n  ${verdicts.join('\n  ')}`);
  }
  console.log(differences ? `${differences} answers differ` : 'every answer is the same');
  return differences ? 1 : 0;
}

// ---- measurement ----

// how long a piece takes: the servers start, the warm-up of each, the rounds
function pieceSeconds(o, arms) {
  return 10 + arms.length * (3 * (o.restart ? o.rounds : 1) + o.rounds * (o.warmup + o.window + 0.5));
}

// one scenario, inside one call of $BENCHSLOT: every arm of it interleaved within each round, the order turning by one
// from a round to the next. An arm is a subject, loaded from one or from two generator threads
async function piece(o, scenario, arms, file) {
  const layout = cpus();
  execFileSync('taskset', ['-a', '-cp', layout.client.join(','), String(process.pid)], { stdio: 'ignore' });
  data.writeStaticFile();
  const request = requestFile(o, scenario);
  const servers = {};
  try {
    const client = (arm) => layout.client.slice(0, arm.threads);
    const subjects = new Set(arms.map((arm) => arm.subject));
    const runs = [];
    for (let round = 0; round < o.rounds; round++) {
      if (round === 0 || o.restart) {
        for (const subject of subjects) {
          if (servers[subject]) await servers[subject].stop();
          servers[subject] = await startServer(o, subject, scenario, { cpu: layout.server });
        }
        for (const arm of arms) await load(o, servers[arm.subject], scenario, { file: request, client: client(arm), warmup: 2, window: 1 });
      }
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(round + i) % arms.length];
        const result = await load(o, servers[arm.subject], scenario, { file: request, client: client(arm) });
        runs.push({ arm: arm.name, round, ...result });
        process.stdout.write('.');
      }
    }
    process.stdout.write('\n');
    const result = {
      scenario: scenario.name,
      engine: o.engineName,
      target: o.target,
      targetHash: targetHash(o),
      date: new Date().toISOString(),
      connections: connectionsOf(o, scenario),
      warmup: o.warmup,
      window: o.window,
      rounds: o.rounds,
      restartEachRound: !!o.restart,
      cpus: layout,
      arms,
      runs,
    };
    fs.writeFileSync(file + '.tmp', JSON.stringify(result, null, 1));
    fs.renameSync(file + '.tmp', file);
  } finally {
    for (const server of Object.values(servers)) await server.stop();
  }
}

// runs the pieces that --out does not hold yet, each in a call of its own to $BENCHSLOT when it is set
function runPieces(o, pieces) {
  for (const { name, file, args } of pieces) {
    if (!o.fresh && fs.existsSync(file)) {
      console.log(`${name}: measured already (${path.relative(process.cwd(), file)})`);
      continue;
    }
    console.log(`${name}: measuring`);
    const command = [process.execPath, __filename, ...args];
    const slot = process.env.BENCHSLOT;
    try {
      execFileSync(slot ?? command[0], slot ? command : command.slice(1), { stdio: 'inherit' });
    } catch (err) {
      console.log(`${name}: failed (${err.status ?? err.signal}), run again to measure what is missing`);
    }
  }
}

function forwarded(o) {
  const args = ['--engine', o.engine, '--target', o.target, '--subjects', o.subjects.join(','), '--rounds', o.rounds, '--warmup', o.warmup, '--window', o.window, '--connections', o.connections, '--out', o.out];
  if (o.restart) args.push('--restart-each-round');
  return args.map(String);
}

function benchArms(o) {
  return o.subjects.map((subject) => ({ name: subject, subject, threads: 2 }));
}

function generatorArms(o) {
  const subject = o.subjects[0];
  return [1, 2].map((threads) => ({ name: `${subject}, ${threads} generator thread${threads > 1 ? 's' : ''}`, subject, threads }));
}

async function bench(o, armsOf, prefix) {
  buildGenerator();
  const arms = armsOf(o);
  const seconds = pieceSeconds(o, arms);
  if (seconds > PIECE_BUDGET_S) fail(`a scenario would take about ${Math.round(seconds)} s, more than the ${PIECE_BUDGET_S} s one piece may: fewer rounds or subjects`);
  if (o.piece) {
    const scenario = o.scenarios.find((s) => s.name === o.piece);
    await piece(o, scenario, arms, path.join(o.dir, `${prefix}${scenario.name}.json`));
    return 0;
  }
  runPieces(o, o.scenarios.map((scenario) => ({
    name: `${prefix}${scenario.name}`,
    file: path.join(o.dir, `${prefix}${scenario.name}.json`),
    args: [...forwarded(o), ...(prefix ? ['--generator-check'] : []), '--scenarios', scenario.name, '--piece', scenario.name],
  })));
  printTables(o, prefix);
  return 0;
}

// ---- tables ----

const formatInteger = (n) => Math.round(n).toLocaleString('en-US');
const spread = (values, format) => `${format(median(values))} (${format(Math.min(...values))}–${format(Math.max(...values))})`;

function summarize(result) {
  const byArm = {};
  for (const run of result.runs) (byArm[run.arm] ??= []).push(run);
  return result.arms.map((arm) => {
    const runs = byArm[arm.name];
    const cpu = (run) => run.serverUserSeconds + run.serverSystemSeconds;
    return {
      arm: arm.name,
      subject: arm.subject,
      rate: runs.map((run) => run.responses / run.seconds),
      cpuPerRequest: runs.map((run) => (cpu(run) / run.responses) * 1e6),
      userPerRequest: runs.map((run) => (run.serverUserSeconds / run.responses) * 1e6),
      systemPerRequest: runs.map((run) => (run.serverSystemSeconds / run.responses) * 1e6),
      instructions: runs.map((run) => (run.serverInstructions < 0 ? NaN : run.serverInstructions / run.responses)),
      segments: runs.map((run) => run.tcpSegments / run.responses),
      serverBusy: runs.map((run) => cpu(run) / run.seconds),
      clientBusy: runs.map((run) => run.clientSeconds / run.seconds / run.clientThreads),
      bodyBytes: runs.map((run) => run.bodyBytes / run.responses),
    };
  });
}

function markdown(header, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map((_, i) => (i ? '---:' : '---'))), ...rows.map(line)].join('\n');
}

function printTables(o, prefix = '') {
  const results = o.scenarios
    .map((scenario) => path.join(o.dir, `${prefix}${scenario.name}.json`))
    .filter((file) => fs.existsSync(file))
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!results.length) {
    console.log(`nothing measured in ${o.dir}`);
    return;
  }
  const first = results[0];
  if (first.restartEachRound) console.log('Servers restarted and warmed before each round.');
  console.log(`\n${o.engineName}, ${first.connections} connections, ${first.rounds} rounds of ${first.warmup} s warm-up and ${first.window} s measured, ` +
    `server on cpu ${first.cpus.server}, generator on ${first.cpus.client.join(' and ')}, target ${first.target} (${first.targetHash})`);
  const summaries = {};
  for (const result of results) {
    const scenario = scenarios.find((s) => s.name === result.scenario);
    const rows = summarize(result);
    summaries[result.scenario] = rows;
    const floor = rows.find((row) => row.subject === 'uws');
    console.log(`\n### ${scenario.name}: ${scenario.what}\n`);
    console.log(markdown(
      ['subject', 'req/s', 'CPU µs/req', 'user + system', 'instructions/req', 'segments/resp', 'server busy', 'generator busy', prefix ? 'body B/resp' : 'CPU ×uws'],
      rows.map((row) => [
        row.arm,
        spread(row.rate, formatInteger),
        spread(row.cpuPerRequest, (n) => n.toFixed(2)),
        `${median(row.userPerRequest).toFixed(2)} + ${median(row.systemPerRequest).toFixed(2)}`,
        row.instructions.some(Number.isNaN) ? 'n/a' : spread(row.instructions, formatInteger),
        median(row.segments).toFixed(2),
        `${Math.round(median(row.serverBusy) * 100)}%`,
        `${Math.round(median(row.clientBusy) * 100)}%`,
        prefix ? formatInteger(median(row.bodyBytes)) : floor ? `${(median(row.cpuPerRequest) / median(floor.cpuPerRequest)).toFixed(2)}` : '',
      ]),
    ));
  }
  if (prefix) return;
  const overhead = [];
  for (const { scenario } of results) {
    const rows = summaries[scenario];
    const raw = rows.find((row) => row.subject === 'uws');
    if (!raw) continue;
    const cpu = median(raw.cpuPerRequest);
    const rate = median(raw.rate);
    const percent = (value, base) => base > 0 ? `${((value / base - 1) * 100).toFixed(2)}%` : 'n/a';
    for (const row of rows) {
      if (row === raw) continue;
      const cost = median(row.cpuPerRequest);
      overhead.push([scenario, row.subject, (cost - cpu).toFixed(2), percent(cost, cpu), percent(median(row.rate), rate)]);
    }
  }
  if (overhead.length) {
    console.log('\n### Overhead relative to raw uWS\n');
    console.log(markdown(['Scenario', 'Framework', 'Extra CPU µs/req', 'CPU overhead', 'Throughput change'], overhead));
  }
  // Subject subsets can omit raw uWS, and saved scenarios may have different subjects.
  const comparable = results.filter(({ scenario }) => summaries[scenario].some((row) => row.subject === 'uws'));
  if (!comparable.length) return;
  const others = o.subjects.filter((subject) => subject !== 'uws');
  console.log(`\n### Summary: CPU per request relative to uws (median of the rounds), and what uws-express adds\n`);
  console.log(markdown(
    ['scenario', 'uws µs/req', ...others, ...(others.includes('uws-express') ? ['uws-express adds µs/req (user + system)', 'instructions ×uws'] : [])],
    comparable.map((result) => {
      const rows = summaries[result.scenario];
      const of = (subject, key) => median(rows.find((row) => row.subject === subject)?.[key] ?? [NaN]);
      const floor = of('uws', 'cpuPerRequest');
      const instructions = of('uws-express', 'instructions') / of('uws', 'instructions');
      const added = (key) => (of('uws-express', key) - of('uws', key)).toFixed(2);
      const extra = [];
      if (others.includes('uws-express')) {
        if (Number.isNaN(of('uws-express', 'cpuPerRequest'))) extra.push('', '');
        else extra.push(
          `${added('cpuPerRequest')} (${added('userPerRequest')} + ${added('systemPerRequest')})`,
          Number.isFinite(instructions) ? `${instructions.toFixed(2)}×` : 'n/a',
        );
      }
      return [
        result.scenario,
        floor.toFixed(2),
        ...others.map((subject) => (Number.isNaN(of(subject, 'cpuPerRequest')) ? '' : `${(of(subject, 'cpuPerRequest') / floor).toFixed(2)}×`)),
        ...extra,
      ];
    }),
  ));
}

// ---- --profile ----

// the cpu time of a process so far by thread, user and system, in seconds, the threads of Node put in groups by
// their names
function threadSeconds(pid) {
  const ticks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  const groups = {};
  for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
    let stat, name;
    try {
      stat = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
      name = fs.readFileSync(`/proc/${pid}/task/${tid}/comm`, 'utf8').trim();
    } catch {
      continue; // a thread that ended
    }
    const [user, system] = stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(11, 13).map(Number);
    const group = Number(tid) === pid ? 'main' : /V8Worker|V8 DefaultWorke/.test(name) ? 'V8 workers' : name === 'libuv-worker' ? 'libuv threadpool' : 'other';
    groups[group] ??= [0, 0];
    groups[group][0] += user / ticks;
    groups[group][1] += system / ticks;
  }
  return groups;
}

// the main thread of a process on one cpu, its other threads on another
function pinThreads(pid, main, others) {
  for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
    try {
      execFileSync('taskset', ['-cp', Number(tid) === pid ? main : others, tid], { stdio: 'ignore' });
    } catch {
      // a thread that ended
    }
  }
}

// one scenario, every subject one after the other: a warm-up, then four windows of load, each with one thing
// switched on in the server for exactly its window: allocation and GC statistics, the CPU profiler, the sampling
// heap profiler, the counting of calls into the addon. While the CPU profiler runs, the threads of the server other
// than the main one (the profiler's sampling thread among them) are on the hyperthread sibling of the server's cpu:
// sharing the main thread's cpu, the sampler could only take a sample when the main thread waits, and the profile
// would be mostly (idle)
async function profilePiece(o, scenario, dir) {
  const layout = cpus();
  const serverSibling = String(sibling(Number(layout.server)) ?? layout.server);
  execFileSync('taskset', ['-a', '-cp', layout.client.join(','), String(process.pid)], { stdio: 'ignore' });
  data.writeStaticFile();
  const request = requestFile(o, scenario);
  fs.mkdirSync(dir, { recursive: true });
  const summary = { scenario: scenario.name, engine: o.engineName, target: o.target, targetHash: targetHash(o), date: new Date().toISOString(), connections: connectionsOf(o, scenario), subjects: {} };
  for (const subject of o.subjects) {
    const server = await startServer(o, subject, scenario, { cpu: layout.server, control: true });
    try {
      const run = async (window, start, stop) => {
        const result = await load(o, server, scenario, { file: request, client: layout.client, warmup: 0.5, window, onWindow: start && (() => server.command(start)) });
        return { load: result, result: stop && (await server.command(stop)) };
      };
      await run(3);
      let threadsBefore;
      const stats = await load(o, server, scenario, {
        file: request,
        client: layout.client,
        warmup: 0.5,
        window: 3,
        onWindow: () => {
          threadsBefore = threadSeconds(server.pid);
          return server.command('stats-start');
        },
      }).then(async (result) => {
        const threads = threadSeconds(server.pid);
        for (const [name, before] of Object.entries(threadsBefore)) if (threads[name]) threads[name] = threads[name].map((seconds, i) => seconds - before[i]);
        return { load: result, result: await server.command('stats-stop'), threads };
      });
      const cpuFile = path.join(dir, `${subject}.cpuprofile`);
      const cpu = await load(o, server, scenario, {
        file: request,
        client: layout.client,
        warmup: 0.5,
        window: 4,
        onWindow: async () => {
          await server.command(`cpu-start ${PROFILE_INTERVAL_US}`);
          pinThreads(server.pid, layout.server, serverSibling);
        },
      }).then(async (result) => ({ load: result, result: await server.command(`cpu-stop ${cpuFile}`) }));
      pinThreads(server.pid, layout.server, layout.server);
      const heapFile = path.join(dir, `${subject}.heapprofile`);
      const heap = await run(2, `heap-start ${HEAP_INTERVAL_B}`, `heap-stop ${heapFile}`);
      const counts = subject === 'express' ? null : await run(1, 'count-start', 'count-stop');
      summary.subjects[subject] = { stats, cpu: { load: cpu.load, file: path.basename(cpuFile) }, heap: { load: heap.load, file: path.basename(heapFile) }, counts };
    } finally {
      await server.stop();
    }
  }
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 1));
}

async function profileMode(o) {
  if (o.isBun) fail('the profile mode needs Node (node:inspector)');
  buildGenerator();
  const dirOf = (scenario) => path.join(o.dir, `profile-${scenario.name}`);
  if (o.piece) {
    const scenario = o.scenarios.find((s) => s.name === o.piece);
    await profilePiece(o, scenario, dirOf(scenario));
    return 0;
  }
  runPieces(o, o.scenarios.map((scenario) => ({
    name: `profile ${scenario.name}`,
    file: path.join(dirOf(scenario), 'summary.json'),
    args: [...forwarded(o), '--profile', o.subjects.join(','), scenario.name, '--piece', scenario.name],
  })));
  for (const scenario of o.scenarios) {
    const file = path.join(dirOf(scenario), 'summary.json');
    if (fs.existsSync(file)) profile.report(scenario, dirOf(scenario), JSON.parse(fs.readFileSync(file, 'utf8')), o);
  }
  return 0;
}

async function main() {
  const o = options(process.argv.slice(2));
  if (!fs.existsSync(o.target)) fail(`no target ${o.target}: build this package, or give --target`);
  if (o.subjects.includes('uws-express') && typeof require(o.target) !== 'function') {
    fail(`${o.target} does not export the Express function: leave out uws-express (--subjects), or give a --target that has the layer`);
  }
  if (o.mode === 'check') return check(o);
  if (o.mode === 'tables') return printTables(o), 0;
  if (o.mode === 'generator-check') return bench(o, generatorArms, 'generator-');
  if (o.mode === 'profile') return profileMode(o);
  return bench(o, benchArms, '');
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err.stack);
    process.exit(1);
  },
);
