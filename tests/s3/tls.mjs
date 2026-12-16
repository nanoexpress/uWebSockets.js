/* TLS: what is refused and what is accepted, against a server with a certificate of its own CA */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import https from 'node:https'; import http from 'node:http'; import net from 'node:net'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
setTimeout(() => process.exit(2), 60000).unref();
for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) { delete process.env[name]; delete process.env[name.toUpperCase()]; }
const { S3Client } = createRequire(import.meta.url)(path.resolve(process.env.S3_IMPL || 'src/s3.js'));
const d = fs.mkdtempSync(path.join(os.tmpdir(), 's3tls')); const ssl = (...a) => execFileSync('openssl', a, { cwd: d, stdio: 'pipe' });
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=test ca');
for (const [n, san] of [['good', 'DNS:localhost,IP:127.0.0.1'], ['wrong', 'DNS:other.example']]) {
  fs.writeFileSync(path.join(d, n + '.ext'), 'subjectAltName=' + san);
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', n + '.key', '-out', n + '.csr', '-subj', '/CN=x');
  ssl('x509', '-req', '-in', n + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', n + '.pem', '-days', '2', '-extfile', n + '.ext');
}
const read = (f) => fs.readFileSync(path.join(d, f)); let seen = 0, bad = 0;
const serve = (n) => new Promise((ok) => { const s = https.createServer({ key: read(n + '.key'), cert: read(n + '.pem') }, (q, r) => { seen++; r.end(q.url === '/b/big' ? Buffer.alloc(3e6, 'b') : 'hello'); }); s.listen(0, '127.0.0.1', () => ok(s)); });
const good = await serve('good'), wrong = await serve('wrong'); const ca = read('ca.pem');
const expect = async (name, server, tls, want, reached) => {
  seen = 0; let got;
  try { got = await new S3Client({ accessKeyId: 'A', secretAccessKey: 'SECRET', bucket: 'b', region: 'r', endpoint: `https://localhost:${server.address().port}`, ...(tls && { tls }) }).file('k').text(); } catch (e) { got = e.code; }
  const ok = got === want && seen === reached; if (!ok) bad++; console.log(ok ? 'ok  ' : 'FAIL', name, '->', got, 'requests seen', seen);
};
await expect('unknown CA, default', good, undefined, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 0);
await expect('known CA', good, { ca }, 'hello', 1);
await expect('known CA, wrong host name', wrong, { ca }, 'ERR_TLS_CERT_ALTNAME_INVALID', 0);
await expect('rejectUnauthorized false', wrong, { rejectUnauthorized: false }, 'hello', 1);
await expect('checkServerIdentity refuses', good, { ca, checkServerIdentity: () => Object.assign(new Error('no'), { code: 'NOT_THIS_ONE' }) }, 'NOT_THIS_ONE', 0);
/* the same behind a proxy, which sees the name of the server and nothing else */
let tunnels = 0; const proxy = http.createServer(); proxy.on('connect', (q, socket) => { tunnels++; const up = net.connect(q.url.split(':')[1], '127.0.0.1', () => socket.write('HTTP/1.1 200 OK\r\n\r\n')); up.pipe(socket).pipe(up); up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy()); });
await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok)); process.env.HTTPS_PROXY = 'http://127.0.0.1:' + proxy.address().port;
await expect('tunnel, unknown CA', good, undefined, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 0);
await expect('tunnel, known CA', good, { ca }, 'hello', 1);
await expect('tunnel, wrong host name', wrong, { ca }, 'ERR_TLS_CERT_ALTNAME_INVALID', 0);
{ const c = new S3Client({ accessKeyId: 'A', secretAccessKey: 'S', bucket: 'b', region: 'r', endpoint: `https://localhost:${good.address().port}`, tls: { ca } }); const text = await c.file('big').text(); let n = 0; for await (const chunk of c.file('big').stream()) n += chunk.length; const ok = text === 'b'.repeat(3e6) && n === 3e6 && tunnels === 4; if (!ok) bad++; console.log(ok ? 'ok  ' : 'FAIL', 'tunnel, 3 MB twice on one connection -> tunnels', tunnels); }
fs.rmSync(d, { recursive: true }); console.log(bad ? bad + ' FAILED' : 'all passed'); process.exit(bad ? 1 : 0);
