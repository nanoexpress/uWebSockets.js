/* Random lives of a server that the program makes itself, http.createServer(app), which uWS serves (src/express/take-over.js):
 * what a program does with a server, drawn from a seed. It sets properties, adds and removes listeners, listens, closes,
 * listens again, closes connections, also from within a request; and clients connect, ask for something in one piece or in
 * two, wait for the answer or not, stay and leave. Each life is led twice at the same time, with this package and with
 * Express on node:http: after each step what the clients got, what the program was told and how the server looks must be
 * the same. Not so are the order of the fields of a head and the chunks of a body, see answers(), and what is left out
 * below with its reason.
 * Run on Node, after the build copied src to dist: node take-over-random.js. SEED (default: a new one), LIVES (500), STEPS
 * (40). The life it names when it fails is led alone by SEED=<that> LIVES=1 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const net = require('net');

const ours = require('../../dist/index.js');
const express530 = require('express');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const LIVES = Number(process.env.LIVES ?? 500);
const STEPS = Number(process.env.STEPS ?? 40);
const AT_ONCE = 25;
const host = '127.0.0.1';
/* of the timeouts that the servers get below, in ms */
const SHORTEST_TIMEOUT = 3000;
const count = { steps: 0, requests: 0, byUws: 0, handedOver: 0, connections: 0, again: 0 };

/* Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* What a client got, as the answers to its requests: fields in the order of their names, bodies without their chunks */
function answers(bytes, methods) {
    const list = [];
    const asked = methods.values();
    for (let at = 0; at < bytes.length;) {
        const end = bytes.indexOf('\r\n\r\n', at);
        if (end === -1) return [...list, bytes.slice(at)];
        const [line, ...fields] = bytes.slice(at, end).split('\r\n');
        const field = (name) => fields.find((text) => text.toLowerCase().startsWith(`${name}: `))?.slice(name.length + 2);
        at = end + 4;
        const answer = [line, ...fields.filter((text) => !/^(?:Date|Content-Length|Transfer-Encoding): /.test(text)).sort()];
        list.push(answer);
        const status = line.slice(9, 12);
        if (status === '100') continue;
        const method = asked.next().value;
        if (status === '101' || (method === 'CONNECT' && status === '200')) {
            answer.push(`raw: ${bytes.slice(at)}`);
            return list;
        }
        if (method === 'HEAD' || status === '204' || status === '304') continue;
        if (field('transfer-encoding') === 'chunked') {
            let body = '';
            for (;;) {
                const size = Number.parseInt(bytes.slice(at), 16);
                if (Number.isNaN(size)) {
                    answer.push(`begun: ${body}`);
                    return list;
                }
                at = bytes.indexOf('\r\n', at) + 2;
                body += bytes.slice(at, at + size);
                at += size + 2;
                if (size === 0) break;
            }
            answer.push(`framed: ${body}`);
        } else if (field('content-length') !== undefined) {
            const length = Number(field('content-length'));
            answer.push(`framed: ${bytes.slice(at, at + length)}`);
            at += length;
        } else {
            answer.push(`to the end: ${bytes.slice(at)}`);
            return list;
        }
    }
    return list;
}

/* ---- one of the two programs, and its clients ---- */

class Client {
    constructor({ server }) {
        this.received = '';
        this.methods = [];
        /* the second half of a request that was sent in two, what it sent last where the connection has left HTTP, and whether
         * it asked for what closes it here alone, see SENDS_AWAY */
        this.rest = null;
        this.sentRaw = '';
        this.isSentAway = false;
        /* the request whose answer the program may hold back, and the events of which a listener was added while it was open */
        this.waitsFor = null;
        this.missed = new Set();
        this.wasToUpgrade = false;
        this.isLimited = server.maxHeadersCount !== null;
        this.events = [];
        /* what the program was told of it, when it has gone */
        this.closed = null;
        this.socket = net.connect(server.address().port, host);
        this.socket.setEncoding('latin1');
        this.socket.on('connect', () => { this.ports = `${this.socket.localPort} ${this.socket.remotePort}`; });
        this.socket.on('data', (data) => { this.received += data; });
        for (const name of ['end', 'close']) this.socket.on(name, () => this.events.push(name));
        this.socket.on('error', () => {});
    }

    get isOpen() {
        return !this.events.includes('close');
    }

