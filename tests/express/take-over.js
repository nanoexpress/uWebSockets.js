/* The servers that a program makes itself, http.createServer(app), and uWS serves (src/express/take-over.js): which these are,
 * what has node:http take them back, and what their listeners can do. Each case runs with this package (dist/, as built) and
 * with Express 5.3.0 on node:http: what its clients got and its program noted must be the same, but where the case says what
 * is different; then that must show. Who served the requests is seen on this package alone.
 *
 *   node tests/express/take-over.js [part of the names of the cases to run]
 *
 * What programs do in an order that nobody thought of is in take-over-random.js, and the other tests of this folder make their
 * servers this way with CREATE_SERVER=1. Install the reference first: cd tests/express && npm install --ignore-scripts.
 * Differences go to stderr, then one summary line; the exit code is 1 when there was one */
'use strict';

process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const http2 = require('http2');
const https = require('https');
const net = require('net');
const path = require('path');
const { fork } = require('child_process');
const { once } = require('events');
const { PassThrough } = require('stream');
const { setTimeout: sleep } = require('timers/promises');

const layer = require('../../dist/index.js');
const express530 = require('express');
const connect = require('connect');

const major = Number.parseInt(process.versions.node, 10);
const host = '127.0.0.1';
const WAIT_MS = 5000;

async function until(isSo, what) {
    for (const end = Date.now() + WAIT_MS; !isSo(); await sleep(1)) {
        if (Date.now() > end) throw new Error(`no end of: ${what}`);
    }
}

/* ---- what a case works with ---- */

/* A connection. An answer is its line, its fields but the date in the order of their names, and its body */
class Client {
    constructor(server) {
        this.bytes = '';
        this.isOpen = true;
        this.socket = net.connect(server.address().port, host).setEncoding('latin1').on('error', () => {});
        this.socket.on('data', (data) => { this.bytes += data; }).on('close', () => { this.isOpen = false; });
    }

    /* Sends the parts, each in a packet of its own, and gives the next answer */
    async ask(...parts) {
        for (const part of parts) {
            this.socket.write(part, 'latin1');
            if (part !== parts.at(-1)) await sleep(15);
        }
        return this.answer(parts[0].startsWith('HEAD'));
    }

    async answer(isHead) {
        let end;
        let length;
        await until(() => {
            end = this.bytes.indexOf('\r\n\r\n') + 4;
            length = isHead ? 0 : Number(/\r\nContent-Length: (\d+)/.exec(this.bytes.slice(0, end))?.[1] ?? 0);
            return !this.isOpen || (end !== 3 && this.bytes.length >= end + length);
        }, 'an answer');
        if (end === 3) return `closed, with ${JSON.stringify(this.bytes)}`;
        const [line, ...fields] = this.bytes.slice(0, end - 4).split('\r\n');
        const body = this.bytes.slice(end, end + length);
        this.bytes = this.bytes.slice(end + length);
        return [line, ...fields.filter((field) => !field.startsWith('Date:')).sort(), body];
    }
}

const get = (target = '/', fields = '') => `GET ${target} HTTP/1.1\r\nHost: x\r\n${fields}\r\n`;

/* What a client got on a connection so far, the lines of heads in the order of their names */
const linesOf = ({ bytes }) => bytes.replace(/Date: .*\r\n/g, '').split('\r\n').sort();

class Run {
    constructor(express) {
        this.express = express;
        this.isOurs = express === layer;
        this.notes = [];
        /* a letter for each request: u for one that uWS serves, n for one of node:http */
        this.by = '';
        this.closers = [];
        this.app = express();
        this.app.use((req, res, next) => {
            this.by += res._uws === undefined ? 'n' : 'u';
            next();
        });
        this.app.get('/', (req, res) => res.send('answer'));
        this.app.use((req, res) => {
            let body = '';
            req.setEncoding('latin1').on('data', (data) => { body += data; });
            req.on('end', () => res.json([req.method, req.url, req.httpVersion, req.rawHeaders, body]));
        });
    }

    note(...what) {
        this.notes.push(what);
    }

