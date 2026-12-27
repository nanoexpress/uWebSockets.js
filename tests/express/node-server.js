/* Applications on a server that is not this package's: http.createServer(app), https, the HTTP/1.1 of an http2
 * server, supertest(app), the use(app) of connect and of Express (src/express/node-http.js). A case runs twice,
 * with this package (dist/, as built) as express and with Express 5.3.0 itself: what its clients got and its
 * handlers noted must be the same. Express knows no uWS; cases about it run on this package alone.
 *
 *   node tests/express/node-server.js [part of the names of the cases to run]
 *
 * node:http serves them all, as UWS_NODE_HTTP=1 says. With CREATE_SERVER=1 uWS serves those of http.createServer(app)
 * (src/express/take-over.js): then BY_UWS tells what is known to be different, the fields of a head may have another order,
 * and a body that was ended at once may have a Content-Length where node:http sends it in chunks.
 *
 * Install the reference first: cd tests/express && npm install --ignore-scripts. Differences go to
 * stderr, then one summary line; the exit code is 1 when there was a difference */
'use strict';

process.env.NODE_ENV = 'test';
const byUws = process.env.CREATE_SERVER === '1';
if (!byUws) process.env.UWS_NODE_HTTP = '1';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const http2 = require('http2');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { EventEmitter, once } = require('events');
const { Readable, Writable, pipeline } = require('stream');
const { setTimeout: sleep } = require('timers/promises');

const ROOT = path.join(__dirname, '..', '..');
const PACKAGE = path.join(ROOT, 'dist', 'index.js');
const layer = require(PACKAGE);
const express530 = require('express');

const TLS = {
    key: fs.readFileSync(path.join(ROOT, 'misc', 'key.pem')),
    cert: fs.readFileSync(path.join(ROOT, 'misc', 'cert.pem')),
    passphrase: '1234',
};
const WAIT_MS = 5000;

/* ---- what a case works with ---- */

const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');

/* A body as it goes into a transcript: long ones by length and hash */
const bodyOf = (data) => (data.length > 2000 ? `${data.length} bytes ${sha1(data)}` : data.toString('latin1'));

/* The page of an error that a module made, without where in its files: those differ between the two */
function withoutStack(answer) {
    if (!answer.body.includes('<br> &nbsp; &nbsp;at ')) return answer;
    const body = answer.body.replace(/<br> &nbsp; &nbsp;at [^<]*/g, '');
    return { ...answer, body, fields: answer.fields.map((field) => (field.startsWith('Content-Length:') ? 'Content-Length: <page>' : field)) };
}

/* An error whose page is the same wherever it was thrown */
const failure = (message, properties) => Object.assign(new Error(message), { stack: `Error: ${message}` }, properties);

/* Rejects when a step never comes to an end: the case stops there, with that as its last note */
async function within(promise, what) {
    let timer;
    const late = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`no end of: ${what}`), { hang: true })), WAIT_MS);
    });
    try {
        return await Promise.race([promise, late]);
    } finally {
        clearTimeout(timer);
    }
}

/* The fields of the heads in what was noted, an answer or the bytes of some, in the order of their names; and of bodies in
 * one chunk the bytes, with their length */
function comparable(value) {
    if (Array.isArray(value)) return value.map(comparable);
    if (typeof value === 'string') {
        return value.replace(/Transfer-Encoding: chunked\r\n((?:[^\r\n]+\r\n)*)\r\n([0-9a-f]+)\r\n([^]*?)\r\n0\r\n\r\n/g, (all, fields, size, body) => (
            body.length === Number.parseInt(size, 16) ? `Content-Length: ${body.length}\r\n${fields}\r\n${body}` : all))
            .replace(/(HTTP\/1\.1 \d{3}[^\r]*\r\n)((?:[^\r\n]+\r\n)+)(?=\r\n)/g, (all, line, fields) => line + fields.split('\r\n').sort().slice(1).join('\r\n') + '\r\n');
    }
    if (!Array.isArray(value?.fields)) return value;
    const isFraming = (field) => /^(?:Transfer-Encoding|Content-Length): /.test(field);
    return { ...value, fields: value.fields.filter((field) => !isFraming(field)).sort(), framed: value.fields.some(isFraming) };
}

class Case {
    constructor(express) {
        this.express = express;
        this.transcript = [];
        this.closers = [];
    }

    note(what, value) {
        this.transcript.push([what, byUws ? comparable(value) : value]);
    }

