'use strict';

// What a form with files costs a server: express.multipart() and uWS.readForm() beside multer 2.5.0, busboy 1.6.0 and
// uWS.getParts(). For benchmark/optimizations/multipart.md.
//
//   node benchmark/multipart.js [scenarios] [subjects] [rounds]     CPU and instructions per request
//   node benchmark/multipart.js upload [subjects] [GiB] [folder]    one upload to the disk, heap limited to 256 MB
//   node benchmark/multipart.js slow [subjects]                     how long others wait beside an upload to a slow file
//
// Lists are separated by commas, "all" is each of them. Every round starts each subject anew, in an order that turns, in
// a process of its own pinned to BENCH_SERVER_CPU; the load is the generator of benchmark/express (built by its run.js) on
// BENCH_CLIENT_CPU, keep-alive connections with one request in flight. Medians are printed, with min–max. A line of JSON
// per measurement is added to the file $OUT. multer, busboy and Express are those of tests/express/node_modules;
// $TARGET is the main file of this package (default: dist/index.js).

const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TARGET = path.resolve(process.env.TARGET || path.join(ROOT, 'dist', 'index.js'));
const GENERATOR = path.join(__dirname, 'express', 'build', 'load');
const HOST = '127.0.0.1';
const BOUNDARY = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
const installed = Module.createRequire(path.join(ROOT, 'tests', 'express', 'package.json'));

const text = (name, value) => [`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`];
const file = (size) => [`--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"; filename="f.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`, crypto.randomBytes(size), '\r\n'];
const form = (...parts) => Buffer.concat([...parts.flat(), `--${BOUNDARY}--\r\n`].map((part) => Buffer.from(part)));

const SCENARIOS = {
  form: { what: '5 text fields', connections: 32, fields: 5, size: 0, body: () => form(text('name', 'Ada Lovelace'), text('email', 'ada@example.org'), text('age', '36'), text('note', 'x'.repeat(120)), text('ok', 'true')) },
  file: { what: 'a file of 100 kB and 2 text fields, to memory', connections: 16, fields: 2, size: 100000, body: () => form(text('a', '1'), text('b', '2'), file(100000)) },
  disk: { what: 'a file of 8 MB, to a file system in memory', connections: 4, fields: 0, size: 8 << 20, body: () => form(file(8 << 20)) },
  stream: { what: 'a file of 8 MB, to an engine that reads file.stream (raw: to a function)', connections: 4, fields: 0, size: 8 << 20, body: () => form(file(8 << 20)) },
  // (these two for the subjects that are middleware)
  behind: { what: '5 text fields, behind a middleware that awaits', connections: 32, fields: 5, size: 0, body: () => SCENARIOS.form.body() },
  behindfile: { what: 'a file of 10 kB and 2 text fields, to memory, behind a middleware that awaits', connections: 16, fields: 2, size: 10000, body: () => form(text('a', '1'), text('b', '2'), file(10000)) },
};

// ---- the servers ----

// An application that uses multer, or what has its interface
function middleware(express, multer) {
  return (folder) => {
    const app = express();
    const counting = {
      _handleFile(req, file, callback) {
        let size = 0;
        file.stream.on('data', (piece) => (size += piece.length));
        file.stream.on('end', () => callback(null, { size }));
      },
      _removeFile: (req, file, callback) => callback(null),
    };
    const answer = (req, res) => res.json({ fields: Object.keys(req.body).length, size: req.file === undefined ? 0 : req.file.size });
    const named = (req, file, callback) => callback(null, 'upload');
    app.get('/ping', (req, res) => res.end('pong'));
    app.post('/form', multer().none(), answer);
    // as a rate limiter, or what looks up who asks: next() comes in a microtask
    const awaiting = async (req, res, next) => {
      await null;
      next();
    };
    app.post('/behind', awaiting, multer().none(), answer);
    app.post('/behindfile', awaiting, multer({ storage: multer.memoryStorage() }).single('f'), answer);
    app.post('/file', multer({ storage: multer.memoryStorage() }).single('f'), answer);
    app.post('/disk', multer({ dest: folder }).single('f'), (req, res) => {
      fs.unlinkSync(req.file.path);
      answer(req, res);
    });
    app.post('/stream', multer({ storage: counting }).single('f'), answer);
    app.post('/upload', multer({ storage: multer.diskStorage({ destination: folder, filename: named }) }).single('f'), answer);
    const server = app.listen(0, HOST, () => console.log(server.address().port));
  };
}