    async listen(server) {
        this.closers.push(() => {
            server.close();
            server.closeAllConnections?.();
        });
        server.listen(0, host);
        await once(server, 'listening');
        return server;
    }

    client(server) {
        const client = new Client(server);
        this.closers.push(() => client.socket.destroy());
        return client;
    }
}

const cases = [];
/* by: who serves the requests of it here; differs: what is known to be different */
const add = (name, run, { by, differs } = {}) => cases.push({ name, run, by, differs });

/* ---- which servers uWS serves ---- */

/* Who serves two requests on one connection and a third on another, and how the server is made */
const SERVERS = {
    'http.createServer(app)': ['uuu', (app) => http.createServer(app)],
    'new http.Server(app)': ['uuu', (app) => new http.Server(app)],
    "http.createServer().on('request', app)": ['uuu', (app) => http.createServer().on('request', app)],
    'a subclass': ['uuu', (app) => new (class Own extends http.Server {})(app)],
    'an application in another one': ['uuu', (app, express) => http.createServer(express().use(app))],
    "a second listener of 'request'": ['uuu', (app) => http.createServer(app).on('request', () => {})],
    'listeners that uWS tells as node:http': ['uuu', (app) => {
        const server = http.createServer(app);
        for (const event of ['connection', 'upgrade', 'connect', 'checkExpectation', 'dropRequest', 'drop', 'listening', 'close', 'error']) server.on(event, () => {});
        return server;
    }],
    /* something between the server and the application: seen at the first request */
    'a function that calls the application': ['nnu', (app) => http.createServer((req, res) => app(req, res))],
    'what engine.io makes of its listeners': ['nnu', (app) => {
        const server = http.createServer(app);
        const listeners = server.listeners('request').slice();
        server.removeAllListeners('request');
        return server.on('request', (req, res) => {
            if (!req.url.startsWith('/engine.io/')) for (const listener of listeners) listener.call(server, req, res);
        });
    }],
    'connect().use(app)': ['nnu', (app) => http.createServer(connect().use(app))],
    "use(app) of npm's Express": ['nnn', (app) => http.createServer(express530().use(app))],
    /* what node:http has to do, or is told to */
    "a listener of 'clientError'": ['nnn', (app) => http.createServer(app).on('clientError', () => {})],
    "a listener of 'checkContinue'": ['nnn', (app) => http.createServer(app).on('checkContinue', () => {})],
    "a listener of 'timeout'": ['nnn', (app) => http.createServer(app).on('timeout', () => {})],
    'setTimeout() with a callback': ['nnn', (app) => http.createServer(app).setTimeout(1000, () => {})],
    'setTimeout() without one': ['uuu', (app) => http.createServer(app).setTimeout(1000)],
    "app.enable('node http')": ['nnn', (app) => http.createServer(app.enable('node http'))],
    "app.enable('node http'), and a function": ['nnn', (app) => http.createServer((req, res) => app.enable('node http')(req, res))],
};

/* Options of createServer() and what a program sets later, one at a time: what uWS does as node:http, and what it does not */
const none = new net.BlockList();
const OPTIONS = {
    uuu: [{ keepAlive: true, keepAliveInitialDelay: 1000 }, { keepAliveTimeout: 3000 }, { keepAliveTimeoutBuffer: 100 }, { headersTimeout: 10000 },
        { requestTimeout: 20000 }, { noDelay: true }, { shouldUpgradeCallback: () => true }, { maxHeaderSize: undefined }],
    nnn: [{ maxHeaderSize: 8192 }, { insecureHTTPParser: true }, { connectionsCheckingInterval: 1000 }, { requireHostHeader: false },
        { joinDuplicateHeaders: true }, { rejectNonStandardBodyWrites: true }, { noDelay: false }, { highWaterMark: 1024 }, { uniqueHeaders: ['x'] },
        { IncomingMessage: class extends http.IncomingMessage {} }, { ServerResponse: class extends http.ServerResponse {} }],
};
if (major >= 24) OPTIONS.nnn.push({ optimizeEmptyRequests: true }, { httpValidation: 'strict' });
const LATER = {
    uuu: [{ timeout: 1000 }, { maxConnections: 5 }, { anything: 1 }],
    nnn: [{ maxHeadersCount: 100 }, { maxRequestsPerSocket: 10 }, { allowHalfOpen: false }, { pauseOnConnect: false, highWaterMark: 1 }, { httpAllowHalfOpen: true }, { blockList: none }],
};
for (const by of ['uuu', 'nnn']) {
    for (const options of OPTIONS[by]) SERVERS[`the option ${Object.keys(options)} = ${Object.values(options)[0]?.name ?? Object.values(options)[0]}`] = [by, (app) => http.createServer(options, app)];
    for (const set of LATER[by]) SERVERS[`${Object.keys(set)} set to ${Object.values(set)[0]?.constructor.name === 'BlockList' ? 'a list' : Object.values(set)[0]}`] = [by, (app) => Object.assign(http.createServer(app), set)];
}

