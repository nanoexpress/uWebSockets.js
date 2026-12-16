/* What tools that trace a server of node:http learn of one that app.listen() returned. They subscribe to its diagnostics
 * channels or patch emit() of http.Server, and keep the trace of a request in an AsyncLocalStorage. Each probe runs in a
 * process of its own on Express over node:http and on this package, and what it gives is compared: the messages of the
 * channels, the AsyncLocalStorage of everything that is called back, and the spans that OpenTelemetry, dd-trace and
 * Sentry make of the same requests to the same application. The tools are test dependencies, and a probe is skipped when
 * its tool is not installed. They export to memory: nothing is sent.
 * Run with each engine, after the build copied src to dist: node tracing.js, bun tracing.js [--only <text in the name>],
 * with CREATE_SERVER=1 for the server of http.createServer(app) in place of that of app.listen().
 * Express runs on Node for both. The node:http of Bun publishes nothing on the channels, and so does this package there */
const { spawn } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');
const dc = require('diagnostics_channel');
const events = require('events');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { listeningAsTold } = require('./compat/lib/create-server.js');

const host = '127.0.0.1';
const keyFile = path.join(__dirname, '..', '..', 'uWebSockets', 'misc', 'key.pem');
const certFile = path.join(__dirname, '..', '..', 'uWebSockets', 'misc', 'cert.pem');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = (emitter, name) => new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

const { ENGINE, PROBE } = process.env;
const onExpress = ENGINE === 'reference';
/* also where Express runs to compare with it */
const forBun = process.versions.bun !== undefined || process.env.FOR_BUN !== undefined;
/* loaded by the probes, once their tool is: that is how tools are used */
const loadExpress = () => listeningAsTold(require(onExpress ? 'express' : '../../dist/index.js'));

/* ---- what the probes have in common ---- */

/* Serves the application with app.listen(), over TLS on an SSLApp, where Express takes https.createServer(app) */
async function serve(express, app, secure = false) {
    let server;
    if (!secure) server = app.listen(0, host);
    /* (required here, as a tool patches what is required after it) */
    else if (onExpress) server = require('https').createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, app).listen(0, host);
    else server = app.listen(express.SSLApp({ key_file_name: keyFile, cert_file_name: certFile }), 0, host);
    await event(server, 'listening');
    return server;
}

/* Sends a request on a connection of its own, which no tool traces, and waits until all is over. The status line */
async function send(server, method, pathname, { headers = {}, body = '', parts = [body], leaves = false } = {}) {
    const { port } = server.address();
    const secure = server instanceof https.Server || server._ssl;
    const socket = secure ? tls.connect({ host, port, rejectUnauthorized: false }) : net.connect(port, host);
    let received = '';
    let isOver = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('close', () => { isOver = true; });
    const length = parts.join('').length;
    const fields = { Host: 'example.com:8080', 'User-Agent': 'tests', Connection: 'close', ...headers, ...(length ? { 'Content-Length': length } : {}) };
    const head = Object.entries(fields).map(([name, value]) => `${name}: ${value}\r\n`).join('');
    socket.write(`${method} ${pathname} HTTP/1.1\r\n${head}\r\n${parts[0]}`);
    for (const part of parts.slice(1)) {
        await wait(15);
        socket.write(part);
    }
    if (leaves) {
        await wait(30);
        socket.destroy();
    }
    for (let i = 0; i < 400 && !isOver; i++) await wait(5);
    await wait(20);
    return received.split('\r\n')[0];
}

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const PARENT_ID = 'b7ad6b7169203331';
const json = { headers: { 'Content-Type': 'application/json' } };

/* The application the tools trace. where(text) notes the span that is active, inSpan(fn) calls fn in a span of its own */
function tracedApplication(express, where, inSpan) {
    const app = express();
    app.set('env', 'test');
    app.use(function logger(req, res, next) {
        where('in a middleware');
        res.on('finish', () => where('in a listener of "finish"'));
        next();
    });
    app.get('/plain', (req, res) => {
        where('in the handler');
        res.send('answer');
    });
    const users = express.Router();
    users.get('/:id', async function show(req, res) {
        await null;
        where('after an await');
        await wait(2);
        where('after a timer');
        inSpan(() => where('in a span of the handler'));
        res.json({ id: req.params.id });
    });
    app.use('/users', users);
    app.post('/body', express.json(), (req, res) => {
        where('after a body parser');
        res.status(201).json(req.body);
    });
    app.get('/parts', (req, res) => {
        res.write('one ');
        setTimeout(() => res.end('two'), 2);
    });
    app.get('/thrown', () => {
        throw new Error('thrown');
    });
    app.get('/rejected', async () => {
        throw new TypeError('rejected');
    });
    app.get('/unanswered', () => {});
    return app;
}