    get isRaw() {
        return /^HTTP\/1\.1 (?:101|200 Connection)/.test(answers(this.received, this.methods).at(-1)?.[0]);
    }

    /* Whether there is an answer to all that it asked for */
    get isAnswered() {
        if (this.isRaw) return this.received.includes(this.sentRaw);
        const list = answers(this.received, this.methods).filter(([line]) => !line.startsWith('HTTP/1.1 100'));
        return list.length === this.methods.length && (list.length === 0 || /^(?:framed|to the end): /.test(list.at(-1).at(-1)) || this.methods.at(-1) === 'HEAD');
    }
}

class Life {
    constructor(express, way) {
        this.isOurs = express === ours;
        this.told = [];
        this.clients = [];
        /* what the program was told of each connection that is open, by its two ports, and of each request on it: two that come
         * at once uWS handles one after the other, and node:http at the same time */
        this.connections = new Map();
        this.sockets = new WeakMap();
        this.requests = new WeakMap();
        this.held = new Map();
        this.listeners = new Map();
        const app = this.app = this.application(express);
        this.server = ways[way](app).on('error', (err) => this.tell(`'error' ${err.code}`));
    }

    tell(what) {
        this.told.push(what);
    }

    of(socket) {
        if (!this.sockets.has(socket)) {
            const ports = `${socket.remotePort} ${socket.localPort}`;
            if (!this.connections.has(ports)) this.connections.set(ports, { told: [], requests: [] });
            this.sockets.set(socket, this.connections.get(ports));
        }
        return this.sockets.get(socket);
    }

    by(req) {
        if (!this.requests.has(req)) {
            const told = [];
            this.requests.set(req, told);
            this.of(req.socket).requests.push(told);
        }
        return this.requests.get(req);
    }

    application(express) {
        const app = express();
        app.use((req, res, next) => {
            const events = this.by(req);
            if (this.isOurs) {
                count.requests++;
                if (res._uws !== undefined) {
                    count.byUws++;
                } else {
                    this.of(req.socket).isNodes = true;
                    if (req.socket.constructor !== net.Socket) count.handedOver++;
                }
            }
            events.push(`${req.method} ${req.url}, ${req.rawHeaders.length / 2} fields, the same server: ${req.socket.server === this.server}`);
            for (const name of ['finish', 'close']) res.on(name, () => events.push(name));
            req.on('aborted', () => events.push('aborted')).on('error', () => {});
            next();
        });
        app.get('/', (req, res) => res.send('answer'));
        app.get('/held/:n', (req, res) => this.held.set(req.params.n, () => res.send(`held ${req.params.n}`)));
        app.get('/begun/:n', (req, res) => {
            res.write('first ');
            this.held.set(req.params.n, () => res.end(`second ${req.params.n}`));
        });
        app.post('/echo', express.json(), (req, res) => res.json(req.body));
        app.post('/length', (req, res) => {
            let length = 0;
            req.on('data', (data) => { length += data.length; });
            req.on('end', () => res.json({ length }));
        });
        app.post('/unread', (req, res) => res.status(202).end());
        app.get('/throws', () => { throw Object.assign(new Error('why'), { stack: 'Error: why' }); });
        app.get('/then/:does/:n', (req, res) => {
            res.send('done');
            this.does(req.params.does);
        });
        app.get('/first/:does/:n', (req, res) => {
            this.does(req.params.does);
            res.send('done');
        });
        return app;
    }

    /* What a program calls on its server */
    does(what) {
        const { server } = this;
        const result = (returned) => (returned === server ? 'the server' : returned);
        const isDone = (err) => this.tell(`${what}: ${err?.code ?? 'done'}`);
        try {
            if (what === 'listen') this.tell(`listen() gives ${result(server.listen(0, host))}`);
            else if (what === 'listen on a port in use') this.tell(`listen() gives ${result(server.listen(taken.address().port, host))}`);
            else if (what === 'close') this.tell(`close() gives ${result(server.close(isDone))}`);
            else if (what === 'dispose') server[Symbol.asyncDispose]().then(isDone, isDone);
            else this.tell(`${what}() gives ${result(server[what]())}`);
        } catch (err) {
            this.tell(`${what}: thrown ${err.code}`);
        }
    }