for (const [name, [by, make]] of Object.entries(SERVERS)) {
    add(`made: ${name}`, async (run) => {
        const server = await run.listen(make(run.app, run.express));
        const client = run.client(server);
        run.note(await client.ask(get()), await client.ask(get()), await run.client(server).ask(get()));
        run.note(server instanceof http.Server, server.constructor.name, server._connections);
    }, { by });
}

/* Those that nothing is done to: with no application of this package, and those that speak TLS */
const TLS = { key: fs.readFileSync(path.join(__dirname, '../../misc/key.pem')), cert: fs.readFileSync(path.join(__dirname, '../../misc/cert.pem')), passphrase: '1234' };
const UNTOUCHED = {
    "npm's Express alone": () => http.createServer(express530()),
    'no application': () => http.createServer(() => {}),
    'app.listen()': null,
    'https': (app) => https.createServer(TLS, app),
    'http2': (app) => http2.createSecureServer({ ...TLS, allowHTTP1: true }, app),
};
for (const [name, make] of Object.entries(UNTOUCHED)) {
    add(`not looked at: ${name}`, async (run) => {
        const plain = await run.listen(net.createServer());
        const server = await run.listen(make === null ? run.app.listen(0, host).close() : make(run.app));
        run.note(make === null || server._handle.onconnection === plain._handle.onconnection);
    });
}

/* ---- what a program does while a connection is open ---- */

const listens = (event, listener = () => {}) => [(server) => server.on(event, listener), (server) => server.removeListener(event, listener)];
const sets = (key, value) => {
    let before;
    return [(server) => { before = server[key]; server[key] = value; }, (server) => { server[key] = before; }];
};
const refuses = (err, socket) => socket.end('HTTP/1.1 400 Of the program\r\nConnection: close\r\n\r\n');

/* Who serves a connection before and after that, then a new one, and one after it was taken back; what is done, and taken back */
const CHANGES = {
    "a listener of 'clientError'": ['unnu', ...listens('clientError', refuses)],
    "a listener of 'checkContinue'": ['unnu', ...listens('checkContinue')],
    "a listener of 'timeout'": ['unnu', ...listens('timeout')],
    maxRequestsPerSocket: ['unnu', ...sets('maxRequestsPerSocket', 2)],
    /* (which node:http reads for a new connection) */
    maxHeadersCount: ['uunu', ...sets('maxHeadersCount', 100)],
    joinDuplicateHeaders: ['uunu', ...sets('joinDuplicateHeaders', true)],
    "another listener of 'request'": ['uuuu', ...listens('request')],
    "a listener of 'connection' that keeps the socket": ['uuuu', ...listens('connection')],
    "a listener of 'connection' that writes": ['uunu', ...listens('connection', (socket) => socket.write('HTTP/1.1 100 Continue\r\n\r\n'))],
    /* (its program wants to read them all) */
    "a listener of 'connection' that reads": ['uunn', ...listens('connection', (socket) => socket.on('data', () => {}))],
    'a function that calls the application': ['uuuu', (server) => {
        const [app] = server.listeners('request');
        server.removeAllListeners('request').on('request', (req, res) => app(req, res));
    }, () => {}],
};
for (const [name, [by, change, changeBack]] of Object.entries(CHANGES)) {
    add(`while connections are open: ${name}`, async (run) => {
        const server = await run.listen(http.createServer(run.app));
        const client = run.client(server);
        run.note(await client.ask(get()));
        change(server);
        run.note(await client.ask(get('/on')));
        const second = run.client(server);
        run.note(await second.ask(get('/new')));
        run.note(second.bytes);
        changeBack(server);
        run.note(await run.client(server).ask(get('/after')));
        run.note(server._connections);
    }, { by });
}

