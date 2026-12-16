/* What the cases do not cover, of this client alone, against a server of its own: proxies, a reader that stops, streams and
 * writers that are abandoned, many requests and clients, worker threads, answers made and cut at random.
 *   node --expose-gc tests/s3/stress.mjs [rounds of random answers] */
import net from 'node:net'; import http from 'node:http'; import path from 'node:path';
import { createRequire } from 'node:module'; import { execFile } from 'node:child_process'; import { Worker } from 'node:worker_threads';
setTimeout(() => { console.log('FAIL: did not end'); process.exit(2); }, 280000).unref();
const file = path.resolve(process.env.S3_IMPL || 'src/s3.js');
const { S3Client } = createRequire(import.meta.url)(file);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = 0;
const check = (name, ok, seen) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', name, seen === undefined ? '' : '-> ' + (typeof seen === 'string' ? seen : JSON.stringify(seen))); };
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const options = (port, more) => ({ accessKeyId: 'AKID', secretAccessKey: 'SECRET', bucket: 'b', region: 'r', endpoint: 'http://127.0.0.1:' + port, retry: 0, ...more });
const codeOf = (promise) => promise.then((value) => value, (error) => error.code);

/* objects named by what they do */
let open = 0, sent = 0, requests = 0, deleted = 0;
const server = http.createServer((req, res) => {
  requests++;
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  const body = []; req.on('data', (chunk) => body.push(chunk)); req.on('error', () => {});
  req.on('end', () => {
    if (pathname === '/b/never') return;
    if (req.method === 'DELETE') { deleted++; res.statusCode = 204; return res.end(); }
    if (req.method === 'POST' && searchParams.has('uploads')) return res.end('<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>');
    if (req.method === 'POST') return res.end('<CompleteMultipartUploadResult/>');
    if (req.method === 'PUT') { res.setHeader('ETag', '"e"'); return res.end(); }
    if (pathname === '/b/huge') {
      res.setHeader('Content-Length', 2 ** 32); const chunk = Buffer.alloc(65536);
      const more = () => { while (!res.destroyed) { sent += chunk.length; if (!res.write(chunk)) return res.once('drain', more); } };
      return more();
    }
    res.end('v:' + pathname);
  });
});
server.keepAliveTimeout = 60000;
server.on('connection', (socket) => { open++; socket.on('close', () => open--); });
const port = await listen(server);
const client = new S3Client(options(port));

