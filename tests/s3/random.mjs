/* random.mjs <count> <seed> [file]: presign() with random keys, clients and options, and the names of files. Without a file it
 * writes what the client of this runtime gives, one line each; with one it compares, signature and all, at the time of the line:
 *   bun tests/s3/random.mjs 100000 1 > bun.txt; node tests/s3/random.mjs 100000 1 bun.txt */
import { createRequire } from 'node:module';
import fs from 'node:fs';
const { S3Client } = typeof Bun !== 'undefined' ? Bun : createRequire(import.meta.url)(process.env.S3_IMPL || '../../src/s3.js');
const [, , count, seed, file] = process.argv;
let state = +seed || 1;
const random = (n) => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
const pick = (list) => list[random(list.length)];
const maybe = (odds, value) => (random(odds) === 0 ? value() : undefined);
const PIECES = ['a', 'Z', '9', '-', '_', '.', '~', '/', '//', '\\', ' ', '+', '%', '%20', '%2F', '?', '#', '&', '=', ':', '@', '!', "'", '(', ')', '*', ',', ';', '$', '[', ']', '{', '}', '|', '^', '`', '"', '<', '>', '\t', '\n', '\r', '\x7f', '\x01', 'é', 'ß', '日本', '😀', '\ud800', '\udc00', '‮', '..', './', 's3://', '://', 'a://', 'key', 'folder/', '.json', '.PNG', '.tar.gz'];
const text = (longest, pieces = PIECES) => { let s = ''; for (let n = random(longest + 1); n > 0; n--) s += pick(pieces); return s; };
const SAFE = ['a', 'b', '1', '-', '.', 'bucket'];
const clientOptions = () => ({
  accessKeyId: pick(['AKID', 'AKIDEXAMPLE', 'a/b+c', 'ü', '']) || undefined, secretAccessKey: pick(['secret', 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', 's'.repeat(100), 'ü😀']),
  bucket: random(6) === 0 ? text(4) : random(8) === 0 ? undefined : text(4, SAFE), region: maybe(2, () => pick(['us-east-1', 'eu-west-3', 'auto', '', 'x y', 'ü', 'a/b'])),
  endpoint: maybe(2, () => pick(['http://127.0.0.1:9000', 'https://s3.eu-west-1.amazonaws.com', 'https://account.r2.cloudflarestorage.com', 'play.min.io', 'https://a.com/p/q/', 'HTTP://UPPER.com:80', 'https://h:443', 'https://bucket.s3.us-west-2.amazonaws.com', 'http://[::1]:9000', 'https://ü.com', 'https://a.com?q=1', 'https://u:p@a.com', 's3.amazonaws.com', 'not a host', 'https://', 'https://a.com//x//'])),
  virtualHostedStyle: maybe(4, () => pick([true, false])), sessionToken: maybe(4, () => text(6)), acl: maybe(6, () => pick(['private', 'public-read'])), storageClass: maybe(6, () => pick(['STANDARD', 'GLACIER'])),
  requestPayer: maybe(6, () => pick([true, false])), contentDisposition: maybe(8, () => text(5)), type: maybe(8, () => text(3))
});
const callOptions = () => maybe(2, () => ({
  method: maybe(2, () => pick(['GET', 'PUT', 'DELETE', 'HEAD', 'POST', 'get', 'Put', 'PATCH', 'x', ''])), expiresIn: maybe(2, () => pick([1, 60, 604800, 604801, 0, -5, 1.9, NaN, 1e12, '30', null])),
  type: maybe(3, () => pick(['text/plain', 'a/b; c="d"', 'ü/x', '', 'TEXT/Html'])), contentDisposition: maybe(3, () => pick(['inline', 'attachment; filename="a b.txt"', "attachment; filename*=UTF-8''%e2", 'ü'.repeat(60)])), contentEncoding: maybe(6, () => 'gzip'),
  acl: maybe(4, () => pick(['public-read', 'bucket-owner-full-control', 'wrong'])), storageClass: maybe(4, () => pick(['STANDARD_IA', 'DEEP_ARCHIVE'])), requestPayer: maybe(4, () => true), bucket: maybe(8, () => text(3, SAFE)), region: maybe(8, () => 'ap-south-1'), sessionToken: maybe(8, () => 'tok/+=')
}));
const given = (options) => options && Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
const lines = file && fs.readFileSync(file, 'utf8').split('\n');
let differ = 0, urls = 0, out = '';
for (let i = 0; i < +count; i++) {
  const of = given(clientOptions()), key = random(50) === 0 ? text(3).padEnd(1000 + random(60), 'k') : text(8), options = given(callOptions()), asFile = random(2), stat = random(4) === 0;
  const time = lines && /X-Amz-Date=(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(lines[i]);
  if (time) { const now = Date.UTC(time[1], time[2] - 1, time[3], time[4], time[5], time[6]); Date.now = () => now; }
  let result;
  try {
    const client = new S3Client(of);
    if (stat) { const f = client.file(key, options); result = [f.name, f.bucket, f.type]; }
    else result = asFile ? client.file(key).presign(...(options ? [options] : [])) : client.presign(key, ...(options ? [options] : []));
  } catch (error) { result = [error.constructor.name, error.name, error.code, error.message]; }
  const line = JSON.stringify(result);
  if (!lines) out += line + '\n';
  else {
    if (line !== lines[i] && differ++ < (+process.env.MAX || 10)) console.log(JSON.stringify([i, of, key, options, asFile]) + '\n  bun  ' + lines[i] + '\n  ours ' + line);
    if (typeof result === 'string') urls++;
  }
}
if (lines) { console.log(`seed ${seed}: ${count} cases, ${urls} of them signed, ${differ} differ`); process.exitCode = differ ? 1 : 0; } else process.stdout.write(out);
