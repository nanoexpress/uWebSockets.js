/* rawHeaders: the names in the spelling they came in, read in the handler, while the body comes, when the response is out and
 * later, before headers and after it, or set by the application */
const express = require('express');

const SPELLINGS = {
    usual: ['Host', 'User-Agent', 'Accept', 'X-Request-Id', 'X-Forwarded-For', 'X-Forwarded-For'],
    lower: ['host', 'user-agent', 'accept', 'x-request-id', 'x-forwarded-for', 'x-forwarded-for'],
    upper: ['HOST', 'USER-AGENT', 'ACCEPT', 'X-REQUEST-ID', 'X-FORWARDED-FOR', 'X-FORWARDED-FOR'],
    mixed: ['hOsT', 'User-agent', 'aCCEPT', 'X-Request-ID', 'x-Forwarded-for', 'X-forwarded-For'],
    browser: ['Host', 'sec-ch-ua', 'sec-ch-ua-mobile', 'DNT', 'Sec-GPC', 'Upgrade-Insecure-Requests'],
    signs: ['Host', 'X_Real_IP', 'x-0A-b', 'X!A#b$C', '9Lives', `X-${'Abc-'.repeat(15)}Z`],
};
const PATHS = ['/handler', '/headers-first', '/raw-first', '/changed', '/set', '/body', '/later', '/finish', '/unread'];

module.exports = async (t) => {
    const app = express();
    app.get('/handler', (req, res) => res.json({ raw: req.rawHeaders, same: req.rawHeaders === req.rawHeaders }));
    app.get('/headers-first', (req, res) => res.json({ headers: req.headers, raw: req.rawHeaders, distinct: req.headersDistinct }));
    app.get('/raw-first', (req, res) => res.json({ raw: req.rawHeaders, headers: req.headers, get: req.get('x-request-id') }));
    app.get('/changed', (req, res) => {
        req.rawHeaders[0] = 'X-Changed';
        res.json({ raw: req.rawHeaders });
    });
    app.get('/set', (req, res) => {
        const { headers } = req;
        req.rawHeaders = ['X-Own', '1', 'x-OWN', '2'];
        res.json({ raw: req.rawHeaders, headers });
    });
    app.post('/body', express.text({ type: () => true }), (req, res) => res.json({ body: req.body, raw: req.rawHeaders }));
    app.get('/later', (req, res) => setTimeout(() => res.json({ raw: req.rawHeaders, headers: req.headers }), 5));
    app.get('/finish', (req, res) => {
        res.on('finish', () => t.record('finish', { raw: req.rawHeaders, headers: req.headers }));
        res.send('finish');
    });
    app.get('/unread', (req, res) => {
        res.send('unread');
        setTimeout(() => t.record('unread', { raw: req.rawHeaders, headers: req.headers }), 5);
    });
    app.use((req, res) => res.json({ none: req.rawHeaders }));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket) => {
        t.record('upgrade', req.rawHeaders);
        socket.end();
    });

    for (const [spelling, names] of Object.entries(SPELLINGS)) {
        t.record('spelling', spelling);
        for (const path of PATHS) {
            const c = t.connect();
            const lines = names.map((name, i) => `${name}: ${i}\r\n`).join('');
            const request = path === '/body' ? `POST ${path} HTTP/1.1\r\n${lines}content-LENGTH: 3\r\n\r\nabc` : `GET ${path} HTTP/1.1\r\n${lines}\r\n`;
            c.write(request);
            await c.response();
            /* the same once more, in pieces that end within names and values */
            for (let at = 0; at < request.length; at += 35) {
                c.write(request.slice(at, at + 35));
                await t.sleep(2);
            }
            await c.response();
            await t.sleep(10);
            c.abort();
        }
    }
    const c = t.connect();
    c.write('GET /none HTTP/1.0\r\n\r\n');
    await c.response();
    const upgrade = t.connect();
    upgrade.write('GET /upgrade HTTP/1.1\r\nHOST: a\r\nconnection: Upgrade\r\nUpGrade: x\r\nX-Last: 1\r\n\r\n');
    await upgrade.closed();
};