    /* Adds a listener as programs have them, or takes the last one off again */
    listener(event, isAdded, how, does) {
        const { server } = this;
        const list = this.listeners.get(event) ?? this.listeners.set(event, []).get(event);
        if (!isAdded) {
            if (list.length !== 0) server.removeListener(event, list.pop());
            return;
        }
        if (ANSWERS.has(event) && server.listenerCount(event) !== 0) return;
        const listener = LISTENERS[event](this, does);
        list.push(listener);
        server[how](event, listener);
        for (const client of this.clients) client.missed.add(event);
    }

    /* 'request' without the application: what engine.io does, and back */
    wrap(isWrapped) {
        this.server.removeAllListeners('request');
        const { app } = this;
        this.server.on('request', isWrapped ? (req, res) => app(req, res) : app);
    }

    async state() {
        const { server } = this;
        const connections = await new Promise((resolve) => server.getConnections((err, n) => resolve(err ?? n)));
        return {
            told: this.told,
            clients: this.clients.map((client) => {
                const got = answers(client.received, client.methods);
                const { told, requests } = client.closed ?? this.connections.get(client.ports) ?? {};
                return client.isSentAway ? { got, requests } : { got, requests, told, events: client.events };
            }),
            server: {
                connections, listening: server.listening, hasAddress: server.address() !== null, keys: Object.keys(server).sort(),
                values: PROPERTIES.map(([name]) => server[name]), listeners: server.eventNames().map(String).sort().map((name) => [name, server.listenerCount(name)]),
            },
        };
    }

    /* Whether all that the clients did has come to something: the server counts those that are open, and what they asked for
     * is answered, or held back */
    get isDone() {
        const open = this.clients.filter(({ isOpen }) => isOpen);
        return this.server._connections === open.length
            && open.every((client) => client.socket.destroyed || client.rest !== null || this.held.has(client.waitsFor) || client.isAnswered);
    }

    /* Grows with all that state() has, but without asking the server */
    get size() {
        let size = this.told.length;
        for (const { received, events } of this.clients) size += received.length + events.length;
        for (const { told, requests } of this.connections.values()) size += told.length + requests.flat().length;
        return size;
    }

    /* The system gives the port of a client that has gone to another one */
    putAside() {
        for (const client of this.clients) {
            if (client.isOpen || client.closed !== null) continue;
            client.closed = this.connections.get(client.ports) ?? {};
            this.connections.delete(client.ports);
        }
    }

    end() {
        for (const { socket } of this.clients) socket.destroy();
        this.server.closeAllConnections();
        this.server.close();
    }
}

/* ---- what there is to draw ---- */

class Own extends http.Server {}

const ways = {
    'http.createServer(app)': (app) => http.createServer(app),
    'http.createServer(app), again': (app) => http.createServer(app),
    'a function that calls it': (app) => http.createServer((req, res) => app(req, res)),
    'a listener of it': (app) => http.createServer().on('request', app),
    'a subclass': (app) => new Own(app),
    'with options of uWS': (app) => http.createServer({ keepAliveTimeout: 3000, requestTimeout: 100000, headersTimeout: 50000, keepAlive: true, keepAliveInitialDelay: 1000 }, app),
    'with an option of node:http alone': (app) => http.createServer({ insecureHTTPParser: true }, app),
};

/* (with the last of the last two node:http has the server) */
const PROPERTIES = [
    ['timeout', 0, 30000], ['keepAliveTimeout', 0, 5000, 3000, 72000], ['headersTimeout', 60000, 10000], ['requestTimeout', 0, 300000, 20000],
    ['maxConnections', undefined, null, null, 1, 3, 5], ['maxHeadersCount', null, null, null, 2], ['maxRequestsPerSocket', 0, 0, 0, 2],
];
if ('keepAliveTimeoutBuffer' in http.createServer()) PROPERTIES.push(['keepAliveTimeoutBuffer', 1000, 0]);