add("while connections are open: Node's listener of 'connection' is taken off", async (run) => {
    const server = await run.listen(http.createServer(run.app));
    const client = run.client(server);
    run.note(await client.ask(get()));
    const [listener] = server.listeners('connection');
    run.note(listener === http._connectionListener, server.listenerCount('connection'));
    server.removeListener('connection', listener);
    run.note(server.listenerCount('connection'), await client.ask(get('/on')));
    const unheard = run.client(server);
    unheard.socket.write(get());
    await sleep(50);
    run.note(unheard.bytes, unheard.isOpen, server._connections);
    server.on('connection', listener);
    run.note(await run.client(server).ask(get('/after')));
}, { by: 'uun' });

/* The request with which node:http gets a connection, as its client sent it */
const body = 'x'.repeat(3000);
const REQUESTS = {
    GET: [get('/a%20b?c=d')],
    HEAD: ['HEAD / HTTP/1.1\r\nHost: x\r\n\r\n'],
    'a body': [`POST /b HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nbody`],
    'a body in three parts': [`POST /b HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length + 4}\r\n\r\nbo`, 'dy', body],
    'a body in chunks': ['POST /b HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nbo', 'dy\r\n2\r\n', 'xx\r\n0\r\n\r\n'],
    'a head in two parts': ['GET /b HTTP/1.1\r\nHo', 'st: x\r\n\r\n'],
    'two at once': [get('/one') + get('/two')],
    'fields as they are': [get('/', 'X-One:  1 \r\nx-one: 2\r\nX-ONE:\r\nCookie: a=b\r\nCookie: c=d\r\nX-Latin: \xe9\xff\r\n').replace('/ ', '/fields ')],
    'another method': ['PURGE /b HTTP/1.1\r\nHost: x\r\n\r\n'],
    'an absolute target': [get('http://there/b?c')],
    'HTTP/1.0': ['GET /b HTTP/1.0\r\nHost: x\r\n\r\n'],
    'Connection: close': [get('/b', 'Connection: close\r\n')],
    'Expect: 100-continue': ['POST /b HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n', 'ok'],
    'an upgrade': [get('/b', 'Connection: Upgrade\r\nUpgrade: x\r\n') + 'head', 'raw'],
    'nonsense after it': [get('/b') + 'NONSENSE\r\n\r\n'],
};
for (const [name, parts] of Object.entries(REQUESTS)) {
    add(`node:http gets a connection with: ${name}`, async (run) => {
        const server = await run.listen(http.createServer(run.app));
        server.on('upgrade', (req, socket, head) => {
            run.note(req.url, String(head));
            socket.on('data', (data) => socket.end(`echo ${data}`));
            socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        });
        const client = run.client(server);
        run.note(await client.ask(get()));
        server.on('clientError', (err, socket) => {
            run.note(err.code);
            refuses(err, socket);
        });
        run.note(await client.ask(...parts));
        await sleep(200);
        run.note(linesOf(client), client.isOpen);
    }, {
        differs: {
            'Expect: 100-continue': 'uWS has told the client to go on when node:http gets the request and tells it again',
        }[name],
    });
}

/* ---- an answer, and in the same turn the server is closed or the process ends ---- */

