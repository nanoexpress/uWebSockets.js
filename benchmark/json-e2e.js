'use strict';

// End-to-end benchmark of uWS.json: a uWS server that takes JSON POSTs, validated against a JSON Schema in several ways,
// loaded by pipelined keep-alive connections from this process. For benchmark/optimizations/json.md.
//
//   node benchmark/json-e2e.js [sizes] [seconds] [rounds]          e.g. node benchmark/json-e2e.js 1kB,16kB 2 5
//   bun benchmark/json-e2e.js 1kB 2 5
//
// The server is a child process, pinned with taskset to BENCH_SERVER_CPU when it is set; pin this process (the load)
// elsewhere, e.g. taskset -c $BENCH_CLIENT_CPU. The body is an array of records (as the array shape of
// benchmark/json.js), the same body in every request, and valid: each route answers 200 "ok". The routes:
//
//   /parse            JSON.parse(Buffer.from(body)), no validation
//   /value            uWS.json.parse(body), no validation
//   /parse-ajv        JSON.parse, then a validator compiled by Ajv (ownProperties)
//   /json-parse       uWS.json.compile's validator on the body, then JSON.parse
//   /json-value       the parse() of that validator: both in one pass
//   /json             uWS.json.compile's validator on the body only: what needs the verdict, not the value
//
// SHAPE=users: the records have formats and patterns (as the users shape of benchmark/json.js), their JSON Schema is
// the one Zod makes of a schema of its own, and there is one more route:
//
//   /parse-zod        JSON.parse, then safeParse of that Zod schema
//
// In each round each route is loaded for [seconds] after a warm-up of 0.5 s, in an order that alternates. Printed per
// route: requests per second (median, min–max) and, on Linux, from /proc, the cpu time of the server per request and
// how busy it was (medians): when the server is not near 100% busy, the load set the pace, and the cpu per request is
// what to read (/proc counts in ticks of 10 ms: over 2 s, within 1%).
// Ajv, ajv-formats and Zod are looked up from JSON_BENCH_MODULES=<a node_modules>; /parse-ajv is skipped without them.

const path = require('path');
const net = require('net');
const fs = require('fs');
const { spawn } = require('child_process');

const isBun = typeof Bun !== 'undefined';
const engine = isBun ? 'bun ' + Bun.version : 'node ' + process.versions.node;
const modules = process.env.JSON_BENCH_MODULES && path.resolve(process.env.JSON_BENCH_MODULES);
const load = (name) => {
  try {
    return require(require.resolve(name, { paths: [modules ? path.dirname(modules) : __dirname] }));
  } catch {
    return null;
  }
};

// ---------- the body and its schema ----------

