/* Files above the 64 kB that the package reads whole, which the kernel sends where it can: whole, in ranges and as
 * downloads, what the response tells and emits, middleware that sees the bytes, and, with a file larger than what the
 * system holds of a connection, what is asked and called on the way, and clients that leave */
const fs = require('fs');
const http = require('http');
const https = require('https');
const express = require('express');
const onHeaders = require('on-headers');

module.exports = async (t) => {
    const lines = Array.from({ length: 20000 }, (_, i) => `line ${i}\n`).join('');
    const large = t.file('files/large.txt', lines);
    const huge = t.file('files/huge.txt', lines.repeat(150));
    const app = express();
    const state = (res) => ({ headersSent: res.headersSent, ended: res.writableEnded });
    const errorOf = (f) => {
        try {
            f();
            return 'no error';
        } catch (err) {
            return err.code;
        }
    };
    app.use((req, res, next) => {
        /* of a client that leaves, 'close' and the callback come in either order */
        if (req.url !== '/huge/leaving') for (const event of ['finish', 'close']) res.on(event, () => t.record(`${req.url} ${event}`, state(res)));
        next();
    });
    const called = (req, res) => (err) => t.record(`${req.url} callback`, { error: err ? err.code : 'none', ...state(res) });
    /* As a session sets its cookie: once, with the head that goes out */
    app.use('/static', (req, res, next) => {
        onHeaders(res, () => res.setHeader('X-Head', `${res.statusCode} ${res.getHeader('content-length')}`));
        next();
    });
    app.use('/static', express.static('files', { maxAge: 1000, setHeaders: (res, path, stat) => res.setHeader('X-Size', stat.size) }));
    /* Gone after it was found, before it is opened */
    t.file('removed/large.txt', lines);
    app.use('/static/removed', express.static('removed', { setHeaders: (res, path) => fs.unlinkSync(path) }));
    app.get('/send', (req, res) => res.status(203).sendFile(large, called(req, res)));
    app.get('/range', (req, res) => res.sendFile(large, { acceptRanges: false }, called(req, res)));
    app.get('/download', (req, res) => res.download(large, 'lines.txt', called(req, res)));
    app.get('/pipe-listener', (req, res) => {
        res.on('pipe', (source) => t.record('pipe', source.constructor.name));
        res.sendFile(large);
    });
    app.get('/patched', (req, res) => {
        const seen = { bytes: 0, ends: 0 };
        const { write, end } = res;
        res.write = function (chunk, ...rest) {
            seen.bytes += chunk.length;
            return write.call(this, chunk, ...rest);
        };
        res.end = function (...args) {
            seen.ends++;
            return end.apply(this, args);
        };
        res.on('finish', () => t.record('patched', seen));
        res.sendFile(large);
    });
    if (process.getuid() !== 0) {
        fs.chmodSync(t.file('files/unreadable.txt', lines), 0);
        app.get('/unreadable', (req, res, next) => res.sendFile(`${t.dir}/files/unreadable.txt`, (err) => {
            t.record('unreadable', { code: err.code, status: err.status, ...state(res) });
            next(err);
        }));
    }
    /* The client reads nothing until the scenario says so */
    app.all('/huge/:what', (req, res) => {
        res.sendFile(huge, called(req, res));
        setTimeout(() => {
            t.record(`${req.params.what} on the way`, {
                ...state(res),
                setHeader: errorOf(() => res.setHeader('X-Late', '1')),
                status: res.statusCode,
                length: res.getHeader('content-length'),
                json: errorOf(() => res.json({ late: true })),
            });
            if (req.params.what === 'destroyed') res.destroy();
            if (req.params.what === 'closed') req.socket.destroy();
        }, 200);
        let received = 0;
        req.on('data', (chunk) => {
            received += chunk.length;
        });
        req.on('end', () => t.record(`${req.params.what} body`, received));
    });
    app.use((err, req, res, next) => res.status(err.status || 500).send(`error ${err.status} ${err.code}`));
    await t.listen(app);

    await t.request({ path: '/send' });
    await t.request({ path: '/range', headers: { Range: 'bytes=10-19' } });
    await t.request({ path: '/download' });
    await t.request({ path: '/static/removed/large.txt' });
    await t.request({ path: '/pipe-listener' });
    await t.request({ path: '/patched' });
    await t.request({ path: '/unreadable' });
    const whole = await t.request({ path: '/static/large.txt' });
    for (const Range of ['bytes=0-0', 'bytes=1000-150000', 'bytes=100000-', 'bytes=-70000', 'bytes=0-99,200000-', 'bytes=9999999-']) {
        await t.request({ path: '/static/large.txt', headers: { Range } });
    }
    await t.request({ path: '/static/large.txt', headers: { Range: 'bytes=5-100000', 'If-Range': whole.headers.etag } });
    await t.request({ path: '/static/large.txt', headers: { Range: 'bytes=5-100000', 'If-Range': '"other"' } });
    await t.request({ path: '/static/large.txt', headers: { 'If-None-Match': whole.headers.etag } });
    await t.request({ method: 'HEAD', path: '/static/large.txt' });
    await t.request({ path: '/static/large.txt', version: '1.0' });
    await t.request({ path: '/static/unreadable.txt' });

    /* On one connection */
    const connection = t.connect();
    for (const path of ['/static/large.txt?1', '/static/missing', '/static/large.txt?2']) {
        connection.send({ path });
        await connection.response();
    }

    const ask = (path, options = {}) => new Promise((resolve) => {
        const req = (t.tls ? https : http).request({ host: '127.0.0.1', port: t.port, path, agent: false, rejectUnauthorized: false, ...options }, resolve);
        req.on('error', () => resolve(null));
        req.end(options.body);
    });
    /* What came is recorded once the server has told of its end: which of the two is first is not the same over TLS */
    const read = async (response) => {
        let length = 0;
        let same = true;
        const content = fs.readFileSync(huge);
        response.on('data', (chunk) => {
            same &&= chunk.equals(content.subarray(length, length + chunk.length));
            length += chunk.length;
        });
        await new Promise((resolve) => response.on('close', resolve).on('error', () => {}));
        return { length, same, complete: response.complete };
    };
    const late = await ask('/huge/late');
    await t.waitFor('late on the way');
    const lateCame = await read(late);
    await t.waitFor('/huge/late close');
    t.record('late: what came', lateCame);
    const uploading = await ask('/huge/uploading', { method: 'POST', body: Buffer.alloc(300000) });
    await t.waitFor('uploading body');
    await t.waitFor('uploading on the way');
    const uploadingCame = await read(uploading);
    await t.waitFor('/huge/uploading close');
    t.record('uploading: what came', uploadingCame);
    const leaving = await ask('/huge/leaving');
    await t.waitFor('leaving on the way');
    leaving.destroy();
    await t.waitFor('/huge/leaving callback');
    for (const what of ['destroyed', 'closed']) {
        const response = await ask(`/huge/${what}`);
        await t.waitFor(`${what} on the way`);
        await t.waitFor(`/huge/${what} callback`);
        response.resume();
        await new Promise((resolve) => response.on('close', resolve).on('error', () => {}));
        t.record(`${what}: complete`, response.complete);
    }
};