const HANDLERS = {
    'a handler': ['GET', (act) => (req, res) => { res.send('bye'); act(); }],
    'a handler, before it answers': ['GET', (act) => (req, res) => { act(); res.send('bye'); }],
    'a promise': ['GET', (act) => async (req, res) => { await null; res.send('bye'); act(); }],
    'a tick': ['GET', (act) => (req, res) => process.nextTick(() => { res.send('bye'); act(); })],
    'a timer': ['GET', (act) => (req, res) => setTimeout(() => { res.send('bye'); act(); }, 2)],
    "'finish'": ['GET', (act) => (req, res) => res.on('finish', act).send('bye')],
    "'close' of the response": ['GET', (act) => (req, res) => res.on('close', act).send('bye')],
    'a handler, in two parts': ['GET', (act) => (req, res) => { res.write('by'); res.end('e'); act(); }],
    'a handler that had a body': ['POST', (act) => (req, res) => { res.send('bye'); act(); }],
    "'end' of the body": ['POST', (act) => (req, res) => req.on('end', () => { res.send('bye'); act(); }).resume()],
    'a handler behind a parser': ['POST', (act, express) => [express.text(), (req, res) => { res.send('bye'); act(); }]],
};
const MAKERS = { 'http.createServer(app)': (app) => http.createServer(app), 'app.listen()': null };
const ask = { GET: get('/bye'), POST: 'POST /bye HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\nbody' };

/* Whether the client was answered is what counts */
for (const [maker, make] of Object.entries(MAKERS)) {
    for (const method of ['close', 'closeIdleConnections', 'closeAllConnections']) {
        for (const [name, [verb, handler]] of Object.entries(HANDLERS)) {
            add(`${method}() in ${name}, ${maker}`, async (run) => {
                const app = run.express();
                let server;
                app[verb.toLowerCase()]('/bye', handler(() => server[method](), run.express));
                server = make === null ? app.listen(0, host) : http.createServer(app).listen(0, host);
                run.closers.push(() => server.close());
                await once(server, 'listening');
                const client = run.client(server);
                client.socket.write(ask[verb]);
                const isAnswered = () => /bye|by\r\n1\r\ne/.test(client.bytes);
                await until(() => isAnswered() || !client.isOpen, 'an answer, or of the connection');
                run.note(isAnswered());
            });
        }
    }
}

/* The process ends in the turn of the answer: a child, this file with the name of the handler */
const EXITS = ['a handler', 'a promise', 'a tick', 'a timer', "'finish'", "'close' of the response", 'a handler that had a body', 'a handler behind a parser'];
for (const maker of Object.keys(MAKERS)) {
    for (const name of EXITS) {
        add(`process.exit() in ${name}, ${maker}`, async (run) => {
            const child = fork(__filename, [], { env: { ...process.env, TAKE_OVER_CHILD: JSON.stringify([run.isOurs, maker, name]) } });
            run.closers.push(() => child.kill());
            const [port] = await once(child, 'message');
            const client = run.client({ address: () => ({ port }) });
            client.socket.write(ask[HANDLERS[name][0]]);
            await until(() => !client.isOpen, 'the process');
            run.note(/bye/.test(client.bytes));
        }, { differs: name === 'a handler behind a parser' ? 'what uWS has of an answer that a body was read for goes with the process' : undefined });
    }
}

/* Says by which of the two its server is served: for UWS_NODE_HTTP=1 */
add('UWS_NODE_HTTP=1', async (run) => {
    const child = fork(__filename, [], { env: { ...process.env, UWS_NODE_HTTP: '1', TAKE_OVER_CHILD: JSON.stringify([run.isOurs, 'http.createServer(app)', 'a timer']) } });
    run.closers.push(() => child.kill());
    const [port] = await once(child, 'message');
    const client = run.client({ address: () => ({ port }) });
    client.socket.write(get('/by'));
    await until(() => client.bytes.includes('by uWS: '), 'an answer');
    run.note(client.bytes.slice(-13));
});

function child() {
    const [isOurs, maker, name] = JSON.parse(process.env.TAKE_OVER_CHILD);
    const express = isOurs ? layer : express530;
    const [verb, handler] = HANDLERS[name];
    const app = express();
    app[verb.toLowerCase()]('/bye', handler(() => process.exit(0), express));
    app.get('/by', (req, res) => res.send(`by uWS: ${res._uws !== undefined}`));
    const server = maker === 'app.listen()' ? app.listen(0, host) : http.createServer(app).listen(0, host);
    server.on('listening', () => process.send(server.address().port));
    process.on('disconnect', () => process.exit(0));
    setTimeout(() => process.exit(2), 2 * WAIT_MS).unref();
}