/* a reader that stops: what arrives is bounded, and the rest comes when it goes on */
{
  const reader = client.file('huge').stream().getReader(); await reader.read(); await sleep(300); const before = sent; await sleep(300);
  check('a stream nobody reads holds the server back', sent === before && before < 16 << 20, (before >> 20) + ' MiB left the server, most of it in the buffers of the kernel');
  let read = 0; while (read < 64 << 20) read += (await reader.read()).value.length;
  check('it goes on when it is read', sent > before);
  await reader.cancel(); await sleep(50); check('cancel() closes the connection', open === 0, open);
}
const settle = async () => { for (let i = 0; i < 10; i++) { await sleep(30); gc(); } };
if (globalThis.gc) {
  (() => { for (let i = 0; i < 300; i++) client.file('huge').stream(); })(); await sleep(500); for (let i = 0; i < 20 && open > 0; i++) await settle();
  check('300 abandoned streams are given up, those that waited for a slot as well', open === 0, open);
  check('a request after them', await client.file('k').text() === 'v:/b/k');
  deleted = 0; (() => { const writer = client.file('w').writer(); writer.write(Buffer.alloc(6 << 20)); })(); await sleep(200); await settle(); await sleep(100);
  check('an abandoned writer deletes its upload', deleted === 1, deleted);
}
/* many requests, clients and waiting ones */
{
  const before = requests; const many = Array.from({ length: 2000 }, (_, i) => client.file('k' + i).text());
  const all = await Promise.all(many); check('2000 at once, each with its own answer', all.every((text, i) => text === 'v:/b/k' + i) && requests - before === 2000);
  await sleep(20); check('at most 256 connections', open <= 256, open);
  for (let i = 0; i < 10000; i++) new S3Client(options(port, { bucket: 'b' + i })).file('x');
  for (let i = 0; i < 200; i++) await new S3Client(options(port)).exists('x');
  check('a connection is shared by clients', open <= 256, open);
  if (globalThis.gc) {
    const total = +process.env.OPERATIONS || 100000; let left = total; const work = async (n) => { let end = left - n; while (left > end) { left--; await client.file('k').text(); } };
    /* what is finalized goes in a later turn */
    const heap = async () => { await settle(); return process.memoryUsage().heapUsed; };
    const run = async (n) => { let more = n; await Promise.all(Array.from({ length: 32 }, async () => { while (more-- > 0) { const i = more % 4; if (i === 0) await client.write('k', 'x'); else if (i === 1) await client.exists('k'); else if (i === 2) await client.file('k').text(); else for await (const _ of client.file('k').stream()); } })); };
    await run(total / 10); const a = await heap(); await run(total); const b = await heap();
    check(total + ' operations leave nothing behind', b - a < 1 << 20, ((b - a) / 1024).toFixed(0) + ' KiB more on the heap');
    const c = await heap(); for (let i = 0; i < 10000; i++) { const one = new S3Client(options(port, { bucket: 'c' + i, secretAccessKey: 's' + i })); one.presign('k'); if (i % 100 === 0) await one.exists('k'); } const d = await heap();
    check('10000 clients leave nothing behind', d - c < 1 << 20, ((d - c) / 1024).toFixed(0) + ' KiB more on the heap');
  }
}
/* a worker thread that ends with requests under way, and one that ends by itself with a kept connection */
{
  const code = `const { S3Client } = require(${JSON.stringify(file)}); const c = new S3Client(${JSON.stringify(options(port))}); const { parentPort, workerData } = require('worker_threads');
    (async () => { await c.file('k').text(); if (workerData) { c.file('huge').stream(); c.file('never').text(); c.file('w').writer().write(Buffer.alloc(6 << 20)); setTimeout(() => parentPort.postMessage('go'), 20); } else parentPort.postMessage('go'); })();`;
  let ended = 0;
  for (let i = 0; i < 20; i++) { const worker = new Worker(code, { eval: true, workerData: i % 2 }); const gone = new Promise((resolve) => worker.once('exit', resolve)); await new Promise((resolve) => worker.once('message', resolve)); if (i % 2) await worker.terminate(); else await gone; ended++; }
  check('20 worker threads ended, half of them in the middle of requests', ended === 20);
}
/* proxies: what goes through, what goes past them, and what is asked for TLS */
{
  const seen = []; const proxy = http.createServer((req, res) => { seen.push(`${req.method} ${req.url} ${req.headers['proxy-authorization'] ?? ''}`); res.end('from the proxy'); });
  proxy.on('connect', (req, socket) => { seen.push(`CONNECT ${req.url} ${req.headers['proxy-authorization'] ?? ''}`); socket.on('error', () => {}); socket.end('HTTP/1.1 403 No\r\n\r\n'); });
  const at = await listen(proxy); const auth = 'Basic ' + Buffer.from('us er:p').toString('base64');
  const run = (env, endpoint) => new Promise((resolve) => {
    seen.length = 0; const clean = { PATH: process.env.PATH, ...env };
    execFile(process.execPath, ['-e', `new (require(${JSON.stringify(file)}).S3Client)(${JSON.stringify(options(port, { endpoint }))}).file('k').text().then(console.log, (e) => console.log(e.code))`], { env: clean, timeout: 10000 }, (error, stdout) => resolve([stdout.trim(), ...seen]));
  });
  const here = 'http://127.0.0.1:' + port; const is = async (name, got, want) => { got = await got; check(name, JSON.stringify(got) === JSON.stringify(want), got); };
  await is('HTTP_PROXY', run({ HTTP_PROXY: 'http://127.0.0.1:' + at }, here), ['from the proxy', `GET ${here}/b/k `]);
  await is('http_proxy with a password, without a scheme', run({ http_proxy: 'us%20er:p@127.0.0.1:' + at }, here), ['from the proxy', `GET ${here}/b/k ${auth}`]);
  await is('HTTPS_PROXY is not for http', run({ HTTPS_PROXY: 'http://127.0.0.1:' + at }, here), ['v:/b/k']);
  await is('HTTPS_PROXY asks for a tunnel', run({ HTTPS_PROXY: 'http://us%20er:p@127.0.0.1:' + at }, 'https://s3.example.test'), ['ProxyConnectFailed', `CONNECT s3.example.test:443 ${auth}`]);
  for (const [list, past] of [['127.0.0.1', 1], ['*', 1], ['example.com, 127.0.0.1:' + port, 1], ['127.0.0.1:1', 0], ['127.0.0.0/8', 1], ['10.0.0.0/8', 0], ['0.0.1', 0], ['', 0]]) await is(`NO_PROXY ${JSON.stringify(list)}`, run({ HTTP_PROXY: 'http://127.0.0.1:' + at, NO_PROXY: list }, here), past ? ['v:/b/k'] : ['from the proxy', `GET ${here}/b/k `]);
  await is('a proxy of another kind', run({ HTTP_PROXY: 'socks5://127.0.0.1:' + at }, here), ['UnsupportedProxyProtocol']);
  proxy.close();
}
/* answers made at random and cut anywhere, in pieces: each operation settles, and the next one on a good server works */
{
  let state = 7; const random = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; }; const pick = (list) => list[random(list.length)];
  const LINES = ['Content-Length: 5', 'Content-Length: 0', 'Content-Length: 70000', 'Content-Length: x', 'Transfer-Encoding: chunked', 'Connection: close', 'Connection: keep-alive', 'Content-Encoding: gzip', 'Content-Encoding: br', 'ETag: "x"', 'Location: /b/other', 'Location: http://127.0.0.1:1/', 'Last-Modified: x', 'X: ' + 'y'.repeat(5000), ': x', 'nothing', '\x00: \xff'];
  const BODIES = ['hello', '', '5\r\nhello\r\n0\r\n\r\n', 'ffffffff\r\n', '<Error><Code>A</Code></Error>', '<Error><Code>A</Co', '<ListBucketResult><Contents><Key>a</Key></Contents></ListBucketResult>', '<ListBucketResult><Contents>', '<'.repeat(5000), '&'.repeat(5000), '\x1f\x8b\x08\x00', 'x'.repeat(70000), '\r\n\r\n', 'HTTP/1.1 200 OK\r\n\r\n'];
  const bad = net.createServer((socket) => {
    socket.on('error', () => {}); socket.on('data', async () => {
      let answer = `HTTP/1.${random(9) ? 1 : 0} ${pick([200, 200, 200, 204, 206, 301, 307, 404, 500, 100, 304, 0])} X\r\n`; for (let i = random(5); i > 0; i--) answer += pick(LINES) + '\r\n'; answer += '\r\n' + pick(BODIES);
      if (random(4) === 0) { const i = random(answer.length); answer = answer.slice(0, i) + String.fromCharCode(random(256)) + answer.slice(i + 1); }
      if (random(3) === 0) answer = answer.slice(0, random(answer.length));
      for (let at = 0; at < answer.length && !socket.destroyed;) { const n = random(3) ? answer.length : 1 + random(200); socket.write(Buffer.from(answer.slice(at, at + n), 'latin1')); at += n; if (at < answer.length) await null; }
      if (random(2)) random(2) ? socket.end() : socket.destroy(); else setTimeout(() => socket.destroy(), 30);
    });
  });
  const at = await listen(bad); const target = new S3Client(options(at, { retry: 1 })); const rounds = +process.argv[2] || 20000; let settled = 0, odd = 0, resolved = 0;
  const OPS = [(c) => c.file('k').text(), (c) => c.file('k').bytes(), async (c) => { for await (const _ of c.file('k').stream()); }, (c) => c.exists('k'), (c) => c.stat('k'), (c) => c.write('k', 'x'), (c) => c.write('k', new Blob(['x']).stream()), (c) => c.delete('k'), (c) => c.list(), (c) => { const w = c.file('k').writer(); w.write('x'); return w.end(); }, (c) => c.file('k').slice(1, 3).text(), (c) => c.write('k', c.file('j'))];
  let left = rounds; const one = async () => { while (left-- > 0) { try { await pick(OPS)(target); resolved++; } catch (error) { if (error.name !== 'S3Error' || typeof error.code !== 'string' || error.code === '') { odd++; if (odd < 5) console.log(error); } } settled++; } };
  process.on('unhandledRejection', (error) => { odd++; console.log('unhandled', error); });
  await Promise.all(Array.from({ length: 64 }, one)); check(rounds + ' random answers: every operation settled, the failures as an S3Error', settled === rounds && odd === 0, { resolved, odd });
  check('a request after them', await client.file('k').text() === 'v:/b/k'); bad.close();
}
console.log(failed ? failed + ' FAILED' : 'all passed'); process.exit(failed ? 1 : 0);