const failed = (where) => (err, req, res, next) => {
    where('in an error handler');
    res.status(500).send('failed');
};

const tracedRequests = (traceHeaders) => [
    ['GET', '/plain?q=1'],
    ['GET', '/users/7', { headers: traceHeaders }],
    ['POST', '/body', { ...json, body: '{"a":1}' }],
    ['POST', '/body', { ...json, parts: ['{"a"', ':1}'] }],
    ['HEAD', '/plain'],
    ['GET', '/parts'],
    ['GET', '/none'],
    ['GET', '/thrown'],
    ['GET', '/rejected'],
    ['GET', '/unanswered', { leaves: true }],
];

/* What a tool made of each request: told() gives the lines, reset() forgets them */
async function traced(server, seen, traceHeaders, told, reset) {
    const lines = [];
    for (const [method, pathname, options] of tracedRequests(traceHeaders)) {
        reset();
        seen.length = 0;
        lines.push(`${method} ${pathname}: ${await send(server, method, pathname, options)}`, ...(await told()).map((line) => `  ${line}`), ...seen.map((line) => `  ${line}`));
    }
    return lines;
}

/* The attributes of a span in lines; ports are of the moment */
const attributesOf = (attributes) => Object.keys(attributes).sort()
    .map((key) => `  ${key}: ${/port$/.test(key) && attributes[key] > 10000 ? 'a port' : JSON.stringify(attributes[key])}`);

/* ---- the probes ---- */

const probes = {};

/* ---- the channels and emit() ---- */

const CHANNELS = forBun ? [] : ['net.server.socket', 'http.server.response.created', 'http.server.request.start', 'http.server.response.finish'];

/* Answers of all kinds, and the request each was made for */
function plainApplication(express, calls) {
    const app = express();
    app.set('env', 'test');
    const handled = (req, res) => {
        calls.push({ req, res });
        return res;
    };
    app.get('/', (req, res) => handled(req, res).send('answer'));
    app.get('/later', (req, res) => setTimeout(() => handled(req, res).send('later'), 2));
    app.get('/parts', (req, res) => {
        handled(req, res).write('one ');
        setTimeout(() => res.end('two'), 2);
    });
    app.post('/body', express.json(), (req, res) => handled(req, res).json(req.body));
    app.get('/thrown', (req, res) => {
        handled(req, res);
        throw new Error('thrown');
    });
    app.get('/unanswered', handled);
    return app;
}

const plainRequests = [
    ['GET', '/'],
    ['GET', '/later'],
    ['GET', '/parts'],
    ['HEAD', '/'],
    ['OPTIONS', '/'],
    ['GET', '/none'],
    ['GET', '/thrown'],
    ['POST', '/body', { ...json, body: '{"a":1}' }],
    ['POST', '/body', { ...json, parts: ['{"a"', ':1}'] }],
    ['POST', '/body', { headers: { ...json.headers, Expect: '100-continue' }, body: '{}' }],
    ['POST', '/body', { headers: { ...json.headers, Expect: 'something' }, body: '{}' }],
    ['GET', '/unanswered', { leaves: true }],
];

for (const secure of [false, true]) {
    const scheme = secure ? 'https' : 'http';

    /* Between the messages: the events that a patched emit() sees on the server, and on a response no one listens to */
    probes[`the channels, and what a patched emit() sees, over ${scheme}`] = { async run() {
        const seen = [];
        let server;
        let calls = [];
        /* on Node the channel of net has the socket below that of TLS, for which there is none here */
        const isOf = (message, { req, res }) => Object.entries({ request: req, response: res, socket: req.socket, server })
            .every(([key, value]) => message[key] === undefined || message[key] === value || (onExpress && secure && message.socket instanceof net.Socket && !message.request));
        for (const name of CHANNELS) {
            dc.subscribe(name, (message) => {
                const { remoteAddress } = message.socket ?? message.request.socket;
                seen.push(() => `${name} { ${Object.keys(message)} }, ${calls.length === 0 || isOf(message, calls[0]) ? 'of this request' : 'OF ANOTHER'}, from ${remoteAddress}`);
            });
        }
        const patch = (what, prototype, names) => {
            const { emit } = prototype;
            prototype.emit = function (name, ...args) {
                if (names.includes(name)) seen.push(() => `${what} emit('${name}', ${args.map((arg) => (arg === calls[0]?.req ? 'req' : arg === calls[0]?.res ? 'res' : typeof arg))})`);
                return emit.call(this, name, ...args);
            };
        };
        /* (that of https first: on Bun it inherits from the other) */
        patch('https.Server', https.Server.prototype, ['request', 'listening']);
        patch('http.Server', http.Server.prototype, ['request', 'listening']);
        patch('http.ServerResponse', http.ServerResponse.prototype, ['finish', 'close']);
        const express = loadExpress();
        server = await serve(express, plainApplication(express, calls), secure);
        const lines = seen.splice(0).map((line) => line());
        for (const [method, pathname, options] of plainRequests) {
            calls.length = 0;
            const status = await send(server, method, pathname, options);
            lines.push(`${method} ${pathname}: ${status}`, ...seen.splice(0).map((line) => `  ${line()}`));
        }
        return lines;
    } };
}