/* ---- what a listener of 'connection' does with the socket ---- */

/* Two connections, each with two requests */
const WITH_SOCKETS = {
    'keeps it': ['uuuu', () => {}],
    'looks at it': ['uuuu', (socket, note) => note(socket.constructor.name, socket.remoteAddress, socket.localPort === socket.server.address().port,
        socket.remoteFamily, socket.destroyed, socket.readable, socket.writable, typeof socket.remotePort, socket.encrypted)],
    'tunes it': ['uuuu', (socket, note) => note(socket.setNoDelay(true) === socket, socket.setKeepAlive(true, 1000) === socket, socket.setTimeout(WAIT_MS) === socket,
        socket.ref() === socket, socket.unref() === socket)],
    'refuses it': ['', (socket) => socket.destroy()],
    'waits for its end': ['uuuu', (socket, note) => socket.on('close', () => note('closed'))],
    'sets fields on it': ['uuuu', (socket, note) => { socket.mine = note; }],
    'asks for its state': ['nnnn', (socket, note) => note(socket.readyState, socket.pending, typeof socket.bufferSize, socket.isPaused())],
    reads: ['nnnn', (socket, note) => {
        let length = 0;
        socket.on('data', (data) => { length += data.length; }).on('close', () => note(length));
    }],
    'wants its end': ['nnnn', (socket, note) => socket.on('end', () => note('ended'))],
    'wants its errors': ['nnnn', (socket, note) => socket.on('error', (err) => note(err.code))],
    'pipes it': ['nnnn', (socket, note) => {
        let length = 0;
        socket.pipe(new PassThrough()).on('data', (data) => { length += data.length; });
        socket.on('close', () => note(length));
    }],
    'iterates it': ['nnnn', async (socket, note) => {
        let length = 0;
        try {
            for await (const data of socket) length += data.length;
        } catch (err) {
            note(err.code);
        }
        note(length);
    }],
    'writes to it': ['nnnn', (socket) => socket.write('HTTP/1.1 100 Continue\r\n\r\n')],
    /* (node:http gives the application what comes on it even so) */
    'refuses in words': ['nn', (socket) => socket.end('HTTP/1.1 503 Of the program\r\nConnection: close\r\n\r\n')],
    'ends it': ['nn', (socket) => socket.end()],
    'pauses it': ['nnnn', (socket) => setTimeout(() => socket.resume(), 20) && socket.pause()],
    'counts what is written': ['nnnn', (socket, note) => {
        const { write } = socket;
        let length = 0;
        socket.write = function (data, ...rest) {
            length += data.length;
            return write.call(this, data, ...rest);
        };
        socket.on('close', () => note(length !== 0));
    }],
    'writes later, between two requests': ['uuuu', (socket, note) => setTimeout(() => socket.write('raw', (err) => note(err?.code ?? 'written')), 100)],
};
for (const [name, [by, listener]] of Object.entries(WITH_SOCKETS)) {
    for (const how of ['on', 'prependListener']) {
        add(`a listener of 'connection' that ${name}, by ${how}()`, async (run) => {
            const server = http.createServer(run.app);
            let connections = 0;
            server[how]('connection', (socket) => {
                const n = connections++;
                listener(socket, (...what) => run.note(n, ...what));
            });
            await run.listen(server);
            for (let i = 0; i < 2; i++) {
                const client = run.client(server);
                const isOver = (count) => !client.isOpen || client.bytes.split('answer').length > count;
                client.socket.write(get());
                await until(() => isOver(1), 'an answer, or of the connection');
                await sleep(150);
                run.note('one', linesOf(client), client.isOpen);
                if (client.isOpen) client.socket.write(get());
                await until(() => isOver(2), 'an answer, or of the connection');
                client.socket.end();
                await until(() => !client.isOpen && server._connections === 0, 'the connection');
                await sleep(10);
                run.note('two', linesOf(client));
            }
        }, {
            by,
            differs: {
                'reads by prependListener': 'here it gets the bytes of the first connection as well',
                'pipes it by prependListener': 'here it gets the bytes of the first connection as well',
                'iterates it by prependListener': 'here it gets the bytes of the first connection as well',
                'writes later, between two requests by on': 'uWS has the connection, and writes answers only',
                'writes later, between two requests by prependListener': 'uWS has the connection, and writes answers only',
            }[`${name} by ${how}`],
        });
    }
}

