'use strict';

// What the scenarios serve, the same for every subject, and the few things the subjects written by hand (uws.js,
// hyper.js) need to answer as Express does: its weak ETag, the page of its final handler, a static file.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const user = { id: 42, name: 'Ada Lovelace', email: 'ada@example.com', active: true, roles: ['admin', 'editor'] };

// 483 records, 100 kB of JSON. Through the parser, as records come from a database or an API: their strings are flat.
// Strings put together here are ropes, and JSON.stringify of V8 (Node 26) is off its fast path for good for ropes
// that reached the old generation as ropes. Whether they had was a matter of how the collector ran while a subject
// started: the same call took 277 µs in one subject and 151 µs in another
// (benchmark/optimizations/express-comparison.md)
const catalog = JSON.parse(JSON.stringify(Array.from({ length: 483 }, (_, i) => ({
  id: i,
  sku: `SKU-${String(i * 7919 % 100000).padStart(5, '0')}`,
  name: `Product ${i}`,
  price: (i * 37 % 1000) + 0.99,
  stock: i * 13 % 250,
  tags: ['alpha', 'beta', 'gamma'].slice(0, 1 + i % 3),
  description: `Item ${i} of the catalog, with a short description of what it is and why one would want it.`,
}))));

// a JSON document of exactly 200 bytes, the body of the POST
const postBody = (() => {
  const fields = { name: 'Ada Lovelace', email: 'ada@example.com', age: 36, city: 'London', tags: ['math', 'poetry', 'engines'], newsletter: true, note: '' };
  fields.note = 'x'.repeat(200 - Buffer.byteLength(JSON.stringify(fields)));
  return JSON.stringify(fields);
})();

const buffer8k = Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 31 + 7) & 0xff));

// what the response written in four parts writes
const chunks = Array.from({ length: 4 }, (_, i) => `part ${i + 1}: ${'the quick brown fox jumps over the lazy dog '.repeat(5)}\n`);

// the 1 kB file of express.static, with a fixed modification time so that ETag and Last-Modified are the same for
// every subject and every run
const staticDir = path.join(os.tmpdir(), 'uws-express-bench-public');
const staticName = 'style.css';
const staticContent = (() => {
  let css = '';
  for (let i = 0; css.length < 1024; i++) css += `.c${i} { margin: ${i % 7}px; color: #${(i * 2654435761 >>> 8).toString(16).padStart(6, '0').slice(0, 6)}; }\n`;
  return css.slice(0, 1023) + '\n';
})();
const staticTime = new Date('2026-01-01T00:00:00Z');
// the weak ETag express.static gives it, as a client that has it sends it back in If-None-Match
const staticTag = `W/"${Buffer.byteLength(staticContent).toString(16)}-${staticTime.getTime().toString(16)}"`;

// larger files beside it: the largest that express.static reads whole with its stat (64 kB), and two above that
const WHOLE_MAX = 64 * 1024;
const sizedFiles = { 'file-64k.bin': WHOLE_MAX, 'file-1m.bin': 1024 * 1024, 'file-32m.bin': 32 * 1024 * 1024 };
// what is asked of the last one by the scenario with a range: a megabyte out of the middle
const range = { start: 16e6, end: 16e6 + 1024 * 1024 - 1 };

function sizedContent(size) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  return bytes;
}

function writeStaticFile() {
  const file = path.join(staticDir, staticName);
  fs.mkdirSync(staticDir, { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'latin1') !== staticContent) fs.writeFileSync(file, staticContent);
  fs.utimesSync(file, staticTime, staticTime);
  for (const [name, size] of Object.entries(sizedFiles)) {
    const sized = path.join(staticDir, name);
    if (!fs.existsSync(sized) || !fs.readFileSync(sized).equals(sizedContent(size))) fs.writeFileSync(sized, sizedContent(size));
    fs.utimesSync(sized, staticTime, staticTime);
  }
}

// the ETag Express puts on what res.send sends (etag, weak)
function weakEtag(body) {
  const length = typeof body === 'string' ? Buffer.byteLength(body) : body.length;
  return `W/"${length.toString(16)}-${crypto.hash('sha1', body, 'base64').slice(0, 27)}"`;
}

const htmlEscapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const htmlSpecial = /[&<>"']/g;

// the page of the final handler of Express for a request no route answered (finalhandler; a URL from the wire is
// already percent-encoded, so encodeurl leaves it as it is)
function notFoundPage(method, url) {
  const message = `Cannot ${method} ${url}`.replace(htmlSpecial, (c) => htmlEscapes[c]);
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>${message}</pre>\n</body>\n</html>\n`;
}

const staticTypes = { '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };

// a file under root as express.static answers it: null where it answers 404, or the headers it sets and which bytes of
// the file are the body (none of it when the request's validators match, which is fresh)
function staticFile(root, name, ifNoneMatch, rangeHeader) {
  if (name.includes('..') || name.startsWith('.') || name.includes('/.')) return null;
  const file = path.join(root, decodeURIComponent(name));
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return null;
  const mtime = stat.mtime;
  const etag = `W/"${stat.size.toString(16)}-${mtime.getTime().toString(16)}"`;
  const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader) ?? [null, 0, stat.size - 1];
  return {
    etag,
    lastModified: mtime.toUTCString(),
    type: staticTypes[path.extname(file)] ?? 'application/octet-stream',
    fresh: ifNoneMatch === etag,
    range: rangeHeader ? `bytes ${start}-${end}/${stat.size}` : null,
    path: file,
    start: Number(start),
    length: end - start + 1,
  };
}

// those bytes, read at once
function readStatic(file) {
  if (file.range === null) return fs.readFileSync(file.path);
  const bytes = Buffer.allocUnsafe(file.length);
  const fd = fs.openSync(file.path);
  fs.readSync(fd, bytes, 0, file.length, file.start);
  fs.closeSync(fd);
  return bytes;
}

module.exports = { user, catalog, postBody, buffer8k, chunks, staticDir, staticName, staticTag, WHOLE_MAX, range, writeStaticFile, weakEtag, notFoundPage, staticFile, readStatic };