probes['each channel alone, from the subscription to its end'] = { async run() {
    const express = loadExpress();
    const server = await serve(express, plainApplication(express, []));
    const told = {};
    for (const name of CHANNELS) {
        const seen = told[name] = [];
        const listener = ({ request, socket = request?.socket }, channel) => seen.push(`${channel}: ${socket ? socket.remoteAddress : 'no socket'}`);
        await send(server, 'GET', '/');
        dc.subscribe(name, listener);
        await send(server, 'GET', '/');
        await send(server, 'GET', '/later');
        dc.unsubscribe(name, listener);
        await send(server, 'GET', '/');
    }
    return told;
} };

/* As Sentry does it, from the message; and what it returns, whether someone listens */
probes['emit() replaced on the server itself'] = { async run() {
    const express = loadExpress();
    const seen = [];
    const server = await serve(express, plainApplication(express, []));
    const original = server.emit;
    server.emit = function (name, ...args) {
        const returned = original.call(this, name, ...args);
        seen.push(`${name}: ${returned}, ${this === server}`);
        return returned;
    };
    await send(server, 'GET', '/');
    server.removeAllListeners('request');
    server.on('request', (req, res) => res.end('of another listener'));
    await send(server, 'GET', '/');
    server.emit = original;
    await send(server, 'GET', '/');
    return [...seen.filter((line) => line.startsWith('request')), Object.keys(server).includes('emit')];
} };

probes['an instance of http.Server'] = { async run() {
    const express = loadExpress();
    const calls = [];
    const server = await serve(express, plainApplication(express, calls));
    await send(server, 'GET', '/');
    return [server instanceof http.Server, calls[0].req.socket.server instanceof http.Server];
} };

/* What http.Server.prototype has, engine by engine, is here: the one with a name that is missing in it fails */
probes['every member of http.Server.prototype'] = {
    expected: 'all known',
    async run() {
        const known = ['constructor', 'close', 'closeAllConnections', 'closeIdleConnections', 'setTimeout', String(Symbol.asyncDispose), 'Symbol(nodejs.rejection)'];
        const bun = ['listening', 'ref', 'unref', 'getConnections', 'address', 'listen'];
        /* Bun's server reaches its own state by these */
        const bunInternal = ['Symbol(IncomingMessage)', 'Symbol(ServerResponse)', 'Symbol(http.server.connectionsCheckingInterval)', 'Symbol(kRealListen)'];
        const express = loadExpress();
        const server = express().listen(0, host);
        await event(server, 'listening');
        const names = Reflect.ownKeys(http.Server.prototype).map(String);
        const unknown = names.filter((name) => ![...known, ...(process.versions.bun ? [...bun, ...bunInternal] : [])].includes(name));
        return unknown.length === 0 ? 'all known' : unknown;
    },
};

/* The two of them that are Node's: they go by other members, of this package's own */
probes['await using, and what an async listener of "request" rejects with'] = { async run() {
    events.captureRejections = true;
    const express = loadExpress();
    const app = express();
    const server = await serve(express, app);
    server.removeListener('request', app);
    server.on('request', async (req, res) => {
        res.setHeader('X-Secret', 'yes');
        throw new Error('rejected');
    });
    const status = await send(server, 'GET', '/');
    const closed = event(server, 'close');
    await server[Symbol.asyncDispose]();
    await closed;
    return [status, server.listening];
} };

/* ---- AsyncLocalStorage ---- */

/* Where Express has the store of the request, this package must have it: it may have it where Express has not, as
 * after enterWith() in the events of a body, from Node 24 on. The store of another request is wrong everywhere */