add("a timeout that a listener of 'connection' sets, and a client that says nothing", async (run) => {
    const server = http.createServer(run.app).on('connection', (socket) => socket.setTimeout(40, () => {
        run.note('timeout', socket.destroyed, server._connections);
        socket.destroy();
    }));
    await run.listen(server);
    const client = run.client(server);
    await until(() => !client.isOpen, 'the connection');
    run.note(client.bytes);
});

/* ---- one server after the other ---- */

add('apps of uWS are used again', async (run) => {
    const { App } = layer;
    let made = 0;
    layer.App = (...args) => {
        if (run.isOurs) made++;
        return App(...args);
    };
    run.closers.push(() => { layer.App = App; });
    const serve = async () => {
        const server = await run.listen(http.createServer(run.app));
        run.note(await run.client(server).ask(get('/', 'Connection: close\r\n')));
        return server;
    };
    for (let i = 0; i < 20; i++) {
        const server = await serve();
        server.close();
        await once(server, 'close');
    }
    const atOnce = [await serve(), await serve(), await serve()];
    run.note(new Set(atOnce.map((server) => server.address().port)).size);
    assert.ok(made <= 3, `${made} apps for 3 servers at once`);
}, { by: 'u'.repeat(23) });

add('a server gets nothing of the one before it', async (run) => {
    const first = http.createServer({ keepAliveTimeout: 17000 }, run.app).on('connection', () => run.note('connection')).on('request', () => run.note('request'));
    await run.listen(first);
    run.note(await run.client(first).ask(get()));
    const isClosed = once(first, 'close');
    first.close();
    await isClosed;
    const second = await run.listen(http.createServer(run.app));
    const client = run.client(second);
    run.note(await client.ask(get()), await client.ask(get()), first._connections, second._connections);
}, { by: 'uuu' });

add('it listens again, also after a port in use', async (run) => {
    const taken = await run.listen(net.createServer());
    const server = http.createServer(run.app).on('error', (err) => run.note(err.code));
    server.listen(taken.address().port, host);
    await once(server, 'error').catch(() => {});
    for (let i = 0; i < 3; i++) {
        await run.listen(server);
        const client = run.client(server);
        run.note(await client.ask(get()));
        const closed = once(server, 'close');
        server.close();
        await closed;
        await until(() => !client.isOpen, 'the connection');
        run.note(server.listening, server.address(), server._connections);
    }
}, { by: 'uuu' });

add('methods that were taken from it before it listens', async (run) => {
    const server = http.createServer(run.app);
    const { close, closeAllConnections, closeIdleConnections, getConnections } = server;
    await run.listen(server);
    const [idle, busy] = [run.client(server), run.client(server)];
    run.note(await idle.ask(get()));
    busy.socket.write('POST /b HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n1');
    await until(() => run.by.length === 2, 'the second request');
    const isClosed = once(server, 'close');
    close.call(server, (err) => run.note('closed', err));
    closeIdleConnections.call(server);
    await until(() => !idle.isOpen, 'the idle connection');
    run.note(busy.isOpen, await new Promise((resolve) => getConnections.call(server, (err, count) => resolve(count))));
    closeAllConnections.call(server);
    await isClosed;
    await until(() => !busy.isOpen, 'the other connection');
}, { by: 'uu' });

add('Symbol.asyncDispose', async (run) => {
    const server = await run.listen(http.createServer(run.app));
    const client = run.client(server);
    run.note(await client.ask(get()));
    await server[Symbol.asyncDispose]();
    run.note(server.listening, server._connections);
}, { by: 'u' });