// An application on the raw API: take(res, contentType, { onFile, done }) reads the form. onFile() returns a path, or a
// function that gets the pieces
function raw(uWS, take) {
  return (folder) => {
    const app = uWS.App();
    const post = (route, onFile, stored) => {
      app.post(route, (res, req) => {
        take(res, req.getHeader('content-type'), onFile, (fields, size) => {
          if (stored !== undefined) stored();
          res.cork(() => res.writeHeader('content-type', 'application/json; charset=utf-8').end(JSON.stringify({ fields, size })));
        });
      });
    };
    let files = 0;
    app.get('/ping', (res) => res.end('pong'));
    post('/form', () => undefined);
    post('/file', () => {
      const pieces = [];
      return (piece, isLast) => {
        pieces.push(piece);
        if (isLast) Buffer.concat(pieces);
      };
    });
    post('/stream', () => () => {});
    post('/upload', () => path.join(folder, 'upload'));
    app.post('/disk', (res, req) => {
      const name = path.join(folder, String(files++));
      take(res, req.getHeader('content-type'), () => name, (fields, size) => {
        fs.unlinkSync(name);
        res.cork(() => res.writeHeader('content-type', 'application/json; charset=utf-8').end(JSON.stringify({ fields, size })));
      });
    });
    app.listen(HOST, 0, (token) => console.log(uWS.us_socket_local_port(token)));
  };
}

const withReadForm = (uWS) => (res, contentType, file, done) => {
  let fields = 0;
  uWS.readForm(res, contentType, { field: () => fields++, file }, (error, files) => {
    if (error) throw error;
    done(fields, files.length === 0 ? 0 : files[0].size);
  });
};

// busboy on the raw API: each piece copied, as its memory is only valid in the call, and reading paused while busboy or
// the file is behind
const withBusboy = () => {
  const busboy = installed('busboy');
  return (res, contentType, file, done) => {
    const parser = busboy({ headers: { 'content-type': contentType } });
    let isAborted = false;
    let isPaused = false;
    let fields = 0;
    let size = 0;
    let open = 1;
    const close = () => {
      if (--open === 0 && !isAborted) done(fields, size);
    };
    res.onAborted(() => {
      isAborted = true;
      parser.destroy();
    });
    parser.on('field', () => fields++);
    parser.on('file', (name, stream) => {
      const taker = file();
      open++;
      stream.on('data', (piece) => (size += piece.length));
      if (typeof taker === 'string') {
        stream.pipe(fs.createWriteStream(taker)).on('finish', close);
      } else {
        stream.on('data', (piece) => taker(piece, false));
        stream.on('end', () => {
          taker(Buffer.alloc(0), true);
          close();
        });
      }
    });
    parser.on('drain', () => {
      if (isPaused && !isAborted) res.resume();
      isPaused = false;
    });
    parser.on('close', close);
    res.onData((chunk, isLast) => {
      const hasRoom = parser.write(Buffer.from(new Uint8Array(chunk)));
      if (isLast) {
        parser.end();
      } else if (!hasRoom && !isPaused) {
        isPaused = true;
        res.pause();
      }
    });
  };
};

// What there was: the whole body, then uWS.getParts(). Nothing for a file larger than the memory
const withGetParts = (uWS) => (res, contentType, file, done) => {
  res.onAborted(() => {});
  res.collectBody(64 << 20, (body) => {
    let fields = 0;
    let size = 0;
    for (const part of uWS.getParts(body, contentType)) {
      if (part.filename === undefined) {
        Buffer.from(part.data).toString();
        fields++;
      } else {
        size += part.data.byteLength;
        const taker = file();
        if (typeof taker === 'string') fs.writeFileSync(taker, Buffer.from(part.data));
        else taker(Buffer.from(part.data), true);
      }
    }
    done(fields, size);
  });
};