let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
const int = (n) => Math.floor(rnd() * n);
const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
const word = () => words[int(12)];
const phrase = (n) => Array.from({ length: n }, word).join(' ');
const record = (id) => ({
  id, name: phrase(2), email: word() + id + '@example.com', active: rnd() < 0.5, score: Math.round(rnd() * 100000) / 100,
  tags: Array.from({ length: 1 + int(3) }, word), address: { street: phrase(3), city: word(), zip: String(10000 + int(89999)) },
});
const hex = (n) => Array.from({ length: n }, () => int(16).toString(16)).join('');
const date = () => new Date(1e12 + int(7e11)).toISOString();
const user = () => ({
  id: `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`, email: word() + '.' + word() + '@example.com', name: phrase(2), handle: word() + '-' + int(1e4), website: 'https://example.com/' + word() + '?ref=' + hex(6),
  createdAt: date(), birthday: date().slice(0, 10), ip: [int(256), int(256), int(256), int(256)].join('.'), role: ['admin', 'member', 'guest'][int(3)], age: int(100),
});
const z = process.env.SHAPE === 'users' ? load('zod') : null;
if (process.env.SHAPE && !z) {
  console.error('SHAPE=users is the only one to name, and needs zod (JSON_BENCH_MODULES=<a node_modules>)');
  process.exit(2);
}
const users = z && z.array(z.strictObject({
  id: z.uuid(), email: z.email(), name: z.string().min(1).max(100), handle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), website: z.url(),
  createdAt: z.iso.datetime(), birthday: z.iso.date(), ip: z.ipv4(), role: z.enum(['admin', 'member', 'guest']), age: z.int().min(0).max(150),
}));
const schema = z ? z.toJSONSchema(users) : {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false, required: ['id', 'name', 'email', 'active', 'score', 'tags', 'address'],
    properties: {
      id: { type: 'integer', minimum: 0 }, name: { type: 'string', maxLength: 200 }, email: { type: 'string', minLength: 3 },
      active: { type: 'boolean' }, score: { type: 'number' }, tags: { type: 'array', items: { type: 'string' }, maxItems: 10 },
      address: { type: 'object', additionalProperties: false, required: ['street', 'city', 'zip'],
        properties: { street: { type: 'string' }, city: { type: 'string' }, zip: { type: 'string', minLength: 5, maxLength: 5 } } },
    },
  },
};
const SIZES = { '100B': 100, '1kB': 1000, '2kB': 2000, '16kB': 16000, '100kB': 100000 };
function body(size) {
  const value = [];
  while (JSON.stringify(value).length < SIZES[size]) value.push((z ? user : record)(value.length));
  return JSON.stringify(value);
}

// ---------- the server ----------

function server(port) {
  const uWS = require('../dist/index.js');
  const Ajv2020 = load('ajv/dist/2020'), addFormats = load('ajv-formats');
  const ajv = Ajv2020 && addFormats && addFormats(new Ajv2020({ ownProperties: true })).compile(schema);
  const validate = uWS.json.compile(schema);
  const parse = (body) => {
    try {
      return JSON.parse(Buffer.from(body));
    } catch {
      return undefined;
    }
  };
  const routes = {
    '/parse': (body) => parse(body) !== undefined,
    '/value': (body) => uWS.json.parse(body) !== undefined,
    '/json-parse': (body) => validate(body) && parse(body) !== undefined,
    '/json-value': (body) => validate.parse(body) !== undefined,
    '/json': (body) => validate(body),
  };
  if (ajv) routes['/parse-ajv'] = (body) => { const value = parse(body); return value !== undefined && ajv(value); };
  if (z) routes['/parse-zod'] = (body) => { const value = parse(body); return value !== undefined && users.safeParse(value).success; };
  const app = uWS.App();
  for (const [route, check] of Object.entries(routes)) {
    app.post(route, (res) => {
      res.onAborted(() => {});
      res.collectBody(1 << 20, (body) => {
        if (body !== null && check(body)) res.end('ok');
        else res.writeStatus('400 Bad Request').end('invalid');
      });
    });
  }
  app.listen('127.0.0.1', port, (token) => {
    process.stdout.write(token ? 'listening ' + Object.keys(routes).join(' ') + '\n' : 'failed\n');
  });
}

// ---------- the load ----------

const PIPELINE = 16, CONNECTIONS = 8;

/* The length of one answer of a route, from one request */
function answerLength(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = /content-length: *(\d+)/i.exec(data.subarray(0, end).toString());
      const total = end + 4 + (length ? +length[1] : 0);
      if (data.length < total) return;
      if (!data.subarray(0, 12).toString().endsWith('200')) reject(new Error('the server answered ' + data.subarray(0, 40)));
      socket.destroy();
      resolve(total);
    });
    socket.on('error', reject);
    socket.write(request);
  });
}

/* Loads a route with CONNECTIONS connections, PIPELINE requests in flight on each, for ms after a warm-up: the
 * requests answered in that time, and the cpu time the server took in it */