/* For each event that a program listens for, what makes a listener */
const LISTENERS = {
    request: (life) => (req) => life.by(req).push(`'request' ${req.url}`),
    connection: (life, does) => (socket) => {
        const events = life.of(socket).told;
        events.push("'connection'");
        /* (uWS does not tell whether the client has reset it) */
        socket.on('close', () => events.push('closed'));
        WITH_SOCKETS[does](socket, events);
    },
    upgrade: (life) => (req, socket, head) => {
        life.by(req).push(`'upgrade' ${req.url} ${head}`);
        echo(socket, 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    },
    connect: (life) => (req, socket, head) => {
        life.by(req).push(`'connect' ${req.url} ${head}`);
        echo(socket, 'HTTP/1.1 200 Connection Established\r\n\r\n');
    },
    checkContinue: (life) => (req, res) => {
        life.by(req).push(`'checkContinue' ${req.url}`);
        res.writeContinue();
        life.server.emit('request', req, res);
    },
    checkExpectation: (life) => (req, res) => {
        life.by(req).push(`'checkExpectation' ${req.headers.expect}`);
        res.writeHead(200).end('as you expect');
    },
    clientError: (life) => (err, socket) => {
        life.of(socket).told.push(`'clientError' ${err.code}`);
        if (socket.writable) socket.end('HTTP/1.1 400 Of the program\r\nConnection: close\r\n\r\n');
    },
    drop: (life) => () => life.tell("'drop'"),
    dropRequest: (life) => (req) => life.by(req).push(`'dropRequest' ${req.url}`),
    listening: (life) => () => life.tell("'listening'"),
    close: (life) => () => life.tell("'close'"),
    timeout: (life) => () => life.tell("'timeout'"),
};

/* With a listener for one of these node:http has the server: they are drawn less often */
const FOR_NODE = new Set(['clientError', 'checkContinue', 'timeout']);
const EVENTS = Object.keys(LISTENERS).flatMap((event) => (FOR_NODE.has(event) ? [event] : [event, event, event, event]));

/* What a listener of 'connection' does with the socket: most do no more than to keep it */
const WITH_SOCKETS = {
    keeps: () => {},
    tunes: (socket) => socket.setNoDelay(true).setKeepAlive(true, 5000),
    refuses: (socket) => socket.destroy(),
    'refuses in words': (socket) => socket.end('HTTP/1.1 503 Of the program\r\nConnection: close\r\n\r\n'),
    'writes at once': (socket) => socket.write('HTTP/1.1 100 Continue\r\n\r\n'),
    'lets it wait': (socket) => setImmediate(() => socket.pause().resume()),
    reads: (socket, events) => {
        let length = 0;
        socket.on('data', (data) => { length += data.length; });
        socket.on('close', () => events.push(`${length} bytes`));
    },
    'wants its end': (socket, events) => socket.on('end', () => events.push('ended')),
    'wants its errors': (socket, events) => socket.on('error', (err) => events.push(err.code)),
};
const KEEPS = Array(16).fill('keeps');

/* Those that answer, of which one is enough */
const ANSWERS = new Set(['upgrade', 'connect', 'checkContinue', 'checkExpectation', 'clientError']);

function echo(socket, head) {
    socket.on('error', () => {}).on('end', () => socket.end()).on('data', (data) => socket.write(data));
    socket.write(head);
}

const CALLS = ['close', 'closeAllConnections', 'closeIdleConnections', 'dispose', 'listen', 'listen on a port in use', 'ref', 'unref'];

/* What a client sends, with the number of the step in it: the method and the bytes */
const fields = 'Host: x\r\n';
const REQUESTS = {
    plain: () => ['GET', `GET / HTTP/1.1\r\n${fields}\r\n`],
    'with more fields': () => ['GET', `GET / HTTP/1.1\r\n${fields}A: 1\r\nB: 2\r\nC: 3\r\n\r\n`],
    'HTTP/1.0': () => ['GET', `GET / HTTP/1.0\r\n${fields}\r\n`],
    last: () => ['GET', `GET / HTTP/1.1\r\n${fields}Connection: close\r\n\r\n`],
    head: () => ['HEAD', `HEAD / HTTP/1.1\r\n${fields}\r\n`],
    held: (n) => ['GET', `GET /held/${n} HTTP/1.1\r\n${fields}\r\n`],
    begun: (n) => ['GET', `GET /begun/${n} HTTP/1.1\r\n${fields}\r\n`],
    json: () => ['POST', `POST /echo HTTP/1.1\r\n${fields}Content-Type: application/json\r\nContent-Length: 13\r\n\r\n{"a":[1,2,3]}`],
    chunks: () => ['POST', `POST /length HTTP/1.1\r\n${fields}Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n3\r\nyou\r\n0\r\n\r\n`],
    long: () => ['POST', `POST /length HTTP/1.1\r\n${fields}Content-Length: 100000\r\n\r\n${'x'.repeat(100000)}`],
    unread: () => ['POST', `POST /unread HTTP/1.1\r\n${fields}Content-Length: 4\r\n\r\nbody`],
    missing: () => ['GET', `GET /missing HTTP/1.1\r\n${fields}\r\n`],
    throws: () => ['GET', `GET /throws HTTP/1.1\r\n${fields}\r\n`],
    expects: () => ['POST', `POST /length HTTP/1.1\r\n${fields}Expect: 100-continue\r\nContent-Length: 2\r\n\r\nok`],
    'expects more': () => ['POST', `POST /length HTTP/1.1\r\n${fields}Expect: more\r\nContent-Length: 2\r\n\r\nok`],
    upgrade: () => ['GET', `GET / HTTP/1.1\r\n${fields}Connection: Upgrade\r\nUpgrade: x\r\n\r\n`],
    connect: () => ['CONNECT', `CONNECT there:80 HTTP/1.1\r\n${fields}\r\n`],
    nonsense: () => ['GET', 'NONSENSE\r\n\r\n'],
};
/* node:http does not count a connection as idle before the handler of its request has returned. uWS knows no difference
 * between that and answered, and closes it, when the answer is sent: after these the client leaves anyway */
const SENDS_AWAY = new Set(['then close', 'then closeIdleConnections', 'then dispose']);
/* What a handler has the server do, after its answer and before it */
for (const does of CALLS) {
    REQUESTS[`then ${does}`] = (n) => ['GET', `GET /then/${encodeURIComponent(does)}/${n} HTTP/1.1\r\n${fields}\r\n`];
    REQUESTS[`first ${does}`] = (n) => ['GET', `GET /first/${encodeURIComponent(does)}/${n} HTTP/1.1\r\n${fields}\r\n`];
}
/* A response that is ended after that is 'aborted' for node:http, and here 'finish'ed. The client gets neither */
delete REQUESTS['first closeAllConnections'];
const NAMES = Object.keys(REQUESTS);
const CALLING = /^(?:then|first) /;

/* What is sent in one piece: the parser of Node refuses nonsense before all of it has come, and a listener of
 * 'checkContinue' that is added before the rest comes has the client told twice, see asks() */
const IN_ONE = new Set(['nonsense', 'expects', ...SENDS_AWAY]);

/* Of two requests that come at once: node:http refuses what comes after the last one, and answers 400 in place of both; its
 * handlers run while an answer is held back, where uWS waits for that; it loses the answer to the first when the second
 * closes the connection before that is out, writes it after its own 101 when the second is an upgrade, or does not answer
 * the second when the first does; and what comes with an upgrade or a CONNECT that no one listens for it never answers, and
 * takes no offence at nonsense later. When both call something on the server, the first has all it leads to happen before
 * the second here. And on a stream that is no socket of its own, as it gets from uWS, it can write the head of the second
 * answer before the '100 Continue' that waits for the first to end */
const NOTHING_AFTER = new Set(['HTTP/1.0', 'last', 'nonsense', 'held', 'begun', 'upgrade', 'connect', 'then closeAllConnections']);
const NOTHING_BEFORE = new Set(['connect', 'upgrade', 'nonsense', 'expects', 'then closeAllConnections']);

/* Whether uWS had the connection of a client before there was a listener for 'clientError': node:http gets it with the next
 * request, and until then no one is told of its errors */
function isUntold(i, ours) {
    const client = ours.clients[i];
    return client.missed.has('clientError') && !ours.connections.get(client.ports)?.isNodes;
}

/* What there is for a client to ask. When uWS may have the connection and node:http is to have the request, it is told
 * '100 Continue' by both */
function asks(i, ours) {
    const { server, connections } = ours;
    const client = ours.clients[i];
    const mayBeTwo = !connections.get(client.ports)?.isNodes && ([...FOR_NODE].some((event) => client.missed.has(event)) || server.maxRequestsPerSocket !== 0);
    return NAMES.filter((name) => !(name === 'nonsense' && (client.wasToUpgrade || isUntold(i, ours))) && !(name === 'expects' && mayBeTwo));
}

/* Each step by its name: how often, what is drawn for it from a life as it is, that on node:http (undefined where it makes
 * no sense), and what it does to each of the two */
const STEP_KINDS = {
    connect: [16, (life) => (life.server.listening && life.clients.length < 8 ? [] : undefined), (life) => {
        life.clients.push(new Client(life));
    }],
    request: [60, (life, pick, ours) => {
        const i = pick(life.clients.keys());
        const client = life.clients[i];
        if (client === undefined || !client.isOpen || client.isRaw || client.rest !== null || life.held.has(client.waitsFor)) return undefined;
        const names = asks(i, ours);
        const sent = [pick(names)];
        if (pick(8) === 0 && !NOTHING_AFTER.has(sent[0]) && !client.isLimited) {
            sent.push(pick(names.filter((name) => !NOTHING_BEFORE.has(name) && !(CALLING.test(name) && CALLING.test(sent[0])))));
        }
        return [i, sent, pick(6) === 0 && !isUntold(i, ours) && !client.wasToUpgrade && !sent.some((name) => IN_ONE.has(name))];
    }, (life, n, i, sent, inTwo) => {
        const client = life.clients[i];
        let bytes = '';
        sent.forEach((name, k) => {
            const id = `${n}${'ab'[k]}`;
            const [method, text] = REQUESTS[name](id);
            client.methods.push(method);
            client.waitsFor = id;
            bytes += text;
        });
        const half = inTwo ? Math.floor(bytes.length * 0.6) : bytes.length;
        client.rest = inTwo ? bytes.slice(half) : null;
        client.isSentAway = sent.some((name) => SENDS_AWAY.has(name));
        client.wasToUpgrade ||= sent.includes('upgrade');
        client.socket.write(bytes.slice(0, half), 'latin1');
    }],
    rest: [10, (life, pick) => {
        const i = pick(life.clients.keys());
        return life.clients[i]?.isOpen && life.clients[i].rest !== null ? [i] : undefined;
    }, (life, n, i) => {
        const client = life.clients[i];
        client.socket.write(client.rest, 'latin1');
        client.rest = null;
    }],
    answer: [14, (life, pick) => (life.held.size === 0 ? undefined : [pick(life.held.keys())]), (life, n, id) => {
        life.held.get(id)?.();
        life.held.delete(id);
    }],
    raw: [6, (life, pick) => {
        const i = pick(life.clients.keys());
        return life.clients[i]?.isOpen && life.clients[i].isRaw ? [i] : undefined;
    }, (life, n, i) => {
        const client = life.clients[i];
        client.sentRaw = `raw ${n};`;
        client.socket.write(client.sentRaw);
    }],
    leave: [6, (life, pick, ours) => {
        const i = pick(life.clients.keys());
        if (!life.clients[i]?.isOpen) return undefined;
        if (!isUntold(i, ours)) return [i, pick(['end', 'destroy', 'resetAndDestroy'])];
        return life.clients[i].rest === null ? [i, pick(['end', 'destroy'])] : undefined;
    }, (life, n, i, how) => life.clients[i].socket[how]()],
    set: [10, (life, pick) => {
        const [name, ...values] = pick(PROPERTIES);
        /* (an answer says the one there was when its request came, and here the one there is) */
        const isLate = life.held.size !== 0 || life.clients.some(({ rest }) => rest !== null);
        return name === 'keepAliveTimeout' && isLate ? undefined : [name, pick(values)];
    }, (life, n, name, value) => { life.server[name] = value; }],
    setTimeout: [1, () => [], (life) => {
        life.server.setTimeout(40000, () => life.tell('timed out'));
        for (const client of life.clients) client.missed.add('timeout');
    }],
    listener: [12, (life, pick) => {
        const [event, isAdded, how] = [pick(EVENTS), pick(3) !== 0, pick(['on', 'prependListener', 'once'])];
        if (event !== 'connection') return [event, isAdded, how];
        const does = pick([...Object.keys(WITH_SOCKETS), ...KEEPS]);
        /* (node:http has its own listener read the connection past one that is before it) */
        return [event, isAdded, does === 'reads' ? 'on' : how, does];
    }, (life, n, ...args) => life.listener(...args)],
    wrap: [2, (life, pick) => [pick(2) === 0], (life, n, isWrapped) => life.wrap(isWrapped)],
    emit: [2, (life, pick) => [pick(2) === 0], (life, n, isPatched) => {
        const { server } = life;
        delete server.emit;
        if (!isPatched) return;
        const { emit } = server;
        server.emit = function (event, ...args) {
            if (event === 'request') life.by(args[0]).push(`emit() ${args[0].url}`);
            return emit.call(this, event, ...args);
        };
    }],
    setting: [1, (life, pick) => [pick(2) === 0], (life, n, isNode) => life.app.set('node http', isNode)],
    call: [12, (life, pick) => [pick(CALLS)], (life, n, what) => life.does(what)],
};
const DRAWN = Object.entries(STEP_KINDS).flatMap(([name, [weight]]) => Array(weight).fill(name));

function draw(random, [ours, life]) {
    const pick = (from) => {
        if (typeof from === 'number') return Math.floor(random() * from);
        const list = [...from];
        return list[Math.floor(random() * list.length)];
    };
    for (;;) {
        const name = life.server.listening || random() < 0.5 ? pick(DRAWN) : 'call';
        const args = STEP_KINDS[name][1](life, pick, ours);
        if (args !== undefined) return [name, ...args];
    }
}

/* ---- leading them ---- */

let taken;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Both are done, and nothing more has come for some turns of the loop that the clients and the servers are in. When one is
 * never done, they are compared as they are */
async function settled(lives) {
    for (const end = Date.now() + 2000; Date.now() < end && !lives.every((life) => life.isDone);) await sleep(1);
    const size = () => lives.reduce((sum, life) => sum + life.size, 0);
    for (let last = -1, same = 0; same < 4;) {
        await sleep(1);
        const now = size();
        same = now === last ? same + 1 : 0;
        last = now;
    }
}

/* What is different between the two, undefined when nothing is */
async function difference(lives) {
    for (let i = 0; ; i++) {
        const [actual, expected] = await Promise.all(lives.map((life) => life.state()));
        try {
            assert.deepStrictEqual(actual, expected);
            return undefined;
        } catch (err) {
            if (i === 20) return err.message;
            await sleep(50);
        }
    }
}

async function lead(seed, again = 0) {
    const began = Date.now();
    const random = generator(seed);
    const way = Object.keys(ways)[Math.floor(random() * Object.keys(ways).length)];
    const lives = [new Life(ours, way), new Life(express530, way)];
    const steps = [];
    let what;
    for (let n = 0; n < STEPS && what === undefined; n++) {
        const step = draw(random, lives);
        steps.push(step);
        const [name, ...args] = step;
        for (const life of lives) STEP_KINDS[name][2](life, n, ...args);
        await settled(lives);
        for (const client of lives.flatMap((life) => life.clients)) {
            if (client.isSentAway && client.rest === null) client.socket.destroy();
        }
        await settled(lives);
        what = await difference(lives);
        for (const life of lives) life.putAside();
        count.steps++;
    }
    count.connections += lives[0].clients.length;
    for (const life of lives) life.end();
    if (what === undefined) return true;
    /* on a busy machine connections have timed out by now, which uWS sees up to 8 s later than node:http */
    if (Date.now() - began > SHORTEST_TIMEOUT && again < 5) {
        count.again++;
        return lead(seed, again + 1);
    }
    console.error(`Test failed: the life of SEED=${seed}, ${way}:\n${steps.map((step, n) => `  ${n} ${JSON.stringify(step)}`).join('\n')}\n${what}\n`);
    return false;
}

async function main() {
    taken = net.createServer().listen(0, host);
    await sleep(20);
    let next = 0;
    let failures = 0;
    const leader = async () => {
        while (next < LIVES && failures < 5) if (!await lead(SEED + next++)) failures++;
    };
    await Promise.all(Array.from({ length: AT_ONCE }, leader));
    console.log(`SEED=${SEED}: ${next} servers, ${count.steps} steps, ${count.connections} connections, ${count.requests} requests, ${count.byUws} of them served by uWS, `
        + `${count.handedOver} by node:http on a connection that uWS had; ${count.again} lives led again`);
    console.log(failures ? `${failures} random lives of a server differ` : 'All random lives of a server are the same');
    process.exit(failures ? 1 : 0);
}

setTimeout(() => {
    console.error('Test failed: take-over-random.js did not finish');
    process.exit(1);
}, 600000).unref();

main();