function lessContext(reference, target) {
    const problems = [];
    for (const [what, store] of Object.entries(target)) if (store === 'of another') problems.push(`${what}: of another request`);
    for (const [what, store] of Object.entries(reference)) if (store === 'its own' && target[what] !== 'its own') problems.push(`${what}: ${target[what]}`);
    return problems;
}

/* How the store gets there: a middleware that calls next() in run(), one that calls enterWith(), or a patched emit() as a tool has */
for (const way of ['run', 'enterWith', 'emit']) {
    probes[`AsyncLocalStorage, ${way === 'emit' ? 'run() around a patched emit()' : `${way}() in a middleware`}`] = { compare: lessContext, async run() {
        const storage = new AsyncLocalStorage();
        const seen = {};
        let count = 0;
        let request = '';
        const see = (what) => {
            const store = storage.getStore();
            seen[`${request}, ${what}`] = store === undefined ? 'none' : store === count ? 'its own' : 'of another';
        };
        if (way === 'emit') {
            const { emit } = http.Server.prototype;
            http.Server.prototype.emit = function (name, ...args) {
                return name === 'request' ? storage.run(++count, () => emit.call(this, name, ...args)) : emit.call(this, name, ...args);
            };
        }
        const express = loadExpress();
        const app = express();
        app.set('env', 'test');
        if (way === 'run') app.use((req, res, next) => storage.run(++count, next));
        if (way === 'enterWith') {
            app.use((req, res, next) => {
                see('before enterWith()');
                storage.enterWith(++count);
                next();
            });
        }
        const watch = (req, res) => {
            see('the handler');
            for (const name of ['end', 'close', 'error', 'aborted']) req.on(name, () => see(`"${name}" of req`));
            for (const name of ['prefinish', 'finish', 'close', 'drain']) res.on(name, () => see(`"${name}" of res`));
        };
        app.get('/plain', (req, res) => {
            watch(req, res);
            res.end('answer', () => see('the callback of end()'));
        });
        app.get('/later', async (req, res) => {
            watch(req, res);
            await null;
            see('after an await');
            await new Promise((resolve) => setImmediate(resolve));
            see('after setImmediate()');
            process.nextTick(() => see('process.nextTick()'));
            queueMicrotask(() => see('queueMicrotask()'));
            setTimeout(() => {
                see('a timer');
                res.write('a', () => see('the callback of write()'));
                res.end('b');
            }, 2);
        });
        /* 'drain', and all that comes after it */
        app.get('/large', (req, res) => {
            watch(req, res);
            res.write(Buffer.alloc(8e6), () => see('the callback of a write() that waits'));
            res.once('drain', () => res.end());
        });
        app.get('/file', (req, res) => {
            watch(req, res);
            res.sendFile(__filename, () => see('the callback of sendFile()'));
        });
        for (const parser of ['json', 'urlencoded', 'raw', 'text']) {
            app.post(`/${parser}`, express[parser]({ type: () => true }), (req, res) => {
                watch(req, res);
                res.send('parsed');
            });
        }
        app.post('/refused', express.json({ type: () => true }));
        app.post('/data', (req, res) => {
            watch(req, res);
            req.once('data', () => see('the first "data" of req'));
            req.on('data', () => see('"data" of req'));
            req.on('end', () => res.end('read'));
        });
        app.post('/unread', (req, res) => {
            watch(req, res);
            res.end('not read');
        });
        app.post('/for-await', async (req, res) => {
            watch(req, res);
            for await (const chunk of req) see(`a chunk of for await (${typeof chunk})`);
            see('after for await');
            res.end('read');
        });
        app.post('/pipe', (req, res) => {
            watch(req, res);
            req.pipe(res);
        });
        app.get('/unanswered', (req, res) => watch(req, res));
        app.get('/timeout', (req, res) => {
            watch(req, res);
            res.setTimeout(10, () => {
                see('the callback of setTimeout()');
                res.end('late');
            });
        });
        app.get('/thrown', () => {
            throw new Error('thrown');
        });
        app.use((err, req, res, next) => {
            see('an error handler');
            res.status(500).end();
        });
        const server = await serve(express, app);
        const requests = [['GET', '/plain'], ['GET', '/later'], ['GET', '/large'], ['GET', '/file'], ['GET', '/timeout'], ['GET', '/thrown'], ['GET', '/unanswered', { leaves: true }]];
        for (const pathname of ['/json', '/urlencoded', '/raw', '/text', '/refused', '/data', '/unread', '/for-await', '/pipe']) {
            const body = pathname === '/refused' ? '{"a":' : '{"a":1}';
            requests.push(['POST', pathname, { body }], ['POST', pathname, { parts: [body.slice(0, 2), body.slice(2)] }]);
        }
        for (const [method, pathname, options] of requests) {
            request = `${method} ${pathname}${options?.parts ? ' in parts' : ''}`;
            await send(server, method, pathname, options);
        }
        return seen;
    } };
}