// busboy with what keeps it slow on forms of fields taken out (see multipart.md): its objects without a prototype come
// from a constructor, so that V8 does not cache a new name for each request
function untrap() {
  const { _compile } = Module.prototype;
  Module.prototype._compile = function (source, file, ...rest) {
    if (file.includes(`${path.sep}busboy${path.sep}lib`)) {
      source = `'use strict'; function Bare() {} Bare.prototype = Object.create(null); ${source.replaceAll('Object.create(null)', 'new Bare()')}`;
    }
    return _compile.call(this, source, file, ...rest);
  };
}

const layer = () => require(TARGET);
const SUBJECTS = {
  'express+multer': () => middleware(installed('express'), installed('multer')),
  'express+multer*': () => (untrap(), middleware(installed('express'), installed('multer'))),
  multer: () => middleware(layer(), installed('multer')),
  'multer*': () => (untrap(), middleware(layer(), installed('multer'))),
  // (beside src/ there is no addon: the parser in JavaScript)
  'multipart-js': () => middleware(layer(), require('../src/express/lib/multipart.js')),
  multipart: () => middleware(layer(), layer().multipart),
  busboy: () => raw(layer(), withBusboy()),
  getParts: () => raw(layer(), withGetParts(layer())),
  readForm: () => raw(layer(), withReadForm(layer())),
};

const children = new Set();
process.on('exit', () => children.forEach((child) => child.kill('SIGKILL')));

