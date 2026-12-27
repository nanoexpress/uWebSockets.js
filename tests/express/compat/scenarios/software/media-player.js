/* A video served to a player: ranges one after the other on one connection, in parallel, a seek that aborts the request before, by express.static,
 * by res.sendFile and by the handler every tutorial has; the files are closed after each */
const fs = require('fs');
const path = require('path');
const express = require('express');

module.exports = async (t) => {
    const size = 2000000;
    const video = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4) video.writeUInt32LE(i, i);
    const file = t.file('media/video.mp4', video);
    const long = t.file('media/long.mp4', Buffer.alloc(30000000, 1));
    const closed = [];
    const app = express();
    app.use('/static', express.static(path.dirname(file), { maxAge: '1h' }));
    app.get('/sent{/:name}', (req, res, next) => res.sendFile(req.params.name ? long : file, (err) => {
        t.record('sent', err?.code);
        if (err && !res.headersSent) next(err);
    }));
    app.get('/handmade{/:name}', (req, res) => {
        const { range } = req.headers;
        if (!range) {
            const { size: length } = fs.statSync(long);
            const whole = fs.createReadStream(long);
            whole.on('close', () => t.record('file closed', { read: whole.bytesRead === length }));
            res.on('close', () => whole.destroy());
            res.writeHead(200, { 'Content-Length': length, 'Content-Type': 'video/mp4' });
            whole.pipe(res);
            return;
        }
        const [first, last] = range.replace(/bytes=/, '').split('-');
        const start = parseInt(first, 10);
        const end = last ? parseInt(last, 10) : Math.min(start + 100000, size) - 1;
        if (start >= size) return res.status(416).set('Content-Range', `bytes */${size}`).end();
        const stream = fs.createReadStream(file, { start, end });
        stream.on('close', () => closed.push(`${start}: ${stream.bytesRead === end - start + 1}`));
        res.on('close', () => stream.destroy());
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': 'video/mp4' });
        stream.pipe(res);
    });
    await t.listen(app);
    const ask = (url, range, headers) => ({ path: url, headers: { Range: `bytes=${range}`, ...headers } });

    const player = t.connect();
    for (const url of ['/static/video.mp4', '/sent', '/handmade']) {
        for (const range of ['0-1', '0-99999', '100000-', `${size - 10}-`]) {
            /* the open range is long: only its end is asked for where the server sends all of it */
            player.send(ask(url, range === '100000-' && url !== '/handmade' ? `${size - 100000}-` : range));
            await player.response();
        }
    }
    const { headers } = await t.request(ask('/static/video.mp4', '-5'));
    await t.request(ask('/static/video.mp4', '0-3', { 'If-Range': headers.etag }));
    await t.request(ask('/static/video.mp4', '0-3', { 'If-Range': headers['last-modified'] }));
    for (const url of ['/static/video.mp4', '/sent', '/handmade']) await t.request(ask(url, `${size}-`));
    await t.request({ method: 'HEAD', path: '/static/video.mp4' });

    const parallel = [0, 1, 2, 3, 4, 5].map((i) => {
        const connection = t.connect();
        connection.send(ask(i % 2 ? '/static/video.mp4' : '/handmade', `${i * 50000}-${i * 50000 + 49999}`));
        return connection;
    });
    for (const connection of parallel) await connection.response();

    for (const url of ['/static/video.mp4', '/sent', '/handmade']) {
        const seeking = t.connect();
        seeking.send({ path: url.replace('video.mp4', 'long.mp4').replace(/(sent|handmade)$/, '$1/long') });
        await seeking.until('\r\n\r\n');
        seeking.pause();
        await t.sleep(20);
        seeking.abort();
        await t.request(ask(url, '1000000-1000009'));
    }
    await t.waitFor('sent', { count: 7 });
    await t.waitFor('file closed');
    for (let i = 0; i < 200 && closed.length < 8; i++) await t.sleep(5);
    t.record('ranges read', closed.sort());
};