/* ---- the channel of the router ---- */

const ROUTER_EVENTS = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'];

/* All of its messages, their fields and order, and the stores bound to them, for handlers of every kind */
probes['express.router.request'] = { async run() {
    const channel = dc.tracingChannel('express.router.request');
    const storage = new AsyncLocalStorage();
    channel.start.bindStore(storage, ({ handler }) => `start of ${handler.name}`);
    channel.asyncStart.bindStore(storage, ({ handler }) => `asyncStart of ${handler.name}`);
    const seen = [];
    let calls = new Map();
    const text = (value) => (value instanceof Error ? `${value.name}: ${value.message}` : value instanceof http.ServerResponse ? 'a response' : String(JSON.stringify(value)));
    for (const name of ROUTER_EVENTS) {
        channel[name].subscribe((message) => {
            if (!calls.has(message)) calls.set(message, calls.size + 1);
            const { req, res, layer, handler, ...rest } = message;
            seen.push(`  ${name} ${calls.get(message)} ${handler.name}, ${layer.name} ${layer.rawPath}, ${Object.entries(rest).map(([key, value]) => `${key} ${key === 'route' ? value : text(value)}`).join(', ')}, ${req.url} ${res.req === req}`);
        });
    }
    const runs = (name) => seen.push(`  ${name} runs in "${storage.getStore()}"`);
    const express = loadExpress();
    const app = express();
    app.set('env', 'test');
    app.use(function first(req, res, next) {
        runs('first');
        next();
    });
    app.use(async function second(req, res, next) {
        await null;
        runs('second');
        next();
        return 'of second';
    });
    app.param('id', function known(req, res, next, id) {
        runs('known');
        if (id === 'unknown') next(new Error('unknown id'));
        else next();
    });
    app.param('id', async function loaded(req) {
        if (req.params.id === 'lost') throw new Error('lost');
        /* of one that settles next() is not called */
        req.next();
    });
    const users = express.Router({ mergeParams: true });
    users.get('/:id', function before(req, res, next) {
        next(req.query.to);
    }, function show(req, res) {
        res.send('user');
        return 'of show';
    });
    users.get('/:id', (req, res) => res.send('the next route'));
    app.use(['/people', '/users'], users);
    app.get(/^\/pattern-(\d+)$/, function byPattern(req, res) {
        res.send(req.params[0]);
    });
    app.get('/thrown', function throws() {
        throw new Error('thrown');
    });
    app.get('/rejected', async function rejects() {
        await null;
        throw new Error('rejected');
    });
    app.get('/nothing', async function rejectsWithNothing() {
        return Promise.reject();
    });
    app.get('/both', async function both(req, res, next) {
        next(new Error('given to next()'));
        return 'returned';
    });
    app.use(function passes(err, req, res, next) {
        runs('passes');
        next(err);
    }, function answers(err, req, res, next) {
        runs('answers');
        res.status(500).send('failed');
    });
    const server = await serve(express, app);
    const lines = [];
    const paths = ['/none', '/users/1', '/people/2?to=route', '/users/3?to=router', '/users/4?to=an error', '/users/unknown', '/users/lost', '/users/%zz', '/pattern-5',
        '/thrown', '/rejected', '/nothing', '/both'];
    for (const pathname of paths) {
        calls = new Map();
        lines.push(`GET ${pathname}: ${await send(server, 'GET', pathname.replace(' ', '%20'))}`, ...seen.splice(0));
    }
    return lines;
} };

/* ---- the tools ---- */

const OPENTELEMETRY = ['api', 'sdk-trace', 'sdk-metrics', 'context-async-hooks', 'instrumentation', 'instrumentation-http', 'instrumentation-express'].map((name) => `@opentelemetry/${name}`);

/* Spans of the instrumentations of node:http and of Express, and the metric of the first. The second patches what it
 * finds under the name express and as a version of it: this package it is given by patch(express) */
