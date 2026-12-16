/* What an 'upgrade' listener gets of a request with a body, and how the rest of the connection goes on: the body with the
 * head, behind it and in pieces, of a length and in chunks, read or not, of a listener that answers at once or at its end */
const express = require('express');

const ask = (path, more, body) => `POST ${path} HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: echo\r\n${more}\r\n${body}`;
const ANSWER = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n';
const CODED = 'Transfer-Encoding: chunked\r\n';

module.exports = async (t) => {
    const app = express();
    app.use(express.text({ type: () => true }), (req, res) => res.send(`app: ${req.body}`));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket, head) => {
        const state = () => ({ complete: req.complete, trailers: req.rawTrailers, aborted: req.aborted });
        /* a long one is as long as what the connection was read for at once */
        t.record(`upgrade ${req.url}`, { ...state(), head: head.length > 100 ? 'long' : String(head) });
        socket.on('error', (err) => t.record('socket error', err.code));
        if (req.url === '/refused') return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        let body = '';
        let rest = '';
        const short = (text) => (text.length > 100 ? text.length : text);
        const read = () => req.on('data', (data) => { body += data; }).on('end', () => t.record('body', { ...state(), body: short(body) }));
        const echo = (data) => {
            rest += data;
            socket.write(`echo:${data}`);
        };
        const answer = () => {
            socket.write(ANSWER);
            if (head.length !== 0) echo(head);
            socket.on('data', echo);
        };
        socket.on('end', () => {
            t.record(`end ${req.url}`, { ...state(), rest: short(rest) });
            socket.end();
        });
        if (req.url === '/at-end') {
            read();
            req.on('end', answer);
        } else if (req.url.startsWith('/unread')) {
            answer();
        } else {
            answer();
            read();
        }
    });

    /* [the path, the fields, the parts the client sends] */
    for (const [path, more, parts, last = 'rest'] of [
        ['/', 'Content-Length: 4\r\n', ['bodyrest']],
        ['/', 'Content-Length: 4\r\n', ['bo', 'dyre', 'st'], 'echo:st'],
        ['/', 'Content-Length: 4\r\n', ['', 'body', 'rest']],
        ['/at-end', 'Content-Length: 4\r\n', ['bo', 'dyrest']],
        ['/unread', 'Content-Length: 4\r\n', ['bo', 'dyrest']],
        ['/unread', 'Content-Length: 4\r\n', ['bodyrest']],
        ['/', 'Content-Length: 0\r\n', ['rest']],
        ['/', '', ['rest']],
        ['/', CODED, ['4\r\nbody\r\n0\r\n\r\nrest']],
        ['/', CODED, ['4;a=b\r\nbody\r\nA\r\n0123456789\r\n000\r\nX-Sum: 1\r\nx-sum:2 \r\n\r\nrest']],
        ['/', CODED, ['4', '\r', '\nbo', 'dy\r', '\n0\r\nX-S', 'um: 1\r\n', '\r', '\nrest']],
        ['/at-end', CODED, ['2\r\nbo\r\n', '2\r\ndy\r\n', '0\r\n\r\n', 'rest']],
        ['/refused', 'Content-Length: 8\r\n', ['body'], 'HTTP/1.1 403'],
        ['/large', 'Content-Length: 300000\r\n', ['b'.repeat(100000), 'b'.repeat(200000) + 'rest']],
        ['/unread-large', 'Content-Length: 300000\r\n', ['b'.repeat(100000), 'b'.repeat(200000) + 'rest']],
    ]) {
        const c = t.connect();
        await c.send({ path: '/page' });
        await c.response();
        c.write(ask(path, more, parts[0]));
        for (const part of parts.slice(1)) {
            await t.sleep(10);
            c.write(part);
        }
        await c.until(last, 500);
        c.end();
        await c.closed();
        await t.sleep(5);
    }
    /* the client leaves in the body */
    for (const more of ['Content-Length: 8\r\n', CODED]) {
        const c = t.connect();
        c.write(ask('/', more, '4\r\nbody'));
        await c.until('101', 500);
        c.end();
        await c.closed();
        await t.sleep(5);
    }
};