    /* Has the server listen; it is closed when the case is over */
    async serve(server) {
        this.closers.push(() => {
            server.close();
            server.closeAllConnections?.();
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return server.address().port;
    }

    /* One request over HTTP/1.1: what came back */
    async request(port, target, { method = 'GET', headers = {}, body, tls = false, agent } = {}) {
        const req = (tls ? https : http).request({ host: '127.0.0.1', port, path: target, method, headers, agent, rejectUnauthorized: false });
        req.end(body);
        const [res] = await within(once(req, 'response'), `${method} ${target}`);
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        let error = null;
        res.on('error', (err) => { error = err.code; });
        await within(new Promise((resolve) => res.on('close', resolve)), `the body of ${method} ${target}`);
        const fields = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
            fields.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i] === 'Date' ? '<date>' : res.rawHeaders[i + 1]}`);
        }
        return withoutStack({ status: `${res.statusCode} ${res.statusMessage}`, fields, body: bodyOf(Buffer.concat(chunks)), error });
    }

    async ask(port, target, options = {}) {
        const answer = await this.request(port, target, options).catch((err) => {
            if (err.hang) throw err;
            return { error: err.code || err.message };
        });
        this.note(`${options.method ?? 'GET'} ${target} ${options.note ?? ''}`.trim(), answer);
    }

    /* Bytes on a connection of their own: all that comes back until the server closes it or is quiet */
    async raw(port, parts, quietMs = 300) {
        const socket = net.connect(port, '127.0.0.1');
        const chunks = [];
        socket.on('error', () => {});
        const over = new Promise((resolve) => {
            let timer = null;
            const quiet = () => {
                clearTimeout(timer);
                timer = setTimeout(() => { chunks.push(Buffer.from('<open>')); resolve(); }, quietMs);
            };
            socket.on('data', (chunk) => { chunks.push(chunk); quiet(); });
            socket.on('close', () => { clearTimeout(timer); chunks.push(Buffer.from('<closed>')); resolve(); });
            quiet();
        });
        for (const part of [].concat(parts)) {
            socket.write(part);
            await sleep(30);
        }
        await within(over, 'a raw exchange');
        socket.destroy();
        return Buffer.concat(chunks).toString('latin1').replace(/^Date: .*\r$/gm, 'Date: <date>\r');
    }

    async end() {
        for (const close of this.closers) close();
    }
}

/* An application that uses most of what Express gives a request and a response. Its answers do not depend
 * on the connection, so they can be compared between node:http and uWS */
function site(express, directory) {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use((req, res, next) => {
        res.locals.started = true;
        res.setHeader('X-Order', 'first');
        next();
    });
    app.use('/static', express.static(directory, { maxAge: '1h' }));
    app.get('/', (req, res) => res.send('<p>home</p>'));
    app.get('/info/:id', (req, res) => {
        res.json({
            method: req.method, url: req.url, originalUrl: req.originalUrl, path: req.path, params: req.params, query: req.query,
            hostname: req.hostname, subdomains: req.subdomains, ip: req.ip, ips: req.ips, xhr: req.xhr, fresh: req.fresh,
            accepts: req.accepts(['html', 'json']), languages: req.acceptsLanguages('en', 'fr'), custom: req.get('x-custom'), locals: res.locals,
        });
    });
    app.post('/json', express.json({ limit: 200 }), (req, res) => res.status(201).json({ got: req.body }));
    app.post('/form', express.urlencoded({ extended: true }), (req, res) => res.json(req.body));
    app.post('/text', express.text(), (req, res) => res.send(req.body));
    app.post('/raw', express.raw(), (req, res) => res.type('bin').send(req.body));
    app.put('/ignored', (req, res) => res.send('body not read'));
    app.get('/buffer', (req, res) => res.send(Buffer.from([0, 1, 254, 255])));
    app.get('/latin', (req, res) => res.set('X-Name', 'caf\xe9').send('déjà vu €'));
    app.get('/empty', (req, res) => res.status(204).end());
    app.get('/teapot', (req, res) => res.sendStatus(418));
    app.get('/cookies', (req, res) => res.cookie('a', '1', { httpOnly: true }).cookie('b', { c: 2 }).clearCookie('d').append('X-List', ['1', '2']).end('ok'));
    app.get('/away', (req, res) => res.redirect(307, '/info/1?a=b'));
    app.get('/file', (req, res) => res.sendFile('page.html', { root: directory, headers: { 'X-Sent': 'yes' } }));
    app.get('/download', (req, res) => res.download(path.join(directory, 'data.bin'), 'naïve.bin'));
    app.get('/format', (req, res) => res.format({ html: () => res.send('<b>f</b>'), json: () => res.json({ f: 1 }) }));
    app.get('/head', (req, res) => { res.writeHead(202, { 'Content-Type': 'text/plain', 'X-Head': ['1', '2'] }); res.end('written'); });
    app.get('/parts', (req, res) => { res.type('txt'); res.write('one '); setTimeout(() => { res.write('two '); res.end('three'); }, 5); });
    app.get('/flushed', (req, res) => { res.set('X-Flushed', '1').flushHeaders(); setTimeout(() => res.end('late'), 5); });
    app.get('/throw', () => { throw failure('thrown'); });
    app.get('/reject', async () => { throw failure('rejected', { status: 503, headers: { 'Retry-After': '5' } }); });
    app.get('/next', (req, res, next) => next(failure('passed on', { statusCode: 422 })));
    app.use((err, req, res, next) => {
        if (err.type === undefined) return next(err);
        res.status(err.status).json({ type: err.type, message: err.message });
    });
    return app;
}

const SITE_REQUESTS = [
    ['/'], ['/', { method: 'HEAD' }], ['/info/7?a=1&b=2', { headers: { 'X-Custom': 'yes', Accept: 'application/json', 'X-Forwarded-For': '203.0.113.9' } }],
    ['/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":[1,"é"]}' }],
    ['/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":' }],
    ['/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ a: 'x'.repeat(300) }) }],
    ['/json', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: zlib.gzipSync('{"zipped":true}') }],
    ['/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '' }],
    ['/form', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a[b]=1&a[c]=2&d=%C3%A9' }],
    ['/text', { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=latin1' }, body: Buffer.from('caf\xe9', 'latin1') }],
    ['/raw', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: crypto.createHash('sha512').update('raw').digest() }],
    ['/ignored', { method: 'PUT', body: 'x'.repeat(5000) }],
    ['/buffer'], ['/latin'], ['/empty'], ['/teapot'], ['/cookies'], ['/away'], ['/away', { headers: { Accept: 'text/html' } }],
    ['/file'], ['/file', { method: 'HEAD' }], ['/file', { headers: { Range: 'bytes=2-5' } }], ['/download'],
    ['/static/data.bin'], ['/static/data.bin', { headers: { Range: 'bytes=100-199' } }], ['/static/data.bin', { headers: { Range: 'bytes=9999999-' } }],
    ['/static/page.html', { headers: { 'If-Modified-Since': new Date(Date.now() + 60000).toUTCString() } }],
    ['/static/page.html', { headers: { 'If-None-Match': '*' } }], ['/static/page.html', { headers: { 'If-Match': '"other"' } }],
    ['/static/sub'], ['/static/none.txt'], ['/static/..%2fpackage.json'],
    ['/format', { headers: { Accept: 'application/json' } }], ['/format', { headers: { Accept: 'image/png' } }],
    ['/head'], ['/parts'], ['/flushed'], ['/throw'], ['/reject'], ['/next'], ['/nowhere'], ['/nowhere', { method: 'DELETE' }], ['/%'],
];

/* ---- the cases, on both ---- */

const compared = {};

compared['http: a whole application'] = async (t, directory) => {
    const port = await t.serve(http.createServer(site(t.express, directory)));
    for (const [target, options] of SITE_REQUESTS) await t.ask(port, target, options);
};

const connectionOf = (req, res) => ({
    secure: req.secure, protocol: req.protocol, ip: req.ip, ips: req.ips, host: req.host, hostname: req.hostname, subdomains: req.subdomains,
    encrypted: req.socket.encrypted, socket: req.socket.constructor.name, remoteAddress: req.socket.remoteAddress, remotePort: typeof req.socket.remotePort,
    same: req.socket === res.socket && req.connection === req.socket && res.connection === req.socket, httpVersion: req.httpVersion,
});

async function forwardedRequests(t, port) {
    const headers = {
        Host: 'a.b.example.com:8443', 'X-Forwarded-For': '203.0.113.7, 10.0.0.1', 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'proxy.example.com:81',
    };
    for (const trust of [false, true, 1, 'loopback', '10.0.0.0/8, loopback']) {
        t.app.set('trust proxy', trust);
        await t.ask(port, '/', { tls: true, note: `trust proxy ${trust}`, headers });
        await t.ask(port, '/', { tls: true, note: `trust proxy ${trust}, not forwarded` , headers: { Host: 'example.com' } });
    }
}

compared['https: the connection as the application sees it'] = async (t) => {
    t.app = t.express().use((req, res) => res.json(connectionOf(req, res)));
    await forwardedRequests(t, await t.serve(https.createServer(TLS, t.app)));
};

compared['http2 with allowHTTP1: a client of HTTP/1.1'] = async (t, directory) => {
    t.app = t.express().get('/', (req, res) => res.json(connectionOf(req, res)));
    t.app.use('/site', site(t.express, directory));
    const port = await t.serve(http2.createSecureServer({ ...TLS, allowHTTP1: true }, t.app));
    await forwardedRequests(t, port);
    for (const [target, options] of SITE_REQUESTS) await t.ask(port, `/site${target}`, { ...options, tls: true });
};

/* The tests of an application, as they are written with supertest */
async function applicationTests(t, request) {
    const { express } = t;
    const app = express();
    app.use(express.json());
    app.use(require('cookie-parser')('secret'));
    app.get('/', (req, res) => res.json({ ok: true }));
    app.post('/users', (req, res) => res.status(201).location('/users/1').json({ id: 1, ...req.body }));
    app.post('/login', (req, res) => res.cookie('user', req.body.user, { signed: true, httpOnly: true }).sendStatus(204));
    app.get('/me', (req, res) => (req.signedCookies.user ? res.json({ user: req.signedCookies.user }) : res.status(401).end()));
    app.post('/logout', (req, res) => res.clearCookie('user').redirect('/'));
    app.get('/bad', () => { throw failure('bad'); });

    const outcome = async (what, test) => {
        try {
            const { status, type, text, body, headers } = await within(test, what);
            t.note(what, { status, type, text, body, location: headers.location, length: headers['content-length'] });
        } catch (err) {
            t.note(what, err.message);
        }
    };
    await outcome('get', request(app).get('/').expect('Content-Type', /json/).expect(200, { ok: true }));
    await outcome('post', request(app).post('/users').send({ name: 'ada' }).set('Accept', 'application/json').expect('Location', '/users/1').expect(201));
    await outcome('an expectation that fails', request(app).get('/').expect(404));
    await outcome('an error', request(app).get('/bad').expect(500));
    await outcome('not found', request(app).get('/none').expect(404));
    await outcome('a server of the application', request(http.createServer(app)).get('/').expect(200));
    await within(new Promise((resolve) => {
        request(app).get('/').expect(200).end((err, res) => {
            t.note('with a callback', [err, res.body]);
            resolve();
        });
    }), 'with a callback');
    const answers = await within(Promise.all(Array.from({ length: 10 }, (_, i) => request(app).post('/users').send({ i }))), 'at the same time');
    t.note('at the same time', answers.map(({ body }) => body.i));

    const agent = request.agent(app);
    await outcome('agent: before login', agent.get('/me').expect(401));
    await outcome('agent: login', agent.post('/login').send({ user: 'ada' }).expect(204));
    await outcome('agent: after login', agent.get('/me').expect(200, { user: 'ada' }));
    await outcome('agent: logout', agent.post('/logout').redirects(1));
    await outcome('agent: after logout', agent.get('/me').expect(401));
}

compared['supertest(app), version 6'] = (t) => applicationTests(t, require('supertest'));
compared['supertest(app), version 7'] = (t) => applicationTests(t, require('supertest-7'));

/* What an inner application sees of where it is, what it passes on, and what the outer one gets back */
function innerApplication(t, express) {
    const inner = express();
    inner.request.kind = 'inner';
    inner.response.sign = function () { return this.set('X-Signed', 'inner'); };
    inner.get('/where', (req, res) => {
        res.sign().json({ base: req.baseUrl, url: req.url, originalUrl: req.originalUrl, path: req.path, kind: req.kind, outer: req.outer, app: req.app === inner, mount: inner.path() });
    });
    inner.get('/throw', () => { throw failure('from inside'); });
    inner.get('/changed', (req, res, next) => { res.set('X-Inner', '1'); req.passed = true; next(); });
    inner.use('/deeper', t.express().get('/where', (req, res) => res.json({ base: req.baseUrl, url: req.url, kind: req.kind, outer: req.outer })));
    return inner;
}

const INNER_REQUESTS = ['/sub/where?q=1', '/sub/throw', '/sub/changed', '/sub/deeper/where', '/sub/deeper/none', '/sub/none', '/other', '/where'];

compared['the use(app) of connect'] = async (t) => {
    const outer = require('connect')();
    outer.use((req, res, next) => { req.outer = 'connect'; next(); });
    outer.use('/sub', innerApplication(t, t.express));
    outer.use((req, res) => res.end(`connect ${req.url} ${req.passed} ${res.getHeader('X-Inner')}`));
    outer.use((err, req, res, next) => { res.statusCode = 500; res.end(`connect caught ${err.message}`); });
    const port = await t.serve(http.createServer(outer));
    for (const target of INNER_REQUESTS) await t.ask(port, target);
    const alone = require('connect')().use(innerApplication(t, t.express));
    const alonePort = await t.serve(http.createServer(alone));
    await t.ask(alonePort, '/where');
    await t.ask(alonePort, '/none');
};

async function nested(t, outerExpress, innerExpress) {
    const outer = outerExpress();
    outer.set('shared', 'of the outer');
    outer.request.outer = 'express';
    outer.response.mark = function () { return this.set('X-Marked', 'outer'); };
    const inner = innerApplication(t, innerExpress);
    inner.get('/setting', (req, res) => res.mark().send(String(inner.get('shared'))));
    outer.use('/sub', inner);
    outer.use((req, res, next) => {
        if (req.url === '/raise') return next(failure('of the outer'));
        return res.mark().status(404).json({ url: req.url, kind: req.kind, passed: req.passed, app: req.app === outer, sign: typeof res.sign, prototype: Object.getPrototypeOf(req) === outer.request && Object.getPrototypeOf(res) === outer.response });
    });
    outer.use((err, req, res, next) => res.status(500).send(`outer caught ${err.message} ${req.app === outer}`));
    const port = await t.serve(http.createServer(outer));
    for (const target of [...INNER_REQUESTS, '/sub/setting', '/raise']) await t.ask(port, target);
}

compared['an application in one of its own kind'] = (t) => nested(t, t.express, t.express);
compared['an application in one of Express'] = (t) => nested(t, express530, t.express);
compared['an application of Express in it'] = (t) => nested(t, t.express, express530);

compared['a listener for upgrades next to the application'] = async (t) => {
    const app = t.express().use((req, res) => res.send(`app ${req.url} ${req.get('upgrade')}`));
    const upgrade = 'GET /socket HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n';
    const server = http.createServer(app);
    server.on('upgrade', (req, socket, head) => {
        t.note('upgrade', [req.url, head.toString(), req.constructor === http.IncomingMessage, typeof req.get]);
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
        socket.on('data', (data) => socket.end(`echo ${data}`));
    });
    const port = await t.serve(server);
    const [answer] = await Promise.all([t.raw(port, [upgrade, 'frame']), t.ask(port, '/plain')]);
    t.note('the upgraded connection', answer);
    await t.ask(port, '/after');
    const without = await t.serve(http.createServer(app));
    t.note('no listener: an upgrade is a request', await t.raw(without, upgrade.replace('Upgrade\r\n', 'Upgrade, close\r\n')));
};

compared['download: backpressure'] = async (t) => {
    const block = crypto.createHash('sha512').update('block').digest().toString('hex').repeat(512);
    const BLOCKS = 256;
    const app = t.express();
    app.get('/written', async (req, res) => {
        let full = 0;
        for (let i = 0; i < BLOCKS; i++) {
            if (!res.write(block)) {
                full++;
                await once(res, 'drain');
            }
        }
        t.note('write() said false', full > 0);
        res.end();
    });
    app.get('/piped', (req, res) => {
        let produced = 0;
        const source = new Readable({ read() { this.push(produced++ < BLOCKS ? block : null); } });
        res.once('drain', () => t.note('not all read before the first drain', produced < BLOCKS));
        pipeline(source, res, (err) => t.note('pipeline is done', err ?? null));
    });
    const port = await t.serve(http.createServer(app));
    for (const target of ['/written', '/piped']) {
        const req = http.get({ port, host: '127.0.0.1', path: target });
        const [res] = await within(once(req, 'response'), target);
        await sleep(100);
        const body = Buffer.concat(await within(res.toArray(), target));
        t.note(target, [body.length === block.length * BLOCKS, sha1(body) === sha1(block.repeat(BLOCKS))]);
    }
};

compared['upload: backpressure'] = async (t) => {
    const total = 16 << 20;
    const app = t.express();
    app.post('/', async (req, res) => {
        t.note('complete before it is read', req.complete);
        await sleep(200);
        const hash = crypto.createHash('sha1');
        let length = 0;
        const slow = new Writable({ highWaterMark: 1024, write(chunk, encoding, done) { length += chunk.length; hash.update(chunk); setImmediate(done); } });
        req.pipe(slow).on('finish', () => res.json({ length, hash: hash.digest('hex'), complete: req.complete, ended: req.readableEnded }));
    });
    const port = await t.serve(http.createServer(app));
    const data = Buffer.alloc(total, 'upload ');
    const req = http.request({ port, host: '127.0.0.1', method: 'POST', headers: { 'Content-Length': total } });
    let sent = 0;
    for (; sent < total; sent += 65536) {
        if (!req.write(data.subarray(sent, sent + 65536)) && await Promise.race([once(req, 'drain'), sleep(100, 'full')]) === 'full') break;
    }
    t.note('the client had to wait for the application', sent < total);
    req.end(data.subarray(Math.min(sent + 65536, total)));
    const [res] = await within(once(req, 'response'), 'the upload');
    const answer = JSON.parse(Buffer.concat(await within(res.toArray(), 'the answer to the upload')));
    t.note('received', { ...answer, hash: answer.hash === sha1(data) });
};

/* Every event of a request and its response, until both are closed */
function record(t, what, req, res, onFinished) {
    const events = [];
    for (const [name, emitter] of [['req', req], ['res', res]]) {
        for (const event of ['aborted', 'end', 'error', 'finish', 'close']) emitter.on(event, (err) => events.push(`${name} ${event}${err ? ` ${err.code}` : ''}`));
    }
    onFinished(req, (err) => events.push(`on-finished req ${err ? err.code : 'ok'}`));
    onFinished(res, (err) => events.push(`on-finished res ${err ? err.code : 'ok'}`));
    return within(Promise.all([once(req, 'close', { signal: undefined }).catch(() => {}), once(res, 'close')]), what).then(async () => {
        await sleep(20);
        t.note(what, {
            events: events.sort(), req: { aborted: req.aborted, destroyed: req.destroyed, complete: req.complete, errored: req.errored?.code },
            res: { finished: res.finished, ended: res.writableEnded, flushed: res.writableFinished, destroyed: res.destroyed, headersSent: res.headersSent },
        });
    });
}

compared['aborts, by the client and by the application'] = async (t) => {
    const onFinished = require('on-finished');
    const app = t.express();
    let recorded;
    app.use((req, res, next) => { recorded = record(t, req.url, req, res, onFinished); next(); });
    app.post('/upload', (req) => req.resume());
    app.get('/waiting', () => {});
    app.get('/download', (req, res) => { res.write('begun'); });
    app.get('/req.destroy', (req) => req.destroy());
    app.get('/req.destroy-error', (req) => req.destroy(failure('why', { code: 'EWHY' })));
    app.get('/res.destroy', (req, res) => res.destroy());
    app.get('/res.destroy-begun', (req, res) => { res.write('begun'); setTimeout(() => res.destroy(), 20); });
    app.get('/socket.destroy', (req) => req.socket.destroy());
    app.get('/socket.end', (req) => req.socket.end());
    app.get('/answered', (req, res) => res.send('whole'));
    const port = await t.serve(http.createServer(app));

    for (const [target, bytes] of [
        ['/upload', 'POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npart'],
        ['/waiting', 'GET /waiting HTTP/1.1\r\nHost: x\r\n\r\n'],
        ['/download', 'GET /download HTTP/1.1\r\nHost: x\r\n\r\n'],
    ]) {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('error', () => {});
        socket.write(bytes);
        await sleep(50);
        socket.destroy();
        await recorded;
        t.note(`${target} is over`, 'the client went away');
    }
    for (const target of ['/req.destroy', '/req.destroy-error', '/res.destroy', '/res.destroy-begun', '/socket.destroy', '/socket.end', '/answered']) {
        await t.ask(port, target);
        await recorded;
    }
};

compared['one connection: keep-alive, pipelining, HTTP/1.0, Connection: close'] = async (t) => {
    const app = t.express();
    const sockets = new Set();
    app.use((req, res, next) => { sockets.add(req.socket); next(); });
    app.get('/a', (req, res) => res.send('a'));
    app.get('/slow', (req, res) => { setTimeout(() => res.send('slow'), 30); });
    app.post('/unread', (req, res) => res.send('not read'));
    app.get('/none', (req, res) => res.status(204).end());
    app.get('/same', (req, res) => res.set('ETag', '"1"').send('same'));
    app.get('/throw', () => { throw failure('thrown'); });
    app.get('/count', (req, res) => res.send(String(sockets.size)));
    const port = await t.serve(http.createServer(app));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    t.closers.push(() => agent.destroy());
    await t.ask(port, '/a', { agent });
    await t.ask(port, '/unread', { agent, method: 'POST', body: 'x'.repeat(1000) });
    await t.ask(port, '/none', { agent });
    await t.ask(port, '/a', { agent, method: 'HEAD' });
    await t.ask(port, '/same', { agent, headers: { 'If-None-Match': '"1"' } });
    await t.ask(port, '/throw', { agent });
    await t.ask(port, '/missing', { agent });
    await Promise.all([t.ask(port, '/slow', { agent }), t.ask(port, '/slow', { agent })]);
    await t.ask(port, '/count', { agent });
    const get = (target, version = '1.1', fields = 'Host: x\r\n') => `GET ${target} HTTP/${version}\r\n${fields}\r\n`;
    t.note('pipelined', await t.raw(port, get('/slow') + get('/a') + get('/missing') + get('/a', '1.1', 'Host: x\r\nConnection: close\r\n') + get('/a')));
    t.note('HTTP/1.0', await t.raw(port, get('/a', '1.0', '')));
    t.note('HTTP/1.0, keep-alive', await t.raw(port, get('/a', '1.0', 'Connection: keep-alive\r\n')));
    t.note('Connection: close', await t.raw(port, get('/a', '1.1', 'Host: x\r\nConnection: close\r\n')));
    t.note('a head of 12 kB', await t.raw(port, get('/a', '1.1', `Host: x\r\nX-Long: ${'l'.repeat(12000)}\r\nConnection: close\r\n`)));
    t.note('a head in pieces', await t.raw(port, ['GET /a HT', 'TP/1.1\r\nHo', 'st: x\r\nConnection: close\r\n', '\r\n']));
    t.note('not HTTP', await t.raw(port, 'hello\r\n\r\n'));
};

compared['errors before and after the head was sent'] = async (t) => {
    const app = t.express();
    const begin = { before: () => {}, written: (res) => res.write('begun '), flushed: (res) => res.flushHeaders(), head: (res) => res.writeHead(200, { 'Content-Length': 20 }), ended: (res) => res.end('ended') };
    const raise = { throw: () => { throw failure('raised'); }, next: (next) => next(failure('raised', { status: 409 })), late: (next) => { setTimeout(() => next(failure('raised')), 10); }, router: (next) => next('router') };
    app.get('/:begin/:raise', async (req, res, next) => {
        begin[req.params.begin](res);
        raise[req.params.raise](next);
    });
    const handled = t.express().use(app, (err, req, res, next) => {
        t.note(`handler of ${req.url}`, [err.message, res.headersSent]);
        if (res.headersSent) next(err);
        else res.status(500).send('handled');
    });
    const port = await t.serve(http.createServer(app));
    const handledPort = await t.serve(http.createServer(handled));
    /* raw: a response that began and then went to the final handler as a 404 stays open, as Express leaves it */
    const get = (target) => `GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`;
    for (const b of Object.keys(begin)) for (const r of Object.keys(raise)) t.note(`/${b}/${r}`, await t.raw(port, get(`/${b}/${r}`)));
    for (const b of Object.keys(begin)) t.note(`handled /${b}/throw`, await t.raw(handledPort, get(`/${b}/throw`)));
};

compared['interim responses, Expect, trailers, writeHead'] = async (t) => {
    const { express } = t;
    const app = express();
    app.post('/expected', express.text(), (req, res) => res.send(`got ${req.body}`));
    app.get('/hints', (req, res) => { res.writeEarlyHints({ link: '</a.css>; rel=preload; as=style' }); res.writeProcessing(); res.send('hinted'); });
    app.get('/trailers', (req, res) => { res.set('Trailer', 'X-Sum'); res.write('body'); res.addTrailers({ 'X-Sum': '42' }); res.end(); });
    app.get('/reason', (req, res) => { res.statusMessage = 'Very Fine'; res.setHeader('X-A', '1'); res.writeHead(200, ['X-A', '2', 'x-b', '3']); res.end('reason'); });
    app.get('/twice', (req, res, next) => { res.writeHead(200); try { res.writeHead(201); } catch (err) { res.end(err.code); } });
    app.get('/no-date', (req, res) => { res.sendDate = false; res.removeHeader('X-Powered-By'); res.end('bare'); });
    const port = await t.serve(http.createServer(app));
    const close = 'Host: x\r\nConnection: close\r\n';
    t.note('100-continue', await t.raw(port, [`POST /expected HTTP/1.1\r\n${close}Expect: 100-continue\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n`, 'body']));
    for (const target of ['/hints', '/trailers', '/reason', '/twice', '/no-date']) t.note(target, await t.raw(port, `GET ${target} HTTP/1.1\r\n${close}\r\n`));
    const checked = http.createServer(app).on('checkContinue', app);
    t.note('a listener of checkContinue', await t.raw(await t.serve(checked), `POST /none HTTP/1.1\r\n${close}Expect: 100-continue\r\nContent-Length: 4\r\n\r\n`));
};

/* What code around an application finds when it looks at the objects themselves */
compared['the objects and their prototypes'] = async (t) => {
    const { express } = t;
    const app = express();
    const named = (object) => { const names = []; for (const name in object) names.push(name); return names.sort(); };
    const classes = (object) => ({
        own: Object.keys(object).sort(), all: named(object), constructor: object.constructor.name, inspected: require('util').inspect(object, { depth: -1 }),
    });
    app.get('/', (req, res) => {
        const ours = { prototypes: Object.getPrototypeOf(req) === app.request && Object.getPrototypeOf(res) === app.response, base: express.request.isPrototypeOf(req) && express.response.isPrototypeOf(res) };
        ours.instances = [req instanceof http.IncomingMessage, req instanceof Readable, res instanceof http.ServerResponse, res instanceof http.OutgoingMessage, res instanceof EventEmitter, res instanceof Writable];
        ours.members = ['headers', '_readableState', '_dump', 'host', 'body', 'send', '_header', 'locals'].map((name) => [name, name in req, name in res]);
        /* what the layer's own classes have alone: undefined, as a test of typeof finds it (in finds them) */
        ours.layers = ['_uws', '_uwsReq', '_takeBody', '_hasBody', '_utf8Head'].map((name) => [name, typeof req[name], typeof res[name]]);
        /* parseurl's cache: Express's router fills it to route, the layer's when a part of the URL is first read */
        const request = classes(req);
        const notCache = (name) => name !== '_parsedUrl';
        t.note('request', { ...request, own: request.own.filter(notCache), all: request.all.filter((name) => name !== 'kind' && notCache(name)) });
        t.note('response', classes(res));
        t.note('as Express has them', ours);
        res.end();
    });
    app.get('/patched', (req, res) => res.json({ early: req.early, late: req.late, hello: typeof res.hello, express: typeof res.everywhere }));
    app.get('/wrapped', (req, res, next) => {
        /* what compression, session and the like do to a response */
        const called = [];
        for (const name of ['setHeader', 'writeHead', 'write', 'end']) {
            const method = res[name];
            res[name] = function (...args) { called.push(name); return method.apply(this, args); };
        }
        res.on('finish', () => t.note('through the wrappers', called));
        next();
    }, (req, res) => { res.write('w'); res.end('rapped'); });
    app.get('/class', (req, res) => res.send(`${req.constructor.name} ${typeof req.mine} ${typeof res.mine}`));

    app.request.early = 'before the first request';
    const port = await t.serve(http.createServer(app));
    await t.ask(port, '/');
    await t.ask(port, '/patched');
    app.request.late = 'after it';
    app.response.hello = function () {};
    express.response.everywhere = function () {};
    await t.ask(port, '/patched');
    delete express.response.everywhere;
    const { end } = http.ServerResponse.prototype;
    app.response.end = function (...args) { this.setHeader('X-End', 'of the application'); return end.apply(this, args); };
    await t.ask(port, '/patched', { note: "with an end() that calls node:http's" });
    delete app.response.end;
    await t.ask(port, '/wrapped');

    class MyRequest extends http.IncomingMessage { mine() {} }
    class MyResponse extends http.ServerResponse { mine() {} }
    await t.ask(await t.serve(http.createServer({ IncomingMessage: MyRequest, ServerResponse: MyResponse }, app)), '/class');
};

/* Objects made by hand, as tests do that call the application themselves */
compared['plain objects for request and response'] = async (t) => {
    const app = t.express();
    app.get('/hello/:name', (req, res) => res.set('X-Seen', req.get('X-In')).status(203).send(`hello ${req.params.name} ${req.path}`));
    const answer = (base, target) => new Promise((resolve) => {
        const sent = { headers: {} };
        const res = Object.assign(base(), {
            setHeader(name, value) { sent.headers[name] = value; },
            getHeader(name) { return sent.headers[name]; },
            removeHeader(name) { delete sent.headers[name]; },
            end(body) { resolve({ ...sent, status: res.statusCode, body: String(body) }); },
        });
        const req = Object.assign(base(), { method: 'GET', url: target, headers: { 'x-in': 'made by hand' }, socket: {} });
        app(req, res, (err) => resolve(['next', err ?? null, typeof res.send, req.app === app]));
    });
    for (const base of [() => ({}), () => new EventEmitter()]) {
        t.note('answered', await within(answer(base, '/hello/ada'), 'a plain object'));
        t.note('passed on', await within(answer(base, '/nowhere'), 'a plain object'));
    }
};

/* ---- the cases on this package alone: pairs of what is and what should be ---- */

const own = {};

/* The answers of a site without what belongs to the connection: Date and the framing of the body */
const apart = ({ status, fields, body, error }) => ({
    status, body, error, fields: fields.filter((field) => !/^(?:date|connection|keep-alive|transfer-encoding|content-length):/i.test(field)).sort(),
});

own['uWS and Node serve one application at the same time'] = async (t, directory) => {
    const app = layer().use(site(layer, directory));
    const onUws = app.listen(0, '127.0.0.1');
    await once(onUws, 'listening');
    const uws = onUws.address().port;
    const answers = async (port) => {
        const list = [];
        for (const [target, options] of SITE_REQUESTS) list.push(apart(await t.request(port, target, options)));
        return list;
    };
    const before = await answers(uws);
    const node = await t.serve(http.createServer(app));
    const [first, second, nodeAnswers] = await Promise.all([answers(uws), answers(uws), answers(node)]);
    onUws.close();
    return SITE_REQUESTS.flatMap(([target, options], i) => {
        const what = `${options?.method ?? 'GET'} ${target}`;
        return [
            [`${what}: uWS before and during`, first[i], before[i]],
            [`${what}: uWS before and during, again`, second[i], before[i]],
            [`${what}: uWS and Node`, nodeAnswers[i], before[i]],
        ];
    });
};

own['loaded on first use only'] = async () => {
    const program = `
        const express = require(${JSON.stringify(PACKAGE)});
        const loaded = () => Object.keys(require.cache).filter((file) => file.endsWith('node-http.js')).length;
        const app = express().get('/', (req, res) => res.send('ok'));
        app.listen(0, '127.0.0.1', async function () {
            const socket = require('net').connect(this.address().port, '127.0.0.1', () => socket.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'));
            await new Promise((resolve) => socket.once('data', resolve));
            const served = loaded();
            app({ method: 'GET', url: '/', headers: {} }, { setHeader() {}, getHeader() {}, end() {} });
            console.log(served, loaded());
            process.exit(0);
        });`;
    return [['the bridge, after uWS requests and after one of another server', execFileSync(process.execPath, ['-e', program], { encoding: 'utf8', timeout: WAIT_MS }).trim(), '0 1']];
};

/* ---- what is known to be different when uWS serves http.createServer(app), as it serves app.listen() ---- */

const onNode26 = Number.parseInt(process.versions.node, 10) >= 26;
const BY_UWS = new Map(Object.entries({
    'a listener for upgrades next to the application: upgrade': 'the constructor of the request is not http.IncomingMessage, which is in its prototype chain',
    'a listener for upgrades next to the application: no listener: an upgrade is a request': 'the connection stays open after `Connection: Upgrade, close`',
    'aborts, by the client and by the application: /upload': 'the end of a connection within a body is ECONNRESET on the request, and not an error of the parser on the socket too',
    ...(onNode26 && {
        'aborts, by the client and by the application: /req.destroy': 'a request without a body is complete before its handler runs, which Node 26 says after it',
        'aborts, by the client and by the application: /req.destroy-error': 'the same',
        'aborts, by the client and by the application: /res.destroy': 'the same',
        'aborts, by the client and by the application: /socket.destroy': 'the same',
    }),
    'one connection: keep-alive, pipelining, HTTP/1.0, Connection: close: pipelined': 'a request after one with `Connection: close` is ignored, where node:http answers 400 in place of all before it',
    'errors before and after the head was sent: /ended/throw': 'an error after the end of a response leaves the connection open',
    'errors before and after the head was sent: /ended/next': 'the same',
    'errors before and after the head was sent: /ended/late': 'the same',
    'errors before and after the head was sent: handled /ended/throw': 'the same',
    'the objects and their prototypes: request': 'fields and members of the layer',
    'the objects and their prototypes: response': 'the same',
    'the objects and their prototypes: as Express has them': 'the same',
    "the objects and their prototypes: GET /patched with an end() that calls node:http's": 'http.ServerResponse.prototype.end() writes to a socket of Node',
}));

/* ---- running them ---- */

function makeFiles() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-server-'));
    fs.mkdirSync(path.join(directory, 'sub'));
    fs.writeFileSync(path.join(directory, 'page.html'), '<h1>a page</h1>\n');
    fs.writeFileSync(path.join(directory, 'data.bin'), Buffer.alloc(300000, sha1('data')));
    return directory;
}

async function main(filter) {
    const directory = makeFiles();
    const uncaught = [];
    process.on('uncaughtException', (err) => uncaught.push(err.message));
    let checks = 0;
    let differences = 0;
    const check = (name, what, actual, expected) => {
        checks++;
        const isKnown = byUws && BY_UWS.has(`${name}: ${what}`);
        try {
            assert[isKnown ? 'notDeepStrictEqual' : 'deepStrictEqual'](actual, expected);
        } catch (err) {
            differences++;
            console.error(`${name}: ${what}\n${err.message.split('\n').slice(1, 30).join('\n')}\n`);
        }
    };
    const run = async (express, perform) => {
        const t = new Case(express);
        uncaught.length = 0;
        try {
            t.result = await perform(t, directory);
        } catch (err) {
            t.note('the case itself', err.hang ? err.message : err.stack);
        }
        await t.end();
        t.note('uncaught', uncaught.slice());
        return t;
    };
    try {
        for (const [name, perform] of Object.entries(compared)) {
            if (!name.includes(filter)) continue;
            const { transcript: expected } = await run(express530, perform);
            const { transcript: actual } = await run(layer, perform);
            for (let i = 0; i < Math.max(actual.length, expected.length); i++) check(name, (expected[i] ?? actual[i])[0], actual[i], expected[i]);
        }
        for (const [name, perform] of Object.entries(own)) {
            if (!name.includes(filter)) continue;
            const t = await run(layer, perform);
            for (const [what, actual, expected] of t.result ?? []) check(name, what, actual, expected);
            check(name, 'the case as a whole', t.transcript, [['uncaught', []]]);
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
    console.log(`node-server: ${checks} checks, ${differences} differences`);
    process.exit(differences === 0 && checks !== 0 ? 0 : 1);
}

main(process.argv[2] ?? '');
