/* body-parser used directly: json with verify and limit, urlencoded depth, text charset, raw inflate */
const bodyParser = require('body-parser');
const zlib = require('zlib');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const show = (req, res) => res.json({ body: Buffer.isBuffer(req.body) ? `<Buffer ${req.body.length}>` : req.body, raw: req.rawBody });
    app.post('/json', bodyParser.json({ limit: '1kb', verify: (req, res, buf) => { req.rawBody = buf.toString(); if (buf.includes('forbidden')) throw new Error('verify refused'); } }), show);
    app.post('/form', bodyParser.urlencoded({ extended: true, depth: 2 }), show);
    app.post('/text', bodyParser.text({ type: 'text/*' }), show);
    app.post('/raw', bodyParser.raw({ type: () => true, inflate: true }), show);
    app.post('/no-inflate', bodyParser.json({ inflate: false }), show);
    app.use((err, req, res, next) => res.status(err.status || 500).json({ type: err.type, status: err.status, message: err.message }));
    await t.listen(app);
    const post = (path, headers, body) => t.request({ method: 'POST', path, headers, body });
    await post('/json', { 'Content-Type': 'application/json' }, '{"ok":true}');
    await post('/json', { 'Content-Type': 'application/json' }, '{"forbidden":true}');
    await post('/json', { 'Content-Type': 'application/json' }, JSON.stringify({ big: 'x'.repeat(2000) }));
    await post('/json', { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, zlib.gzipSync('{"zipped":1}'));
    await post('/json', { 'Content-Type': 'application/json', 'Content-Encoding': 'deflate' }, zlib.deflateSync('{"deflated":1}'));
    await post('/json', { 'Content-Type': 'application/json', 'Content-Encoding': 'br' }, zlib.brotliCompressSync('{"brotli":1}'));
    await post('/json', { 'Content-Type': 'application/json', 'Content-Encoding': 'compress' }, 'x');
    await post('/json', { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, 'not gzip');
    await post('/no-inflate', { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, zlib.gzipSync('{}'));
    await post('/form', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'a[b][c][d]=1&e=2');
    await post('/text', { 'Content-Type': 'text/csv; charset=iso-8859-1' }, Buffer.from('a;b;é', 'latin1'));
    await post('/text', { 'Content-Type': 'text/plain; charset=unknown-x' }, 'x');
    await post('/raw', { 'Content-Type': 'application/whatever' }, Buffer.from([0, 1, 2]));
    await t.request({ method: 'POST', path: '/json', headers: { 'Content-Type': 'application/json', 'Content-Length': '10' }, body: '{"a":1}', timeout: 300 });
};