async function loadRoute(port, request, answer, ms, pid) {
  const batch = Buffer.concat(Array(PIPELINE).fill(request)), batchAnswer = answer * PIPELINE;
  let answered = 0, counting = false, stopped = false;
  const sockets = [];
  for (let k = 0; k < CONNECTIONS; k++) {
    const socket = net.connect(port, '127.0.0.1');
    socket.setNoDelay(true);
    let pending = 0;
    socket.on('data', (chunk) => {
      pending += chunk.length;
      while (pending >= batchAnswer) {
        pending -= batchAnswer;
        if (counting) answered += PIPELINE;
        if (!stopped) socket.write(batch);
      }
    });
    socket.on('error', () => {});
    socket.on('connect', () => socket.write(batch));
    sockets.push(socket);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = cpuTime(pid);
  counting = true;
  await new Promise((resolve) => setTimeout(resolve, ms));
  counting = false;
  const after = cpuTime(pid);
  stopped = true;
  for (const socket of sockets) socket.destroy();
  return { answered, cpu: before === null ? null : after - before };
}

/* The cpu time of a process in seconds (Linux), null elsewhere */
function cpuTime(pid) {
  try {
    const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return null;
  }
}

async function main() {
  const sizes = (process.argv[2] || '1kB,16kB').split(',');
  const seconds = Number(process.argv[3] || 2), rounds = Number(process.argv[4] || 5);
  const port = 9000 + (process.pid % 1000);
  const command = process.env.BENCH_SERVER_CPU ? ['taskset', '-c', process.env.BENCH_SERVER_CPU, process.execPath] : [process.execPath];
  const child = spawn(command[0], [...command.slice(1), __filename, 'server', String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const routes = await new Promise((resolve, reject) => {
    child.stdout.once('data', (line) => (String(line).startsWith('listening') ? resolve(String(line).trim().split(' ').slice(1)) : reject(new Error(String(line)))));
    child.once('exit', () => reject(new Error('the server exited')));
  });
  const order = ['/parse', '/value', '/parse-ajv', '/parse-zod', '/json-parse', '/json-value', '/json'].filter((route) => routes.includes(route));
  console.log(`## e2e: ${engine}, ${CONNECTIONS} connections × ${PIPELINE} pipelined, ${rounds} rounds of ${seconds} s, median (min–max)`);
  try {
    for (const size of sizes) {
      const text = body(size);
      const results = Object.fromEntries(order.map((route) => [route, { rates: [], cpu: [] }]));
      for (let r = 0; r < rounds; r++) {
        for (const route of r % 2 ? order.slice().reverse() : order) {
          const request = Buffer.from(`POST ${route} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
          const answer = await answerLength(port, request);
          const { answered, cpu } = await loadRoute(port, request, answer, seconds * 1000, child.pid);
          results[route].rates.push(answered / seconds);
          if (cpu !== null) results[route].cpu.push({ perRequest: (cpu * 1e6) / answered, busy: cpu / seconds });
        }
      }
      const median = (list) => list.slice().sort((a, b) => a - b)[list.length >> 1];
      const cells = order.map((route) => {
        const { rates, cpu } = results[route];
        const rate = (n) => (n / 1000).toFixed(1) + 'k';
        const usage = cpu.length ? `, ${median(cpu.map((c) => c.perRequest)).toFixed(2)} µs cpu, ${(100 * median(cpu.map((c) => c.busy))).toFixed(0)}% busy` : '';
        return `${route}: ${rate(median(rates))}/s (${rate(Math.min(...rates))}–${rate(Math.max(...rates))})` + usage;
      });
      console.log(`| ${size} (${Buffer.byteLength(text)} B) | ${cells.join(' | ')} |`);
    }
  } finally {
    child.kill('SIGKILL');
  }
}

if (require.main !== module) module.exports = { body, schema };
else if (process.argv[2] === 'server') server(Number(process.argv[3]));
else main().catch((error) => {
  console.error(error);
  process.exit(1);
});
