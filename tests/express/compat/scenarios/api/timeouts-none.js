/* What no timeout ends, with those of node:http as they are or longer: clients that are silent for 13 s, longer than uWS
 * alone lets them, and then go on */
const net = require('net');
const tls = require('tls');
const express = require('express');

const SILENCE = 13000;
/* more than the system holds of a connection */
const LARGE = 24 * 1024 * 1024;

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    app.get('/late', (req, res) => setTimeout(() => res.send('late'), SILENCE));
    app.post('/upload', (req, res) => {
        let length = 0;
        req.on('data', (chunk) => { length += chunk.length; }).on('end', () => res.send({ length }));
    });
    app.get('/large', (req, res) => {
        res.write(Buffer.alloc(LARGE));
        res.end('the end');
    });

    await t.listen(app);
    let downloaded = 0;
    const download = t.tls ? tls.connect({ port: t.port, host: '127.0.0.1', rejectUnauthorized: false }) : net.connect(t.port, '127.0.0.1');
    const closed = new Promise((resolve) => download.once('close', resolve));
    download.on('error', () => {}).on('data', (chunk) => { downloaded += chunk.length; }).pause();
    download.write('GET /large HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    const [silent, head, upload, late] = Array.from({ length: 4 }, () => t.connect());
    head.write('GET / HTTP/1.1\r\nHo');
    upload.send({ method: 'POST', path: '/upload', body: ['a'.repeat(1000), { delay: SILENCE }, 'b'.repeat(1000)] });
    late.send({ path: '/late' });
    const kept = [];
    for (const keepAliveTimeout of [0, 60000]) {
        const server = await t.listen(app);
        server.keepAliveTimeout = keepAliveTimeout;
        const c = t.connect();
        c.send({ path: '/' });
        await c.response();
        kept.push(c);
    }
    await t.sleep(SILENCE);

    await upload.response();
    await late.response();
    download.resume().setTimeout(3000, () => download.destroy());
    await closed;
    t.record('the whole download came', downloaded > LARGE);
    head.write('st: localhost\r\n\r\n');
    await head.response();
    for (const c of [silent, ...kept]) {
        c.send({ path: '/' });
        await c.response();
    }
};