function openTelemetry({ secure = false, load = loadExpress, patch = !onExpress, instrumentsExpress = true, createsServer = false } = {}) {
    return async () => {
        const { trace, context, propagation, SpanKind, SpanStatusCode } = require('@opentelemetry/api');
        const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');
        const { MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } = require('@opentelemetry/sdk-metrics');
        const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
        const { registerInstrumentations } = require('@opentelemetry/instrumentation');
        const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
        const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
        const spans = new InMemorySpanExporter();
        const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
        const reader = new PeriodicExportingMetricReader({ exporter: metrics, exportIntervalMillis: 3600000 });
        const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
        context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
        propagation.setGlobalPropagator({
            fields: () => ['traceparent'],
            inject() {},
            extract(from, carrier, getter) {
                const [, traceId, spanId] = String(getter.get(carrier, 'traceparent')).split('-');
                return spanId === undefined ? from : trace.setSpanContext(from, { traceId, spanId, traceFlags: 1, isRemote: true });
            },
        });
        const ofExpress = instrumentsExpress ? [new ExpressInstrumentation()] : [];
        registerInstrumentations({ tracerProvider, meterProvider: new MeterProvider({ readers: [reader] }), instrumentations: [new HttpInstrumentation(), ...ofExpress] });
        const express = load();
        if (patch) for (const definition of ofExpress[0].getModuleDefinitions()) definition.patch(express);

        const tracer = tracerProvider.getTracer('tests');
        const seen = [];
        const where = (text) => seen.push(`${text}: ${trace.getActiveSpan()?.name ?? 'no span'}`);
        const app = tracedApplication(express, where, (fn) => tracer.startActiveSpan('work', (span) => {
            fn();
            span.end();
        }));
        app.use(failed(where));
        const server = createsServer ? require('http').createServer(app).listen(0, host) : await serve(express, app, secure);
        if (!server.listening) await event(server, 'listening');
        const told = () => {
            const finished = spans.getFinishedSpans();
            const names = new Map(finished.map((span) => [span.spanContext().spanId, span.name]));
            return finished.flatMap((span) => {
                const parent = span.parentSpanContext?.spanId;
                const { traceId } = span.spanContext();
                return [
                    `${SpanKind[span.kind]} span "${span.name}" in ${parent === undefined ? 'nothing' : names.get(parent) ?? (parent === PARENT_ID ? 'the span of the caller' : parent)}` +
                        `${traceId === TRACE_ID ? ', in the trace of the caller' : ''}, ${SpanStatusCode[span.status.code]}${span.status.message ? ` ${span.status.message}` : ''}`,
                    ...attributesOf(span.attributes),
                    ...span.events.map(({ name, attributes }) => `  event ${name}: ${attributes['exception.type']} ${attributes['exception.message']}`),
                ];
            });
        };
        const lines = await traced(server, seen, { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` }, told, () => spans.reset());
        await reader.forceFlush();
        for (const { scopeMetrics } of metrics.getMetrics().slice(-1)) {
            for (const metric of scopeMetrics.flatMap((scope) => scope.metrics)) {
                lines.push(`metric ${metric.descriptor.name}`, ...metric.dataPoints.map(({ attributes, value }) => `  ${value.count} of ${JSON.stringify(attributes)}`));
            }
        }
        return lines;
    };
}

probes['OpenTelemetry over http'] = { tools: OPENTELEMETRY, run: openTelemetry() };
probes['OpenTelemetry over https'] = { tools: OPENTELEMETRY, run: openTelemetry({ secure: true }) };
probes['OpenTelemetry with http.createServer(app)'] = { tools: OPENTELEMETRY, run: openTelemetry({ createsServer: true }) };

/* This package installed as express, by an alias or an override of npm. It has a version of its own, so the Express
 * instrumentation leaves it alone, as if it were not there: the spans of the server come, without the route */
function loadAlias() {
    const root = path.join(__dirname, '..', '..');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-alias-'));
    process.on('exit', () => fs.rmSync(directory, { recursive: true }));
    const installed = path.join(directory, 'node_modules', 'express');
    fs.mkdirSync(installed, { recursive: true });
    const { name, version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
    fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
    for (const entry of fs.readdirSync(path.join(root, 'dist'), { withFileTypes: true })) {
        const from = path.join(root, 'dist', entry.name);
        const to = path.join(installed, entry.name);
        if (entry.name.endsWith('.node')) fs.symlinkSync(from, to);
        else fs.cpSync(from, to, { recursive: true });
    }
    return require('module').createRequire(path.join(directory, 'app.js'))('express');
}

probes['OpenTelemetry, this package installed as express and not patched by hand'] = {
    tools: OPENTELEMETRY,
    run: openTelemetry(onExpress ? { instrumentsExpress: false } : { load: loadAlias, patch: false }),
};

/* The spans of its plugin for http; the one for Express looks for files of that. Its log exporter writes them to stdout */
probes['dd-trace'] = { tools: ['dd-trace'], notOnBun: 'there it traces Bun.serve() itself', async run() {
    Object.assign(process.env, {
        DD_TRACE_EXPERIMENTAL_EXPORTER: 'log',
        DD_SERVICE: 'tests',
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        DD_REMOTE_CONFIGURATION_ENABLED: 'false',
        DD_TRACE_STARTUP_LOGS: 'false',
        DD_CRASHTRACKING_ENABLED: 'false',
        DD_RUNTIME_METRICS_ENABLED: 'false',
        DD_PROFILING_ENABLED: 'false',
        DD_APPSEC_ENABLED: 'false',
        DD_IAST_ENABLED: 'false',
    });
    /* what it has in native code is optional, and not needed here */
    const { dlopen } = process;
    process.dlopen = function (module, filename, ...rest) {
        if (!path.basename(filename).startsWith('uws_')) throw new Error(`${filename} is not loaded`);
        return dlopen.call(this, module, filename, ...rest);
    };
    const spans = [];
    const { write } = process.stdout;
    process.stdout.write = function (text, ...rest) {
        if (!String(text).startsWith('{"traces":')) return write.call(this, text, ...rest);
        spans.push(...JSON.parse(text).traces.flat());
        return true;
    };
    const tracer = require('dd-trace').init({ plugins: false, flushInterval: 0 });
    tracer.use('http', { client: false });
    const express = loadExpress();
    const seen = [];
    const where = (text) => seen.push(`${text}: ${tracer.scope().active()?.context()._name ?? 'no span'}`);
    const app = tracedApplication(express, where, (fn) => tracer.trace('work', fn));
    app.use(failed(where));
    const server = await serve(express, app);
    const told = () => {
        const names = new Map(spans.map((span) => [span.span_id, span.name]));
        return spans.flatMap((span) => [
            `span "${span.name}", resource ${span.resource}, error ${span.error}, in ${names.get(span.parent_id) ?? (span.parent_id === PARENT_ID ? 'the span of the caller' : 'nothing')}` +
                `${TRACE_ID.endsWith(span.trace_id) ? ', in the trace of the caller' : ''}`,
            ...attributesOf(Object.fromEntries(Object.entries({ ...span.meta, ...span.metrics }).filter(([key]) => /^(http|error|component|span|service)/.test(key) && key !== 'error.stack'))),
        ]);
    };
    return traced(server, seen, { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` }, told, () => { spans.length = 0; });
} };

