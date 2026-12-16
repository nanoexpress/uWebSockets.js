import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
const m = require('../../src/express/lib/mime-types.js');
import net from 'node:net';
const types = Object.keys(m.extensions ?? {}), exts = Object.keys(m.types ?? {});
// a server that answers every PUT with 200 and records content-type
const got = new Map();
const srv = net.createServer((s) => { s.on('error', () => {}); s.on('data', (d) => { const t = d.toString('latin1'); for (const r of t.split(/(?=PUT )/)) { const k = /^PUT \/b\/k\.(\S+) /.exec(r)?.[1]; if (k) { got.set(k, /content-type: ([^\r]*)/i.exec(r)?.[1]); s.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'); } } }); }).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const c = new Bun.S3Client({ accessKeyId: 'a', secretAccessKey: 'b', bucket: 'b', endpoint: 'http://127.0.0.1:' + srv.address().port });
const more = (process.argv[2] || '').split(',').filter(Boolean);
const list = [...new Set([...exts, ...more, 'cts', 'mts', 'ts', 'tsx', 'jsx', 'mjs', 'cjs', 'zst', 'xz', 'br', 'TXT', 'Html', 'toml', 'yaml', 'node', 'sqlite', 'env', 'log', 'lock', 'sh', 'map', 'zig', 'rs'])];
for (const e of list) await c.write('k.' + e, 'x');
const diff = [];
for (const e of list) { const mine = m.lookup('k.' + e) || 'application/octet-stream'; if (got.get(e) !== mine) diff.push([e, got.get(e), mine]); }
console.log(list.length, 'exts', diff.length, 'differ'); console.log(diff.map((d) => d.join(' ')).join('\n').slice(0, 6000));
const td = []; for (const t of types) { const g = c.file('x', { type: t }).type; if (g !== t) td.push(t + ' -> ' + g); } console.log(types.length, 'types', td.length, 'changed'); console.log(td.join('\n').slice(0, 3000));
process.exit();
