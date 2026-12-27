/* Requests that the HTTP parser refuses without the application: the status, the fields, the body, and the end of the
 * connection */
const express = require('express');

const HOST = 'Host: compat.test\r\n';
const chunked = (body) => `POST / HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n${body}`;

module.exports = async (t) => {
    const app = express();
    app.post('/begun', (req, res) => {
        res.write('begun ');
        req.on('error', (err) => t.record('error', { code: err.code, message: err.message, complete: req.complete }));
        req.resume();
    });
    app.use(express.text({ type: () => true }), (req, res) => res.send(`${req.method} ${req.url} ${JSON.stringify(req.body)}`));
    await t.listen(app);

    for (const method of ['GET', 'HEAD', 'POST']) {
        await t.request({ method, path: '/', host: null, body: method === 'POST' ? 'hello' : undefined });
    }
    for (const bytes of [
        `GET / HTTP/1.1\r\n${HOST}\r\nGET / HTTP/1.1\r\n\r\n`,
        'GARBAGE\r\n\r\n',
        ` GET / HTTP/1.1\r\n${HOST}\r\n`,
        `GET / HTTP/1.2\r\n${HOST}\r\n`,
        `GET / HTTP/1.1 x\r\n${HOST}\r\n`,
        `GET /\x01 HTTP/1.1\r\n${HOST}\r\n`,
        `GET / HTTP/1.1\n${HOST}\r\n`,
        `GET / HTTP/1.1\r\n${HOST}X-A : b\r\n\r\n`,
        `GET / HTTP/1.1\r\n${HOST}no colon\r\n\r\n`,
        `GET / HTTP/1.1\r\n${HOST}X-A: b\x00c\r\n\r\n`,
        `GET / HTTP/1.1\r\n${HOST}X-A: ${'a'.repeat(17000)}\r\n\r\n`,
        `GET / HTTP/1.1\r\n${HOST}${'X-A: b\r\n'.repeat(1001)}\r\n`,
        `POST / HTTP/1.1\r\n${HOST}Content-Length: five\r\n\r\nhello`,
        `POST / HTTP/1.1\r\n${HOST}Content-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
        `POST / HTTP/1.1\r\n${HOST}Transfer-Encoding: gzip\r\n\r\nhello`,
        chunked('x\r\nhello\r\n0\r\n\r\n'),
        chunked('5\r\nhelloX\r\n0\r\n\r\n'),
        chunked(`5;${'a'.repeat(17000)}\r\nhello\r\n0\r\n\r\n`),
        chunked('5\r\nhello\r\n0\r\nno colon\r\n\r\n'),
    ]) {
        const c = t.connect();
        c.write(bytes);
        /* what is in front of it may be answered first, or not at all */
        if (bytes.startsWith('GET / HTTP/1.1\r\nHost: compat.test\r\n\r\n')) await c.until('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nDate: ');
        else await c.response();
        await c.closed();
    }
    const c = t.connect();
    await c.send({ method: 'POST', path: '/begun', headers: { 'Transfer-Encoding': 'chunked' } });
    await c.until('begun');
    c.write('x\r\n');
    await c.response();
    await c.closed();
};