/* Its transactions and errors. Those of its Express integration come from the source of the npm module router, which it
 * rewrites while that is loaded: here they are left out, and errors go to it by setupExpressErrorHandler() */
probes.Sentry = { tools: ['@sentry/node'], notOnBun: 'it listens to the channels', async run() {
    const Sentry = require('@sentry/node');
    const reports = [];
    const keep = (report) => {
        reports.push(report);
        return null;
    };
    Sentry.init({
        dsn: `http://public@${host}:9/1`,
        tracesSampleRate: 1,
        traceLifecycle: 'static',
        sendClientReports: false,
        integrations: (defaults) => defaults.filter(({ name }) => name !== 'Express'),
        beforeSend: keep,
        beforeSendTransaction: keep,
    });
    const express = loadExpress();
    const seen = [];
    const where = (text) => {
        const span = Sentry.getActiveSpan();
        seen.push(`${text}: ${span === undefined ? 'no span' : Sentry.spanToJSON(span).description}`);
    };
    const app = tracedApplication(express, where, (fn) => Sentry.startSpan({ name: 'work' }, fn));
    Sentry.setupExpressErrorHandler(app);
    app.use(failed(where));
    const server = await serve(express, app);
    const told = async () => {
        /* waits for the reports that are being made. That of an error takes the longer, as its source lines are read */
        await Sentry.flush(5000);
        return reports.sort((a, b) => Boolean(b.exception) - Boolean(a.exception)).flatMap(({ transaction, exception, request, contexts: { trace, response }, spans = [] }) => [
            `${exception ? `error ${exception.values.map(({ type, value, mechanism }) => `${type}: ${value}, handled ${mechanism.handled}`)} in` : 'transaction'} "${transaction}"` +
                `, ${trace.status}, ${JSON.stringify(response)}${trace.trace_id === TRACE_ID ? ', in the trace of the caller' : ''}`,
            `  request ${JSON.stringify(request)}`,
            /* of a connection that is closed Node has no address any more, which is known here */
            ...attributesOf(Object.fromEntries(Object.entries(trace.data ?? {}).filter(([key]) => !/^(network\.local|server\.port)/.test(key)))),
            ...spans.map(({ description }) => `  span "${description}"`),
        ]);
    };
    return traced(server, seen, { 'sentry-trace': `${TRACE_ID}-${PARENT_ID}-1` }, told, () => { reports.length = 0; });
} };

