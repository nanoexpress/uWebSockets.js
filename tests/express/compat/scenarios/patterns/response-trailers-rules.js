/* When trailers of a response are sent, and when not: in which forms addTrailers() takes them and what it refuses, behind
 * bodies written in every way, with a Trailer field that announces them, and where a response has no chunks for them */
const express = require('express');
const { Readable } = require('stream');
const { createHash } = require('crypto');

module.exports = async (t) => {
    const app = express();
    app.disable('x-powered-by');
    const added = { 'X-Sum': '42' };
    const get = (path, handler) => app.get(path, handler);

    get('/forms', (req, res) => {
        res.write('body');
        res.addTrailers({ 'X-Replaced': 'yes' });
        res.addTrailers({ 'X-Number': 1, 'X-List': ['a', 'b'], 'X-One': ['c'], 'X-None': [], 'x-lower': '', 'X-Latin': 'caf\xe9' });
        res.end();
    });
    get('/pairs', (req, res) => {
        res.write('body');
        res.addTrailers([['X-Pair', '1'], ['X-Pair', ['2', '3']]]);
        res.end(' end');
    });
    get('/refused', (req, res) => {
        res.write('body');
        for (const trailers of [{ 'X-Good': 'g', 'X Bad': 'b' }, { '': 'x' }, { 'X-Line': 'a\r\nb' }, { 'X-Wide': '✓' }, { 'X-List': ['a', '\0'] }]) {
            try {
                res.addTrailers(trailers);
                t.record('taken', trailers);
            } catch (err) {
                t.record('refused', [err.name, err.code, err.message]);
            }
        }
        res.addTrailers({ 'X-Last': 'l' });
        res.addTrailers({});
        res.addTrailers(added);
        res.end();
    });
    get('/announced', (req, res) => {
        res.set('Trailer', 'X-Sum').addTrailers(added);
        res.end('the whole body');
        t.record('announced', [/Trailer: X-Sum/.test(res._header), /chunked/.test(res._header), /Content-Length/.test(res._header), res.chunkedEncoding]);
    });
    get('/announced-empty', (req, res) => {
        res.set('Trailer', 'X-Sum').addTrailers(added);
        res.end();
    });
    get('/announced-only', (req, res) => {
        res.set('Trailer', 'X-Sum');
        res.end('nothing follows', 'latin1');
    });
    get('/unannounced', (req, res) => {
        res.addTrailers(added);
        res.end('sized');
        t.record('unannounced', [/Content-Length: 5/.test(res._header), res.chunkedEncoding]);
    });
    get('/stored', (req, res) => {
        res.writeHead(200, { 'X-Head': 'h' });
        res.addTrailers(added);
        res.end('stored before');
    });
    get('/stored-empty', (req, res) => {
        res.writeHead(200);
        res.addTrailers(added);
        res.end();
    });
    get('/flushed', (req, res) => {
        res.flushHeaders();
        res.addTrailers(added);
        setTimeout(() => res.end('later'), 5);
    });
    get('/coding', (req, res) => {
        res.set('Transfer-Encoding', 'chunked').addTrailers(added);
        res.end('coded');
    });
    get('/sent', (req, res) => {
        res.addTrailers(added);
        res.send('by Express');
    });
    get('/piped', (req, res) => {
        const hash = createHash('sha256');
        const source = Readable.from(Array.from({ length: 40 }, (_, i) => Buffer.alloc(65536, i)));
        res.set('Trailer', 'X-Hash');
        source.on('data', (chunk) => hash.update(chunk));
        source.on('end', () => {
            res.addTrailers({ 'X-Hash': hash.digest('hex') });
            res.end();
        });
        source.pipe(res, { end: false });
    });
    get('/late', (req, res) => {
        res.write('body');
        res.end();
        res.addTrailers(added);
    });
    get('/status/:code', (req, res) => {
        res.status(Number(req.params.code)).addTrailers(added);
        res.end();
    });
    /* a Trailer field where there will be no chunks */
    get('/sized', (req, res) => {
        res.set({ Trailer: 'X-Sum', 'Content-Length': '5' });
        res.write('sized');
        res.end();
    });
    get('/announced-sent', (req, res) => {
        res.set('Trailer', 'X-Sum').send('by Express');
    });
    get('/announced-status/:code', (req, res) => {
        res.set('Trailer', 'X-Sum');
        try {
            res.writeHead(Number(req.params.code));
        } catch (err) {
            t.record('not announced', [err.code, res.headersSent]);
            res.removeHeader('Trailer');
        }
        res.end();
    });
    app.use((err, req, res, next) => {
        t.record('thrown', [req.method, req.url, err.name, err.code, err.message, res.headersSent]);
        res.removeHeader('Trailer');
        res.removeHeader('Content-Length');
        res.statusMessage = '';
        res.status(500).send(err.code);
    });
    await t.listen(app);

    for (const path of ['/forms', '/pairs', '/refused', '/announced', '/announced-empty', '/announced-only', '/unannounced', '/stored', '/stored-empty', '/flushed',
        '/coding', '/sent', '/piped', '/late', '/status/204', '/status/304', '/sized', '/announced-sent', '/announced-status/204', '/announced-status/304']) {
        await t.request({ path });
    }
    for (const path of ['/pairs', '/announced']) {
        await t.request({ method: 'HEAD', path });
        await t.request({ path, headers: { Connection: 'close' } });
        await t.request({ path, version: '1.0' });
    }
    /* what follows on the connection */
    const c = t.connect();
    for (const path of ['/pairs', '/announced', '/unannounced']) await c.send({ path });
    for (let i = 0; i < 3; i++) await c.response();
    c.abort();
};
