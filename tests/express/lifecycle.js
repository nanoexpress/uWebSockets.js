/* The server app.listen() returns, from listen() to the end of the process: each probe runs in a process of its own
 * on Express over node:http and on this package, and what it gives is compared: the addresses, the errors, the
 * events and their order, unix sockets, close() in every state, and whether the process ends by itself. Where this
 * package means to differ, the probe says what is expected and why.
 * Run on Node, after the build copied src to dist: node lifecycle.js [--only <text in the name>], with CREATE_SERVER=1
 * for the server of http.createServer(app) in place of that of app.listen() */
const { spawn } = require('child_process');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { createsServer, listeningAsTold } = require('./compat/lib/create-server.js');

const host = '127.0.0.1';
const tls = { key: path.join(__dirname, '..', 'tls', 'a.test-key.pem'), cert: path.join(__dirname, '..', 'tls', 'a.test.pem') };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = (emitter, name) => new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

const { ENGINE, PROBE } = process.env;
const expressPath = require.resolve(ENGINE === 'reference' ? 'express' : '../../dist/index.js');
const express = ENGINE === undefined ? undefined : listeningAsTold(require(expressPath));
/* the same in a program of its own */
const requireExpress = `require(${JSON.stringify(require.resolve('./compat/lib/create-server.js'))}).listeningAsTold(require(${JSON.stringify(expressPath)}))`;

/* An application with an answer at once, one after a while and one in two parts */
function application() {
    const app = express();
    app.get('/', (req, res) => res.send('answer'));
    app.get('/after/:ms', (req, res) => setTimeout(() => res.send('late answer'), Number(req.params.ms)));
    app.get('/parts/:ms', (req, res) => {
        res.write('first ');
        setTimeout(() => res.end('second'), Number(req.params.ms));
    });
    return app;
}

async function listening(...args) {
    const server = application().listen(...args);
    await event(server, 'listening');
    return server;
}

/* What serves an application: here from an app of its own, from one the caller gives and over TLS, where the reference
 * has a server of node:http twice and one of node:https. Each with the client for it */
const servers = {
    own: () => [application().listen(0, host), http],
    given: () => [ENGINE === 'reference' ? application().listen(0, host) : application().listen(express.App(), 0, host), http],
    tls: () => [ENGINE === 'reference'
        ? https.createServer({ key: fs.readFileSync(tls.key), cert: fs.readFileSync(tls.cert) }, application()).listen(0, host)
        : application().listen(express.SSLApp({ key_file_name: tls.key, cert_file_name: tls.cert }), 0, host), https],
};

/* The fields of an error in their order, its class, its message and the first line of its stack */
function told(err) {
    const own = Object.getOwnPropertyNames(err).filter((name) => name !== 'stack' && name !== 'message');
    return [err.constructor.name, err.name, err.message, err.stack.split('\n')[0], ...own.map((name) => `${name}: ${err[name]}`)];
}

function thrown(fn) {
    try {
        fn();
        return 'nothing thrown';
    } catch (err) {
        return told(err);
    }
}

/* What listen() of a new server comes to: the error or the address, in which the port a system chose is "chosen" */
async function listens(...args) {
    const server = application().listen(...args);
    const outcome = await Promise.race([event(server, 'error'), event(server, 'listening')]);
    if (outcome.length) return told(outcome[0]);
    const address = server.address();
    server.close();
    return typeof address === 'string' ? address : { ...address, port: address.port > 1024 ? 'chosen' : address.port };
}

function request(target, { pathname = '/', agent = false, family, client = http } = {}) {
    return new Promise((resolve) => {
        const options = typeof target === 'string' ? { socketPath: target } : typeof target === 'number' ? { host, port: target } : target;
        client.get({ ...options, path: pathname, agent, family, rejectUnauthorized: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve(`${res.statusCode} ${body}`));
            res.on('error', (err) => resolve(err.code));
        }).on('error', (err) => resolve(err.code));
    });
}

