/* run.mjs <cases.mjs> [filter] [out.json] : runs the cases on the client of this runtime, behind the stub */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const isBun = typeof Bun !== 'undefined';
const require = createRequire(import.meta.url);
const { S3Client, s3 } = isBun ? Bun : require(process.env.S3_IMPL || '../../src/s3.js');
export const PORT = +process.env.STUB_PORT, GWP = +process.env.S3_PORT;
const ctl = (p, body) => new Promise((ok, no) => { const r = http.request({ host: '127.0.0.1', port: PORT + 1, path: p, method: 'POST', agent: false }, (s) => { let b = ''; s.on('data', (d) => (b += d)).on('end', () => ok(b)); }); r.on('error', no); r.end(body); });
const base = { accessKeyId: 'AKIDTEST', secretAccessKey: 'SECRETtestKEY/+x', bucket: 'bkt', region: 'us-east-1', endpoint: 'http://127.0.0.1:' + PORT };
const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const scrub = (s) => s.replace(/X-Amz-Date=\w+/g, 'X-Amz-Date=D').replace(/X-Amz-Signature=\w+/g, 'X-Amz-Signature=S').replace(/%2F20\d{6}%2F/g, '%2FDAY%2F')
  .replace(/uploadId=[\w-]+/g, 'uploadId=U').replace(/<ETag>[^<]*<\/ETag>/g, '<ETag>E</ETag>').replace(/\b[0-9A-F]{16,}\b/g, 'REQID');
export function show(v, depth = 0) {
  if (v instanceof Error) { const o = { '!': Object.getPrototypeOf(v) === Error.prototype ? 'Error' : v.constructor?.name, name: v.name, code: v.code, message: scrub(String(v.message)), path: v.path, keys: Object.keys(v).join(), own: Object.getOwnPropertyNames(v).filter((k) => !/^(stack|line|column|sourceURL|originalLine|originalColumn)$/.test(k)).sort().join(), stack: typeof v.stack }; if (v.cause !== undefined) o.cause = show(v.cause, depth + 1); return o; }
  if (v === undefined) return '«undefined»';
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return Number.isFinite(v) || typeof v !== 'number' ? v : String(v);
  if (typeof v === 'string') return v.length > 600 ? 'str ' + v.length + ' ' + sha(v) : scrub(v);
  if (typeof v === 'function') return 'function ' + v.name + '/' + v.length;
  if (typeof v !== 'object') return String(v);
  if (v instanceof Date) return 'Date ' + (Math.abs(v - Date.now()) < 3e6 ? 'now' : v.toJSON?.());
  if (v instanceof ArrayBuffer) return 'ArrayBuffer ' + v.byteLength + ' ' + sha(new Uint8Array(v));
  if (ArrayBuffer.isView(v)) return v.constructor.name + ' ' + v.byteLength + ' ' + sha(v);
  if (Array.isArray(v)) return v.map((x) => show(x, depth + 1));
  const tag = Object.prototype.toString.call(v);
  if (tag === '[object S3Stat]') return { S3Stat: [show(v.size), v.etag, show(v.lastModified), v.type] };
  if (tag !== '[object Object]') return tag + (v.name ?? '');
  const o = {}; for (const k of Object.keys(v)) o[k] = /^(eTag|etag)$/.test(k) ? 'E' : show(v[k], depth + 1); return o;
}
const DYN = /^(x-amz-date|user-agent)$/i;
const wire = (l) => l.filter((r) => !r.closed).map((r) => ({ q: r.method + ' ' + scrub(r.target), h: r.headers.map(([k, v]) => k + ': ' + (DYN.test(k) ? '*' : /^accept-encoding$/i.test(k) && /^v22/.test(process.version) ? v + ', zstd' : /^authorization$/i.test(k) ? v.replace(/\/20\d{6}\//, '/DAY/').replace(/Signature=\w+/, 'Signature=S') : v)), b: r.len || r.chunked ? r.len + ' ' + (r.len < 700 ? scrub(r.text) : r.body) + (r.chunked ? ' chunked' : '') : '' }));
export const ctx = { isBun, S3Client, s3, base, PORT, GWP, show, sha, ctl,
  client: (o) => new S3Client({ ...base, ...o }),
  rules: (...r) => ctl('/rules', JSON.stringify(r)), take: async () => JSON.parse(await ctl('/take')),
  sleep: (n) => new Promise((r) => setTimeout(r, n)),
  get: (url, o = {}) => new Promise((ok, no) => { const r = http.request(url, { method: o.method || 'GET', headers: o.headers, agent: false }, (s) => { const b = []; s.on('data', (d) => b.push(d)).on('end', () => ok({ status: s.statusCode, headers: s.headers, body: Buffer.concat(b) })).on('error', no); }); r.on('error', no); r.end(o.body); }) };
const [, , file, filter, out] = process.argv;
if (file) {
  const { default: cases } = await import(path.resolve(file));
  const res = {}; const re = filter && new RegExp(filter);
  process.on('unhandledRejection', (e) => { (res['~unhandled'] ||= []).push(show(e)); });
  for (const [name, fn] of Object.entries(cases)) {
    if (re && !re.test(name)) continue;
    await ctl('/rules', '[]'); await ctl('/take');
    let r, timer;
    try { r = show(await Promise.race([(async () => fn(ctx))(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('CASE TIMEOUT')), +process.env.CASE_MS || 20000); })])); } catch (e) { r = { THROWN: show(e) }; }
    clearTimeout(timer);
    let w = wire(await ctx.take()); if (fn.sort) w.sort((a, b) => (a.q < b.q ? -1 : 1)); if (fn.nowire) w = w.length;
    res[name] = { r, w };
  }
  const s = JSON.stringify(res, null, 1);
  if (out) fs.writeFileSync(out, s); else console.log(s);
  process.exit(0);
}