async function start(subject, folder, { cpu = process.env.BENCH_SERVER_CPU, args = [] } = {}) {
  const command = [process.execPath, ...args, __filename, 'serve', subject, folder];
  if (cpu !== undefined) command.unshift('taskset', '-c', cpu);
  const child = spawn(command[0], command.slice(1), { env: { ...process.env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', (line) => resolve(Number(line)));
    child.once('exit', (code) => reject(new Error(`${subject} exited with ${code}`)));
  });
  const stop = () => new Promise((resolve) => {
    child.removeAllListeners('exit');
    child.once('exit', resolve);
    child.kill('SIGKILL');
    children.delete(child);
  });
  return { port, pid: child.pid, stop };
}

const headOf = (route, length) => ({ host: HOST, method: 'POST', path: route, headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`, 'Content-Length': length } });

function ask(options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let answer = '';
      res.on('data', (piece) => (answer += piece));
      res.on('end', () => (res.statusCode === 200 ? resolve(answer) : reject(new Error(`${res.statusCode} ${answer}`))));
    });
    req.on('error', reject);
    if (typeof body === 'function') body(req);
    else req.end(body);
  });
}

// ---- the tables ----

const sorted = (values) => [...values].sort((a, b) => a - b);
const quantile = (values, q) => sorted(values)[Math.min(values.length - 1, Math.floor(values.length * q))];
const digits = (value) => (value >= 1000 ? Math.round(value).toLocaleString('en-US') : value.toPrecision(3));
const spread = (values) => `${digits(quantile(values, 0.5))} (${digits(Math.min(...values))}–${digits(Math.max(...values))})`;
const line = (cells) => console.log(`| ${cells.join(' | ')} |`);

function table(head, rows) {
  line(head);
  line(head.map((_, i) => (i === 0 ? '---' : '---:')));
  rows.forEach(line);
}

const keep = (result) => process.env.OUT && fs.appendFileSync(process.env.OUT, `${JSON.stringify(result)}\n`);

// ---- CPU per request ----

function generate(port, pid, scenario, request) {
  const cpu = process.env.BENCH_CLIENT_CPU ?? '0';
  const args = [scenario.connections, HOST, port, request, 200, 1000, 2000, pid, cpu].map(String);
  return new Promise((resolve, reject) => {
    const child = spawn('taskset', ['-c', cpu, GENERATOR, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (piece) => (output += piece));
    child.on('exit', (code) => {
      const result = code === 0 ? JSON.parse(output.trim().split('\n').pop()) : null;
      if (result === null || result.errors || result.unexpectedStatus) reject(new Error(`the load failed: ${output}`));
      else resolve(result);
    });
  });
}

async function measure(names, subjects, rounds) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'multipart-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  for (const name of names) {
    const scenario = SCENARIOS[name];
    const body = scenario.body();
    const { path: route, headers } = headOf(`/${name}`, body.length);
    const request = path.join(folder, 'request');
    const lines = [`POST ${route} HTTP/1.1`, `Host: ${HOST}`, ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`)];
    fs.writeFileSync(request, Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`), body]));
    const results = new Map(subjects.map((subject) => [subject, []]));
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < subjects.length; i++) {
        const subject = subjects[(round + i) % subjects.length];
        const server = await start(subject, folder);
        const answer = await ask({ ...headOf(route, body.length), port: server.port }, body);
        if (answer !== JSON.stringify({ fields: scenario.fields, size: scenario.size })) throw new Error(`${subject}, ${name}: ${answer}`);
        const load = await generate(server.port, server.pid, scenario, request);
        await server.stop();
        const cpu = ((load.serverUserSeconds + load.serverSystemSeconds) / load.responses) * 1e6;
        const instructions = load.serverInstructions / load.responses;
        const result = { scenario: name, subject, round, cpu, instructions, rate: load.responses / load.seconds, busy: (load.serverUserSeconds + load.serverSystemSeconds) / load.seconds };
        results.get(subject).push(result);
        keep(result);
      }
    }
    console.log(`\n${name}: ${scenario.what}. Node ${process.versions.node}, ${rounds} rounds\n`);
    const of = (subject, key) => results.get(subject).map((result) => result[key]);
    table(['', 'server CPU, µs', 'instructions', 'requests/s', 'busy'], subjects.map((subject) => [subject, spread(of(subject, 'cpu')), digits(quantile(of(subject, 'instructions'), 0.5)), digits(quantile(of(subject, 'rate'), 0.5)), quantile(of(subject, 'busy'), 0.5).toFixed(2)]));
  }
}

// ---- one large upload ----

// Sends a file of that size, each 4 MiB of which are different, and returns its SHA-256
function sendFile(req, size, hash) {
  const block = crypto.randomBytes(4 << 20);
  const [head, , tail] = file(0);
  let sent = 0;
  req.write(head);
  (function next() {
    while (sent < size) {
      block.writeUInt32LE(sent / block.length, 0);
      const piece = Buffer.from(block.subarray(0, Math.min(block.length, size - sent)));
      hash?.update(piece);
      sent += piece.length;
      if (!req.write(piece)) return req.once('drain', next);
    }
    req.end(`${tail}--${BOUNDARY}--\r\n`);
  })();
}

const lengthOf = (size) => file(0).join('').length + size + `--${BOUNDARY}--\r\n`.length;

async function hashOf(name) {
  const hash = crypto.createHash('sha256');
  for await (const piece of fs.createReadStream(name, { highWaterMark: 4 << 20 })) hash.update(piece);
  return hash.digest('hex');
}

const statusOf = (pid, key) => Number(new RegExp(`${key}:\\s*(\\d+)`).exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024;

function cpuOf(pid) {
  const [user, system] = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ').slice(11, 13).map(Number);
  return (user + system) / 100;
}

async function upload(subjects, size, parent) {
  const folder = fs.mkdtempSync(path.join(parent, 'multipart-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  const rows = [];
  for (const subject of subjects) {
    const server = await start(subject, folder, { args: ['--max-old-space-size=256'] });
    const idle = statusOf(server.pid, 'VmHWM');
    const hash = crypto.createHash('sha256');
    const before = performance.now();
    const answer = await ask({ ...headOf('/upload', lengthOf(size)), port: server.port }, (req) => sendFile(req, size, hash)).catch((error) => error.message);
    const seconds = (performance.now() - before) / 1000;
    const peak = statusOf(server.pid, 'VmHWM');
    const cpu = cpuOf(server.pid);
    await server.stop();
    const name = path.join(folder, 'upload');
    const isWhole = answer === JSON.stringify({ fields: 0, size }) && (await hashOf(name)) === hash.digest('hex');
    fs.rmSync(name, { force: true });
    rows.push([subject, isWhole ? 'equal' : `DIFFERENT: ${answer}`, digits(idle), digits(peak), digits((cpu * 1e6) / (size / (1 << 20))), digits(seconds)]);
    keep({ scenario: 'upload', subject, size, isWhole, idle, peak, cpu, seconds });
  }
  console.log(`\nOne upload of ${size / 2 ** 30} GiB. Node ${process.versions.node}, --max-old-space-size=256\n`);
  table(['', 'SHA-256', 'resident at the start, MB', 'at most, MB', 'server CPU per MiB, µs', 'seconds'], rows);
}

// ---- others beside a slow file ----

// Reads the FIFO at that rate: what it holds, every 10 ms
const RATE = 65536 * 100;
const SLOW_SECONDS = 6;
const READER = `const fs = require('fs');
const fd = fs.openSync(process.argv[1], 'r');
const buffer = Buffer.alloc(65536);
setInterval(() => { if (fs.readSync(fd, buffer) === 0) process.exit(0); }, 10);`;

async function ping(port, seconds) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const times = [];
  for (const start = performance.now(); performance.now() - start < seconds * 1000;) {
    const before = performance.now();
    await ask({ host: HOST, port, path: '/ping', agent });
    times.push(performance.now() - before);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  agent.destroy();
  return times;
}

// (the upload comes from another process, so that it does not hold up the small requests where they are made)
function sendFrom(port, size) {
  const child = spawn(process.execPath, [__filename, 'send', port, size].map(String), { stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  return new Promise((resolve) => {
    let answer = '';
    child.stdout.on('data', (piece) => (answer += piece));
    child.on('close', () => resolve(answer));
  });
}

async function slow(subjects) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'multipart-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  const fifo = path.join(folder, 'upload');
  const rows = [];
  for (const subject of subjects) {
    execFileSync('mkfifo', [fifo]);
    const server = await start(subject, folder);
    await ping(server.port, 1);
    const idle = await ping(server.port, 2);
    const reader = spawn(process.execPath, ['-e', READER, fifo], { stdio: 'inherit' });
    const size = RATE * (SLOW_SECONDS + 1);
    const before = performance.now();
    const uploaded = sendFrom(server.port, size).then((answer) => [answer, performance.now() - before]);
    await ping(server.port, 0.5);
    const beside = await ping(server.port, SLOW_SECONDS - 1);
    const [answer, time] = await uploaded;
    const peak = statusOf(server.pid, 'VmHWM');
    reader.kill();
    await server.stop();
    fs.unlinkSync(fifo);
    if (answer !== JSON.stringify({ fields: 0, size })) throw new Error(`${subject}: ${answer}`);
    const of = (times) => [0.5, 0.99, 1].map((q) => quantile(times, q).toFixed(2)).join(' / ');
    rows.push([subject, of(idle), of(beside), digits(time / 1000), digits(peak)]);
    keep({ scenario: 'slow', subject, idle, beside, time, peak });
  }
  console.log(`\nSmall requests beside an upload of ${((RATE * (SLOW_SECONDS + 1)) / 1e6).toFixed(0)} MB into a FIFO read at ${(RATE / 1e6).toFixed(1)} MB/s. Node ${process.versions.node}\n`);
  table(['', 'idle server, ms: median / 99 % / longest', 'beside the upload', 'the upload, s', 'resident at most, MB'], rows);
}

// ---- which of them ----

(async () => {
  const [mode, ...args] = process.argv.slice(2);
  const list = (argument, all) => (argument === undefined || argument === 'all' ? Object.keys(all) : argument.split(','));
  const isStored = { ...SUBJECTS };
  delete isStored.getParts;
  if (mode === 'serve') return SUBJECTS[args[0]]()(args[1]);
  if (mode === 'send') return process.stdout.write(await ask({ ...headOf('/upload', lengthOf(Number(args[1]))), port: args[0] }, (req) => sendFile(req, Number(args[1]))));
  if (mode === 'upload') return upload(list(args[0], isStored), Number(args[1] ?? 4) * 2 ** 30, args[2] ?? os.tmpdir());
  if (mode === 'slow') return slow(list(args[0], isStored));
  return measure(list(mode, SCENARIOS), list(args[0], SUBJECTS), Number(args[1] ?? 7));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
