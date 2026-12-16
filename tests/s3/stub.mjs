/* Recording proxy in front of the gateway; a rule may answer instead of it. Started by gw.sh's command; ends by itself. */
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
const UP = +process.env.S3_PORT, PORT = +process.env.STUB_PORT || 17080, CTL = PORT + 1;
let log = [], rules = [], conns = 0, open = new Set(), waiters = [];
const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);

function handler(sock) {
  const id = ++conns;
  open.add(sock);
  let buf = Buffer.alloc(0), up = null, req = null, busy = false, ended = false;
  sock.on('error', () => {});
  sock.on('close', () => { open.delete(sock); up?.destroy(); if (req) { req.aborted = true; } log.push({ conn: id, closed: 1 }); });
  sock.on('end', () => { ended = true; });
  const upstream = () => {
    if (!up || up.destroyed) {
      up = net.connect(UP, '127.0.0.1'); up.setNoDelay(true); up.on('error', () => sock.destroy());
      up.on('data', (d) => { if (!sock.write(d)) { up.pause(); sock.once('drain', () => up.resume()); } });
      up.on('close', () => sock.end());
    }
    return up;
  };
  const answer = async (rule, rec) => {
    const a = rule.answer;
    if (a.delay) await new Promise((r) => setTimeout(r, a.delay));
    if (a.drop) return sock.destroy();
    if (a.raw !== undefined) {
      const parts = Array.isArray(a.raw) ? a.raw : [a.raw];
      for (const p of parts) { if (sock.destroyed) return; sock.write(Buffer.from(p, 'latin1')); if (a.gap) await new Promise((r) => setTimeout(r, a.gap)); }
      if (a.fill) { /* big body */ let left = a.fill; const b = Buffer.alloc(65536, 97); while (left > 0 && !sock.destroyed) { const n = Math.min(left, 65536); rec.sent = (rec.sent || 0) + n; if (!sock.write(b.subarray(0, n))) await new Promise((r) => { sock.once('drain', r); sock.once('close', r); }); left -= n; } }
    } else {
      const body = Buffer.from(a.body ?? '', 'utf8');
      let h = `HTTP/1.1 ${a.status} X\r\n`;
      for (const [k, v] of Object.entries(a.headers ?? {})) h += `${k}: ${v}\r\n`;
      if (!a.nolength) h += `Content-Length: ${body.length}\r\n`;
      sock.write(h + '\r\n'); if (req?.method !== 'HEAD') sock.write(body);
    }
    if (a.close === 'reset') sock.resetAndDestroy ? sock.resetAndDestroy() : sock.destroy(); else if (a.close) sock.end();
  };
  const pump = () => {
    for (;;) {
      if (!req) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        const head = buf.subarray(0, i).toString('latin1').split('\r\n');
        const [method, target, ver] = head[0].split(' ');
        const headers = head.slice(1).map((l) => { const c = l.indexOf(':'); return [l.slice(0, c), l.slice(c + 1).trim()]; });
        const get = (n) => headers.find((h) => h[0].toLowerCase() === n)?.[1];
        req = { conn: id, method, target, ver, headers, len: +(get('content-length') ?? 0), chunked: /chunked/i.test(get('transfer-encoding') ?? ''), t: Date.now() };
        log.push(req); waiters.forEach((w) => w()); waiters = [];
        req.rule = rules.find((r) => r.times !== 0 && (!r.match || new RegExp(r.match).test(method + ' ' + target)));
        if (req.rule && req.rule.times > 0) req.rule.times--;
        req.rawhead = buf.subarray(0, i + 4); buf = buf.subarray(i + 4);
        if (req.rule?.answer.early) { answer(req.rule, req); }
        if (req.rule) req.ruled = true; else upstream().write(req.rawhead);
        req.hash = createHash('sha256'); req.got = 0; req.text = '';
      }
      const want = req.len - req.got;
      if (req.chunked) { // keep whole
        const j = buf.indexOf('0\r\n\r\n'); if (j < 0) return; const raw = buf.subarray(0, j + 5); buf = buf.subarray(j + 5); if (!req.ruled) up.write(raw); req.got = raw.length;
      } else if (want > 0) {
        const take = buf.subarray(0, want); if (!take.length) return; buf = buf.subarray(take.length);
        req.hash.update(take); req.got += take.length; if (req.text.length < 700) req.text += take.toString('latin1').slice(0, 700);
        if (!req.ruled && !up.write(take)) { sock.pause(); up.once('drain', () => sock.resume()); }
        if (req.got < req.len) continue;
      }
      req.body = req.hash.digest('hex').slice(0, 16); delete req.hash; delete req.rawhead;
      const r = req; req = null;
      if (r.rule && !r.rule.answer.early) answer(r.rule, r);
      if (!buf.length) return;
    }
  };
  sock.setNoDelay(true);
  sock.on('data', (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; pump(); });
}
net.createServer({ allowHalfOpen: false }, handler).listen(PORT, '127.0.0.1');
if (process.env.STUB_TLS) for (const [i, f] of process.env.STUB_TLS.split(',').entries())
  tls.createServer({ key: fs.readFileSync(f + '.key'), cert: fs.readFileSync(f + '.crt') }, handler).on('tlsClientError', () => {}).listen(PORT + 2 + i, '127.0.0.1');
http.createServer((q, s) => {
  let b = ''; q.on('data', (d) => (b += d)).on('end', () => {
    if (q.url === '/take') { const l = log; log = []; s.end(JSON.stringify(l.map(({ rule, hash, rawhead, ...r }) => r))); }
    else if (q.url === '/rules') { rules = JSON.parse(b); s.end('ok'); }
    else if (q.url === '/open') s.end(String(open.size));
    else s.end('up');
  });
}).listen(CTL, '127.0.0.1');
setTimeout(() => process.exit(2), +process.env.STUB_LIFE || 900000).unref();
process.on('uncaughtException', (e) => console.error('stub', e));