/* A tool that knows Bun traces what Bun.serve() serves, and patches emit() for the servers of node:http */
if (forBun) {
    probes['a request is not traced again where Bun.serve() is'] = {
        expected: ['Bun.serve()', 'in the handler'],
        async run() {
            const seen = [];
            const { emit } = http.Server.prototype;
            http.Server.prototype.emit = function (name, ...args) {
                if (name === 'request') seen.push('in emit()');
                return emit.call(this, name, ...args);
            };
            Bun.serve = new Proxy(Bun.serve, {
                apply(serve, self, args) {
                    seen.push('Bun.serve()');
                    return Reflect.apply(serve, self, args);
                },
            });
            const express = loadExpress();
            const app = express();
            app.use((req, res) => {
                seen.push('in the handler');
                res.end();
            });
            await send(await serve(express, app), 'GET', '/');
            /* to learn the port that is free it is called twice */
            return [...new Set(seen)];
        },
    };
}

/* ---- the runner ---- */

/* A probe in a process of its own, which prints what it gives */
async function probe(name) {
    setTimeout(() => process.exit(3), 30000).unref();
    const value = await probes[name].run();
    fs.writeSync(1, JSON.stringify(value));
    process.exit();
}

async function outcome(name, engine) {
    const command = engine === 'reference' && process.versions.bun ? 'node' : process.execPath;
    const env = { ...process.env, ENGINE: engine, PROBE: name, ...(forBun ? { FOR_BUN: '1' } : {}) };
    const child = spawn(command, [__filename], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    const [code, signal] = await event(child, 'close');
    if (code !== 0) throw new Error(`${engine} ended with ${code ?? signal}\n${output}${errors}`);
    return JSON.parse(output);
}

/* The lines that are in one and not in the other */
function differences(reference, target) {
    if (JSON.stringify(reference) === JSON.stringify(target)) return [];
    if (!Array.isArray(reference) || !Array.isArray(target)) return [`expected ${JSON.stringify(reference)}`, `actual   ${JSON.stringify(target)}`];
    const lines = [];
    for (let i = 0; i < Math.max(reference.length, target.length) && lines.length < 12; i++) {
        if (reference[i] !== target[i]) lines.push(`line ${i + 1}: expected ${reference[i]}`, `line ${i + 1}: actual   ${target[i]}`);
    }
    return lines;
}

function missingTool({ tools = [] }) {
    return tools.find((name) => {
        try {
            require.resolve(name);
            return false;
        } catch {
            return true;
        }
    });
}

async function main() {
    const only = process.argv[2] === '--only' ? process.argv[3] : '';
    let passed = 0;
    let failures = 0;
    let skipped = 0;
    for (const name of Object.keys(probes).filter((name) => name.includes(only))) {
        const { expected, compare = differences, notOnBun } = probes[name];
        const missing = missingTool(probes[name]);
        if (missing || (forBun && notOnBun)) {
            skipped++;
            console.log(`Test skipped: ${name} (${forBun && notOnBun ? notOnBun : `${missing} is not installed: npm ci --ignore-scripts in tests/express`})`);
            continue;
        }
        let problems;
        try {
            const [reference, target] = await Promise.all([expected ?? outcome(name, 'reference'), outcome(name, 'target')]);
            if (process.env.VERBOSE) console.log(Array.isArray(target) ? target.join('\n') : JSON.stringify(target, null, 4));
            problems = compare(reference, target);
        } catch (err) {
            problems = [err.message];
        }
        if (problems.length === 0) {
            passed++;
            console.log(`Test passed: ${name}`);
        } else {
            failures++;
            console.error(`Test failed: ${name}\n  ${problems.join('\n  ')}`);
        }
    }
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log(`All ${passed} tracing tests passed${skipped ? `, ${skipped} skipped` : ''}`);
    }
}

if (PROBE === undefined) main();
else probe(PROBE);