/* A connection kept open, which tells what came and whether it is open */
function connection(port) {
    const socket = net.connect(port, host);
    socket.setEncoding('latin1');
    socket.on('error', () => {});
    let received = '';
    let ended = false;
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('close', () => { ended = true; });
    return {
        opened: event(socket, 'connect'),
        send: (pathname) => socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\n\r\n`),
        write: (text) => socket.write(text),
        end: () => socket.end(),
        async answer(text) {
            for (let i = 0; i < 300 && !received.includes(text) && !ended; i++) await wait(5);
            return received.includes(text);
        },
        async closes(within = 400) {
            for (let i = 0; i < within / 5 && !ended; i++) await wait(5);
            return ended;
        },
        destroy: () => socket.destroy(),
    };
}

const SWITCHED = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n';
const upgradeRequest = (pathname) => `GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`;

/* A server with an upgraded connection that a client in a process of its own has open, for so long */
async function upgradedByAnother(ms = 3000) {
    const server = await listening(0, host);
    server.on('upgrade', (req, socket) => {
        socket.on('error', () => {});
        socket.on('end', () => socket.end()).resume();
        socket.write(SWITCHED);
    });
    const client = spawn(process.execPath, ['-e', `
        const socket = require('net').connect(${server.address().port}, '${host}', () => socket.write(${JSON.stringify(upgradeRequest('/'))}));
        socket.on('data', () => console.log()); setTimeout(() => process.exit(), ${ms})`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await event(client.stdout, 'data');
    client.stdout.destroy();
    client.unref();
    return server;
}

const temporary = (name) => path.join(os.tmpdir(), `uws-lifecycle-${process.pid}-${name}.sock`);

const probes = {
    /* listen(): the addresses */
    'address() and listening in every state': async () => {
        const server = application().listen(0);
        const seen = [[server.listening, server.address().port > 0, server.address().address, server.address().family]];
        await event(server, 'listening');
        seen.push([server.listening, Object.keys(server.address())]);
        server.close();
        seen.push([server.listening, server.address()]);
        await event(server, 'close');
        seen.push([server.listening, server.address()]);
        const named = application().listen(0, 'localhost');
        seen.push([named.listening, named.address()]);
        await event(named, 'listening');
        seen.push([named.listening, named.address().address, named.address().family]);
        named.close();
        return seen;
    },
    'host names and addresses': async () => {
        const names = ['localhost', '127.0.0.1', '::1', '0.0.0.0', '::', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1', '127.1', os.hostname(), ''];
        const seen = {};
        for (const name of names) seen[name] = await listens(0, name);
        seen.port = await listens({ port: '0' });
        seen.nothing = await listens();
        seen.null = await listens(null);
        return seen;
    },
    'a name with several addresses: the first is listened on': async () => {
        const lookup = dns.lookup;
        const addresses = [{ address: 'fe80::1', family: 6 }, { address: '127.0.0.3', family: 4 }, { address: '::1', family: 6 }];
        dns.lookup = (name, options, callback) => (name === 'several.test' ? process.nextTick(callback, null, addresses) : lookup(name, options, callback));
        return listens(0, 'several.test');
    },
    'a client reaches both families on the wildcard, one with ipv6Only': async () => {
        const seen = [];
        for (const options of [{ port: 0 }, { port: 0, host: '::' }, { port: 0, ipv6Only: true }, { port: 0, host: '::', ipv6Only: true }, { port: 0, host: '0.0.0.0' }]) {
            const server = await listening(options);
            const { port } = server.address();
            seen.push([await request({ host: '127.0.0.1', port }), await request({ host: '::1', port })]);
            server.close();
        }
        return seen;
    },

    /* listen(): the errors */
    'an address that is taken': async () => {
        const taken = await listening(18411);
        const local = await listening(18412, host);
        const seen = [await listens(18411), await listens(18411, host), await listens(18411, '0.0.0.0'), await listens(18412, host), await listens(18412)];
        taken.close();
        local.close();
        return seen;
    },
    'errors of listen()': async () => [
        await listens(18413, '192.0.2.1'),
        await listens(80, host),
        await listens(18413, 'no-such-host.invalid'),
        await listens({ fd: 9999 }),
        await listens({ fd: 0 }),
    ],
    'errors of listen() that are thrown': async () => [
        thrown(() => application().listen(-1)),
        thrown(() => application().listen(65536)),
        thrown(() => application().listen({})),
        thrown(() => application().listen({ port: 0, signal: 'no signal' })),
        thrown(() => application().listen({ port: 'a port' })),
        thrown(() => application().listen(true)),
    ],
    'the callback of app.listen() gets the error': async () => {
        const taken = await listening(0, host);
        const seen = [];
        const server = application().listen(taken.address().port, host, (err) => seen.push(err?.code));
        server.on('error', () => seen.push('error event'));
        await wait(50);
        taken.close();
        return seen;
    },
    'listen() after it failed': async () => {
        const taken = await listening(0, host);
        const server = application().listen(taken.address().port, host);
        const [err] = await event(server, 'error');
        server.listen(0, host);
        await event(server, 'listening');
        const answer = await request(server.address().port);
        server.close();
        taken.close();
        return [err.code, answer];
    },

    /* listen() on a server that listens */
    'listen() twice in a tick, on a host': async () => {
        let events = 0;
        const callbacks = [];
        const server = application().listen(0, host, () => callbacks.push('first'));
        server.on('listening', () => events++);
        server.listen(0, host, () => callbacks.push('second'));
        await wait(50);
        server.close();
        return [events, callbacks];
    },
    'listen() twice in a tick, the second on any address': async () => {
        let events = 0;
        const server = application().listen(0, host);
        server.on('listening', () => events++);
        server.listen(0);
        await wait(50);
        const { address } = server.address();
        server.close();
        return [events, address];
    },
    'listen() twice in a tick, on any address': async () => {
        const server = application().listen(0);
        const error = thrown(() => server.listen(0));
        server.close();
        return error;
    },
    'listen() on a server that listens': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const errors = [thrown(() => server.listen(0)), thrown(() => server.listen(0, host)), thrown(() => server.listen('/a/path'))];
        const answer = await request(port);
        server.close();
        return [errors, answer];
    },
    'listen() again after close()': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const seen = [await request(port)];
        server.close();
        await event(server, 'close');
        seen.push(await request(port));
        server.listen(port, host);
        await event(server, 'listening');
        seen.push(server.address().port === port, await request(port));
        server.close();
        return seen;
    },

    'listen() at once after close(): the close comes all the same': async () => {
        const seen = {};
        for (const [name, serve] of Object.entries(servers)) {
            const [server, client] = serve();
            await event(server, 'listening');
            const order = seen[name] = [];
            server.on('close', () => order.push('close event'));
            for (const args of [[0], [0, host]]) {
                server.close((err) => order.push('close callback', err));
                server.listen(...args, () => order.push('listening'));
                await wait(50);
                order.push(await request(server.address().port, { client }));
            }
            await new Promise((resolve) => server.close(resolve));
        }
        return seen;
    },
    'listen() at once after close(), with a request in flight: the close comes with the next one': async () => {
        const seen = {};
        for (const [name, serve] of Object.entries(servers)) {
            const [server, client] = serve();
            await event(server, 'listening');
            const order = seen[name] = [];
            server.on('close', () => order.push('close event'));
            const answer = request(server.address().port, { client, pathname: '/after/100' });
            await wait(50);
            server.close(() => order.push('first callback'));
            server.listen(0, () => order.push('listening'));
            order.push(await answer);
            await wait(50);
            order.push(await request(server.address().port, { client }));
            server.close(() => order.push('second callback'));
            await wait(50);
        }
        return seen;
    },
    'listen() again and again, also after it failed: what served TLS goes on serving it': async () => {
        const taken = await listening(0, host);
        const seen = {};
        for (const [name, serve] of Object.entries(servers)) {
            const [server, client] = serve();
            await event(server, 'listening');
            const { port } = server.address();
            const answers = seen[name] = [];
            for (const again of [port, port, taken.address().port, port]) {
                if (server.listening) await new Promise((resolve) => server.close(resolve));
                server.listen(again, host);
                const [err] = await Promise.race([event(server, 'error'), event(server, 'listening')]);
                answers.push(err ? err.code : await request(port, { client }));
            }
            server.close();
        }
        taken.close();
        return seen;
    },
    'listen() after the caller closed the app it gave': {
        expected: ['close event', '200 answer'],
        async run() {
            const sslApp = express.SSLApp({ key_file_name: tls.key, cert_file_name: tls.cert });
            const server = await listening(sslApp, 0, host);
            const seen = [];
            server.on('close', () => seen.push('close event'));
            sslApp.close();
            await new Promise((resolve) => server.close(resolve));
            server.listen(0, host);
            await event(server, 'listening');
            seen.push(await request(server.address().port, { client: https }));
            return seen;
        },
    },

    /* The options of listen() */
    'signal': async () => {
        const seen = [];
        const controller = new AbortController();
        const server = application().listen({ port: 0, host, signal: controller.signal });
        server.on('close', () => seen.push('close'));
        await event(server, 'listening');
        controller.abort();
        seen.push(server.listening);
        await wait(20);
        const aborted = application().listen({ port: 0, host, signal: AbortSignal.abort() });
        aborted.on('listening', () => seen.push('listening'));
        aborted.on('close', () => seen.push('close of the aborted'));
        await wait(20);
        seen.push(aborted.listening);
        aborted.close();
        return seen;
    },
    'backlog: the connections that wait while the process is busy': async () => {
        const server = await listening(0, host, 2);
        const child = spawn(process.execPath, ['-e', `
            let opened = 0;
            for (let i = 0; i < 12; i++) require('net').connect(${server.address().port}, '${host}', () => opened++);
            setTimeout(() => { console.log(opened); process.exit(); }, 300);
        `], { stdio: ['ignore', 'pipe', 'inherit'] });
        let opened = '';
        child.stdout.on('data', (chunk) => { opened += chunk; });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
        await event(child, 'close');
        server.close();
        return Number(opened);
    },
    'a descriptor': async () => {
        const bound = net._createServerHandle(host, 0, 4);
        const name = {};
        bound.getsockname(name);
        const server = await listening({ fd: bound.fd });
        const seen = [server.address().port === name.port, server.address().address, await request(name.port)];
        server.close();
        return seen;
    },
    'reusePort: two servers on a port': async () => {
        const first = await listening({ port: 0, host, reusePort: true });
        const { port } = first.address();
        const second = await listening({ port, host, reusePort: true });
        first.close();
        const answer = await request(port);
        second.close();
        return [answer, await listens({ port: 0, host, reusePort: true })];
    },

    /* The order of what happens */
    'the order of listen()': async () => {
        const seen = [];
        const server = application().listen(0, () => seen.push('callback'));
        server.on('listening', () => {
            seen.push('listening');
            process.nextTick(() => seen.push('next tick of listening'));
        });
        process.nextTick(() => seen.push('next tick'));
        Promise.resolve().then(() => seen.push('microtask'));
        setImmediate(() => seen.push('immediate'));
        seen.push('returned');
        await wait(20);
        server.close();
        return seen;
    },
    'the order of close()': async () => {
        const seen = [];
        const server = await listening(0);
        server.on('close', () => seen.push('close event'));
        seen.push(server.close(() => seen.push('callback')) === server);
        process.nextTick(() => seen.push('next tick'));
        setImmediate(() => seen.push('immediate'));
        seen.push('returned');
        await wait(20);
        return seen;
    },
    'the order of a failed listen()': async () => {
        const taken = await listening(0);
        const seen = [];
        const server = application().listen(taken.address().port);
        server.on('error', (err) => seen.push(err.code, server.listening, server.address()));
        server.on('close', () => seen.push('close'));
        process.nextTick(() => seen.push('next tick'));
        seen.push('returned');
        await wait(20);
        taken.close();
        return seen;
    },

    /* close() in every state */
    'close() of a server that never listened, or is closed': async () => {
        const seen = [];
        const server = new (Object.getPrototypeOf(application().listen(0).close()).constructor)(application());
        server.on('close', () => seen.push('close'));
        server.close((err) => seen.push(told(err)));
        await wait(20);
        server.listen(0);
        await event(server, 'listening');
        server.close((err) => seen.push(err));
        server.close((err) => seen.push(told(err)));
        await wait(20);
        server.close();
        await wait(20);
        return seen;
    },
    'close() before it listens': async () => {
        const seen = [];
        const server = application().listen(0, host, () => seen.push('listening'));
        server.close((err) => seen.push(err?.code));
        await wait(50);
        seen.push(server.listening);
        server.close();
        const direct = application().listen(0, () => seen.push('direct listening'));
        direct.close((err) => seen.push(err?.code));
        await wait(50);
        seen.push(direct.listening);
        return seen;
    },
    'Symbol.asyncDispose': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const result = await server[Symbol.asyncDispose]();
        return [result, server.listening, await request(port), await server[Symbol.asyncDispose]().then(() => 'again', (err) => err.code)];
    },
    'close() with an idle connection and a busy one': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const [idle, busy] = [connection(port), connection(port)];
        await Promise.all([idle.opened, busy.opened]);
        idle.send('/');
        await idle.answer('answer');
        busy.send('/after/300');
        await wait(50);
        let closed = false;
        server.close(() => { closed = true; });
        const seen = [await idle.closes(), await busy.answer('late answer'), await busy.closes(), closed];
        busy.destroy();
        await wait(50);
        return [...seen, closed];
    },
    /* Its first request may be on the way. Node does the same up to 24, and closes it from 26 on; and Node leaves it
     * open after the answer, until it was idle for keepAliveTimeout */
    'close() with a connection that has not asked yet: it is answered, then closed': {
        /* (the close() of http.createServer(app) is Node's) */
        expected: createsServer ? undefined : [false, true, true, true],
        async run() {
            const server = await listening(0, host);
            const fresh = connection(server.address().port);
            await fresh.opened;
            await wait(50);
            let closed = false;
            server.close(() => { closed = true; });
            const seen = [await fresh.closes(50)];
            fresh.send('/');
            return [...seen, await fresh.answer('answer'), await fresh.closes(), closed];
        },
    },
    'close() in the handler of a request': async () => {
        const app = application();
        let server;
        const seen = [];
        app.get('/close', (req, res) => {
            server.close(() => seen.push('closed'));
            setTimeout(() => res.send('closing'), 20);
        });
        server = app.listen(0, host);
        await event(server, 'listening');
        seen.push(await request(server.address().port, { pathname: '/close' }));
        await wait(50);
        return seen;
    },
    /* Node cuts an answer that has ended and is not sent yet: the connection counts as idle to it */
    'close() while a large answer is sent: it arrives whole': {
        expected: [true, true],
        async run() {
            const app = express();
            const size = 20e6;
            app.get('/', (req, res) => res.send(Buffer.alloc(size, 120)));
            const server = app.listen(0, host);
            await event(server, 'listening');
            let received = 0;
            const socket = net.connect(server.address().port, host);
            socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
            await event(socket, 'readable');
            let closedAt;
            server.close(() => { closedAt = received; });
            await wait(50);
            socket.on('data', (chunk) => { received += chunk.length; });
            await event(socket, 'close');
            await wait(20);
            return [received > size, closedAt > 0];
        },
    },
    'close() in an upgrade listener, and the connection it has': async () => {
        const seen = [];
        const server = await listening(0, host);
        const { port } = server.address();
        server.on('close', () => seen.push('close'));
        server.on('upgrade', (req, socket) => {
            server.close(() => seen.push('callback'));
            socket.on('close', () => seen.push('socket closed'));
            socket.on('end', () => socket.end('bye'));
            socket.write(SWITCHED);
        });
        const [idle, upgraded] = [connection(port), connection(port)];
        await Promise.all([idle.opened, upgraded.opened]);
        idle.send('/');
        await idle.answer('answer');
        upgraded.write(upgradeRequest('/'));
        seen.push(await upgraded.answer(SWITCHED), await idle.closes(), await request(port), [...seen]);
        upgraded.end();
        seen.push(await upgraded.closes());
        await wait(20);
        return [...seen, await upgraded.answer('bye')];
    },
    'closeIdleConnections() leaves those in use': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const [idle, busy, partial] = [connection(port), connection(port), connection(port)];
        await Promise.all([idle.opened, busy.opened, partial.opened]);
        idle.send('/');
        await idle.answer('answer');
        partial.send('/');
        await partial.answer('answer');
        partial.write('GET / HTTP/1.1\r\nHo');
        busy.send('/after/200');
        await wait(50);
        server.closeIdleConnections();
        const seen = [await idle.closes(), await partial.closes(50), await busy.answer('late answer'), server.listening];
        server.closeAllConnections();
        seen.push(await busy.closes(), await partial.closes(), server.listening, await request(port));
        server.close();
        return seen;
    },
    'closeAllConnections() cuts a request in flight, and the server goes on': async () => {
        const server = await listening(0, host);
        const { port } = server.address();
        const cut = request(port, { pathname: '/after/300' });
        await wait(50);
        server.closeAllConnections();
        const seen = [await cut, await request(port)];
        await new Promise((resolve) => server.close(resolve));
        return seen;
    },
    'getConnections()': async () => {
        const server = await listening(0, host);
        const count = () => new Promise((resolve) => server.getConnections((err, n) => resolve([err, n])));
        const open = [connection(server.address().port), connection(server.address().port)];
        await Promise.all(open.map(({ opened }) => opened));
        await wait(20);
        const seen = [await count()];
        for (const { destroy } of open) destroy();
        await wait(50);
        seen.push(await count());
        server.close();
        return seen;
    },
    'what the server is': async () => {
        const server = application().listen(0);
        server.close();
        return [server instanceof http.Server, server instanceof net.Server, server.constructor.name, server.listeners('close').length, server.listeners('error').length];
    },

    /* Whether the process ends. Each gives "ends" or "stays". A client in a process of its own ends by itself: under
       Bun a connection that sent nothing is not accepted, and nothing tells its client that the server is gone */
    'unref() after listen()': { program: () => { application().listen(0).unref(); } },
    'unref() when listening': { program: async () => { (await listening(0, host)).unref(); } },
    'unref() before a listen() on a host': { program: () => { application().listen(0, 'localhost').unref(); } },
    'unref(), then ref()': { program: () => { application().listen(0).unref().ref(); } },
    'ref(), then unref()': { program: () => { application().listen(0).ref().unref(); } },
    'neither': { program: () => { application().listen(0); } },
    'unref() holds for the next listen()': {
        program: async () => {
            const server = await listening(0);
            server.unref();
            await new Promise((resolve) => server.close(resolve));
            server.listen(0);
        },
    },
    'unref() with a connection open': {
        program: async () => {
            const server = await listening(0, host);
            const client = spawn(process.execPath, ['-e', `require('net').connect(${server.address().port}, '${host}', () => console.log()); setTimeout(() => process.exit(), 3000)`],
                { stdio: ['ignore', 'pipe', 'ignore'] });
            await event(client.stdout, 'data');
            await wait(50);
            client.stdout.destroy();
            client.unref();
            server.unref();
        },
    },
    'close()': { program: async () => { (await listening(0, host)).close(); } },
    'close() with an idle connection of another process': {
        program: async () => {
            const server = await listening(0, host);
            const client = spawn(process.execPath, ['-e', `
                const socket = require('net').connect(${server.address().port}, '${host}', () => socket.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'));
                socket.on('data', () => console.log()); setTimeout(() => process.exit(), 3000)`], { stdio: ['ignore', 'pipe', 'ignore'] });
            await event(client.stdout, 'data');
            client.stdout.destroy();
            client.unref();
            server.close();
        },
    },
    'close() with an upgraded connection of another process': {
        program: async () => {
            (await upgradedByAnother()).close();
        },
    },
    'close() with an upgraded connection of another process that ends soon': {
        program: async () => {
            (await upgradedByAnother(300)).close(() => process.stdout.write('closed, '));
        },
    },
    'unref() with an upgraded connection open': {
        program: async () => {
            (await upgradedByAnother()).unref();
        },
    },
    'a signal that closes the server, with a request in flight': {
        program: async () => {
            const server = await listening(0, host);
            process.once('SIGTERM', () => server.close());
            request(server.address().port, { pathname: '/after/200' }).then((answer) => process.stdout.write(`${answer}, `));
            await wait(50);
            process.kill(process.pid, 'SIGTERM');
        },
    },

    'a worker thread that ends with its server open: the process goes on': async () => {
        const seen = [];
        for (const end of ['', 'process.exit(3);', 'server.unref();']) {
            const thread = new Worker(`
                const { parentPort } = require('worker_threads');
                const app = ${requireExpress}().get('/', (req, res) => res.send('answer'));
                const server = app.listen(0, '${host}', () => parentPort.postMessage(server.address().port));
                parentPort.once('message', () => { ${end} });
            `, { eval: true });
            const [port] = await event(thread, 'message');
            const open = connection(port);
            await open.opened;
            open.send('/');
            seen.push(await open.answer('answer'));
            const ended = event(thread, 'exit');
            if (end === '') thread.terminate();
            else thread.postMessage('end');
            if (end === 'server.unref();') open.destroy();
            seen.push((await ended)[0], await open.closes(), await request(port));
        }
        return seen;
    },

    /* Cut inside a handler by terminate() and by process.exit(), and an exception that nothing catches: the second
     * request of the packet comes to a thread that calls no handler any more */
    'a worker thread that ends while it serves: the process goes on': async () => {
        const seen = [];
        for (const end of ['for (;;);', 'process.exit(3);', 'process.nextTick(() => { throw new Error("later"); }); res.send("answer");']) {
            const thread = new Worker(`
                const { parentPort } = require('worker_threads');
                const app = require(${JSON.stringify(expressPath)})().get('/', (req, res) => { parentPort.postMessage('in'); ${end} });
                const server = app.listen(0, '${host}', () => parentPort.postMessage(server.address().port));
            `, { eval: true });
            const errors = [];
            thread.on('error', (err) => errors.push(err.message));
            const [port] = await event(thread, 'message');
            const ended = event(thread, 'exit');
            const open = connection(port);
            await open.opened;
            open.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`.repeat(2));
            await event(thread, 'message');
            if (end === 'for (;;);') thread.terminate();
            seen.push((await ended)[0], errors.join(), await open.closes());
        }
        return seen;
    },

    'a worker thread that ends with upgraded connections open: the process goes on': async () => {
        const seen = [];
        for (const end of ['', 'process.exit(3);']) {
            const thread = new Worker(`
                const { parentPort } = require('worker_threads');
                const server = ${requireExpress}().listen(0, '${host}', () => parentPort.postMessage(server.address().port));
                /* one that echoes, and one that is paused with more written to it than the client takes */
                server.on('upgrade', (req, socket) => {
                    if (req.url === '/echo') socket.pipe(socket);
                    socket.write(${JSON.stringify(SWITCHED)});
                    if (req.url !== '/echo') socket.pause().write(Buffer.alloc(20e6));
                });
                parentPort.once('message', () => { ${end} });
            `, { eval: true });
            const [port] = await event(thread, 'message');
            const open = connection(port);
            open.write(upgradeRequest('/echo'));
            await open.answer(SWITCHED);
            open.write('echo');
            seen.push(await open.answer('echo'));
            const full = net.connect(port, host).on('error', () => {});
            full.write(upgradeRequest('/full'));
            await event(full, 'readable');
            const ended = event(thread, 'exit');
            if (end === '') thread.terminate();
            else thread.postMessage('end');
            seen.push((await ended)[0], await open.closes());
            full.resume();
            await event(full, 'close');
        }
        return seen;
    },

    /* Unix sockets */
    'a unix socket': {
        unix: true,
        async run() {
            const file = temporary('plain');
            const server = await listening(file);
            const seen = [server.address() === file, server.listening, fs.existsSync(file), (fs.statSync(file).mode & 0o777).toString(8), await request(file)];
            await new Promise((resolve) => server.close(resolve));
            return [...seen, fs.existsSync(file), server.address() === file, server.listening];
        },
    },
    'a unix socket as an option, for all': {
        unix: true,
        async run() {
            const modes = [];
            for (const options of [{ readableAll: true }, { writableAll: true }, { readableAll: true, writableAll: true }]) {
                process.umask(0o077);
                const file = temporary('all');
                const server = await listening({ path: file, ...options });
                modes.push((fs.statSync(file).mode & 0o777).toString(8), await request(file));
                await new Promise((resolve) => server.close(resolve));
            }
            return modes;
        },
    },
    'a path that another server has': {
        unix: true,
        async run() {
            const file = temporary('taken');
            const server = await listening(file);
            const second = await listens(file);
            const answer = await request(file);
            server.close();
            return [second.map((line) => line.replaceAll(file, 'path')), answer];
        },
    },
    'a path that is a file, or a socket left behind': {
        unix: true,
        async run() {
            const file = temporary('left');
            fs.writeFileSync(file, 'a file');
            const seen = [(await listens(file)).map((line) => line.replaceAll(file, 'path')), fs.readFileSync(file, 'utf8')];
            fs.unlinkSync(file);
            const left = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, 'SIGKILL'))`]);
            await event(left, 'exit');
            seen.push(fs.existsSync(file), (await listens(file))[6]);
            fs.unlinkSync(file);
            return seen;
        },
    },
    'paths that are no file': {
        unix: true,
        async run() {
            const seen = [];
            const short = (outcome) => (typeof outcome === 'string' ? outcome : outcome.map((line) => line.replace(/x{20,}/g, 'x…')));
            seen.push(short(await listens('/no/such/directory/socket')));
            seen.push(short(await listens(`/tmp/${'x'.repeat(200)}`)));
            if (process.platform === 'linux') {
                const server = await listening(`\0uws-lifecycle-${process.pid}`);
                seen.push(await request(`\0uws-lifecycle-${process.pid}`));
                server.close();
            }
            return seen;
        },
    },
};

/* A probe in a process of its own, which prints what it gives */
async function probe(name) {
    const { run = probes[name], program } = probes[name];
    if (program) {
        await program();
        return;
    }
    process.stdout.write(JSON.stringify(await run(), (key, value) => (value === undefined ? 'undefined' : value)));
    process.exit();
}

/* What a probe gives on an engine; of a program, whether it ends within a second or so */
async function outcome(name, engine) {
    const program = probes[name].program !== undefined;
    const child = spawn(process.execPath, [__filename], { env: { ...process.env, ENGINE: engine, PROBE: name }, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    let late = false;
    const timer = setTimeout(() => {
        late = true;
        child.kill('SIGKILL');
    }, program ? 1700 : 20000);
    const [code, signal] = await event(child, 'close');
    clearTimeout(timer);
    if (late) return output + (program ? 'stays' : ' and no end');
    return code === 0 ? output + (program ? 'ends' : '') : `${output} exit ${code} ${signal}`;
}

/* Why unix sockets cannot be bound here, if they cannot: in some sandboxes they are refused to every program */
async function unixRefused() {
    const server = net.createServer().listen(temporary('probe'));
    const [err] = await Promise.race([event(server, 'error'), event(server, 'listening')]);
    server.close();
    return err?.code;
}

async function main() {
    const only = process.argv[2] === '--only' ? process.argv[3] : '';
    const refused = await unixRefused();
    let failures = 0;
    let passed = 0;
    let skipped = 0;
    for (const name of Object.keys(probes).filter((name) => name.includes(only))) {
        if (probes[name].unix && refused) {
            skipped++;
            console.log(`Test skipped: ${name} (binding a unix socket is refused here: ${refused})`);
            continue;
        }
        const { expected } = probes[name];
        const reference = expected === undefined ? await outcome(name, 'reference') : JSON.stringify(expected);
        const target = await outcome(name, 'target');
        if (target === reference) {
            passed++;
            console.log(`Test passed: ${name}${process.env.VERBOSE ? `\n  ${target}` : ''}`);
        } else {
            failures++;
            console.error(`Test failed: ${name}\n  expected ${reference}\n  actual   ${target}`);
        }
    }
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log(`All ${passed} lifecycle tests passed${skipped ? `, ${skipped} skipped` : ''}`);
    }
}

if (PROBE === undefined) main();
else probe(PROBE);