/* What tools do that want to know of every event: patch emit(), of one server or of all */
for (const [name, target] of [['the server', (server) => server], ['http.Server.prototype', () => http.Server.prototype]]) {
    add(`emit() of ${name} is patched`, async (run) => {
        const server = http.createServer(run.app);
        const object = target(server);
        object.emit = function (event, ...args) {
            if (this === server) run.note(event, args.length, args[0]?.constructor.name, args.at(-1)?.req === args[0]);
            return net.Server.prototype.emit.call(this, event, ...args);
        };
        run.closers.push(() => delete object.emit);
        await run.listen(server);
        run.note(await run.client(server).ask(get('/', 'Connection: close\r\n')));
        const isClosed = once(server, 'close');
        server.close();
        await isClosed;
    }, { by: 'u' });
}

/* What comes before the application gets the request as node:http makes it, and what comes after it as the application has
 * made it */
add("listeners of 'request' around the application, and a function in between", async (run) => {
    const { app } = run;
    const see = (where) => (req, res) => run.note(where, typeof res.send, typeof req.get, 'ip' in req, req.app === undefined, req.res === undefined,
        Object.getPrototypeOf(req) === app.request, Object.getPrototypeOf(res) === app.response, req instanceof http.IncomingMessage, res instanceof http.ServerResponse);
    app.use('/', see('in it'));
    const server = await run.listen(http.createServer(app).on('request', see('after it')));
    run.note(await run.client(server).ask(get('/a')));
    server.prependListener('request', see('before it'));
    run.note(await run.client(server).ask(get('/b')));
    server.removeAllListeners('request').on('request', (req, res) => {
        see('in front')(req, res);
        app(req, res);
        see('behind')(req, res);
    });
    run.note(await run.client(server).ask(get('/c')));
}, { by: 'uuu' });

add('many listeners that remove themselves', async (run) => {
    const server = http.createServer(run.app);
    for (let i = 0; i < 3; i++) server.once('connection', () => run.note('connection', i));
    server.once('request', (req) => run.note('request', req.url));
    await run.listen(server);
    for (let i = 0; i < 2; i++) run.note(await run.client(server).ask(get('/', 'Connection: close\r\n')), server.listenerCount('connection'), server.listenerCount('request'));
}, { by: 'uu' });

/* ---- running them ---- */

async function notesOf(run, name) {
    try {
        await cases.find((one) => one.name === name).run(run);
    } catch (err) {
        run.note(`stopped: ${err.stack}`);
    }
    for (const close of run.closers) close();
    return run.notes;
}

/* Those that change what others use run alone */
const ALONE = /^apps of uWS|Server\.prototype is patched/;

async function main() {
    const part = process.argv[2] ?? '';
    const chosen = cases.filter(({ name }) => name.includes(part));
    let differences = 0;
    const compare = async ({ name, by, differs }) => {
        const [ours, express] = ALONE.test(name)
            ? [new Run(layer), new Run(express530)]
            : [new Run(layer), new Run(express530)];
        const runs = ALONE.test(name)
            ? [await notesOf(ours, name), await notesOf(express, name)]
            : await Promise.all([notesOf(ours, name), notesOf(express, name)]);
        try {
            if (differs === undefined) assert.deepStrictEqual(runs[0], runs[1]);
            else assert.notDeepStrictEqual(runs[0], runs[1], `no longer different: ${differs}`);
            if (by !== undefined) assert.strictEqual(ours.by, by, 'who served the requests (u: uWS, n: node:http)');
        } catch (err) {
            differences++;
            console.error(`Test failed: ${name}\n${err.message}\n`);
        }
    };
    const alone = chosen.filter(({ name }) => ALONE.test(name));
    const waiting = chosen.filter(({ name }) => !ALONE.test(name));
    await Promise.all(Array.from({ length: 12 }, async () => {
        while (waiting.length !== 0) await compare(waiting.shift());
    }));
    for (const one of alone) await compare(one);
    console.log(differences ? `${differences} of ${chosen.length} cases are different` : `All ${chosen.length} cases of servers made by http.createServer(app) passed`);
    process.exit(differences ? 1 : 0);
}

if (process.env.TAKE_OVER_CHILD !== undefined) {
    child();
} else {
    setTimeout(() => {
        console.error('Test failed: take-over.js did not finish');
        process.exit(1);
    }, 120000).unref();
    main();
}
