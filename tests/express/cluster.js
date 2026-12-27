/* node:cluster, which pm2's cluster mode is: the same program runs on Express over node:http and on this package,
 * and what its primary, its workers and its clients see is compared. What node:http does not do itself (a worker
 * that exits while its keep-alive connections stay busy) is checked on this package alone.
 * Run on Node, after the build copied src to dist: node cluster.js [--only <text in the name>], with CREATE_SERVER=1
 * for servers of http.createServer(app) in place of those of app.listen(), without what node:http does not do */
const cluster = require('cluster');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');
const certificate = { key: path.join(misc, 'key.pem'), cert: path.join(misc, 'cert.pem') };
const host = '127.0.0.1';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = (emitter, name) => new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

const { ANSWER, dial, urlOf, connect, WebSocketServer } = require('./compat/lib/upgrade.js');
const { createsServer, listeningAsTold } = require('./compat/lib/create-server.js');

const { ENGINE, SCENARIO } = process.env;
const express = ENGINE === undefined ? undefined : listeningAsTold(require(ENGINE === 'reference' ? 'express' : '../../dist/index.js'));

/* app.listen(), over TLS as each engine has it */
function listen(app, tls, ...args) {
    if (!tls) return app.listen(...args);
    if (ENGINE === 'target') return app.listen(express.SSLApp({ key_file_name: certificate.key, cert_file_name: certificate.cert }), ...args);
    return https.createServer({ key: fs.readFileSync(certificate.key), cert: fs.readFileSync(certificate.cert) }, app).listen(...args);
}

/* The program of a worker: says who answers, at once or after a while. Its messages are what its server emits */
function serve({ tls = false, args = [0, host] }) {
    const app = express();
    const id = String(cluster.worker.id);
    app.get('/', (req, res) => res.send(id));
    app.get('/after/:ms', (req, res) => setTimeout(() => res.send(id), Number(req.params.ms)));
    app.get('/count', (req, res) => res.send(`${id}: ${++req.socket.requests}`));
    app.get('/address', (req, res) => res.json({ ip: req.ip, port: req.socket.remotePort, local: req.socket.localPort, secure: req.secure }));
    const server = listen(app, tls, ...args);
    for (const name of ['listening', 'close']) server.on(name, () => { if (process.connected) process.send(name); });
    server.on('error', (err) => process.send({ ...err, message: err.message }));
    return server;
}

/* What the primary sees of its workers, in order, without what differs from run to run */
function watch() {
    const seen = [];
    cluster.on('listening', (worker, address) => seen.push(`listening ${worker.id} ${address.address} ${address.addressType} port ${address.port > 0} fd ${address.fd}`));
    cluster.on('disconnect', (worker) => seen.push(`disconnect ${worker.id}`));
    cluster.on('exit', (worker, code, signal) => seen.push(`exit ${worker.id} ${code} ${signal} ${worker.exitedAfterDisconnect} ${worker.state}`));
    return seen;
}

async function forkListening(count, port) {
    const workers = [];
    for (let i = 0; i < count; i++) {
        workers.push(cluster.fork());
        [port.address] = await event(workers[i], 'listening');
    }
    return workers;
}

function request(port, { tls = false, pathname = '/', agent = false } = {}) {
    return new Promise((resolve) => {
        const options = typeof port === 'string' ? { socketPath: port } : { host, port };
        const req = (tls ? https : http).get({ ...options, path: pathname, agent, rejectUnauthorized: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body, port: res.socket?.localPort }));
            res.on('error', (err) => resolve({ error: `${err.code} in the response` }));
        });
        req.on('error', (err) => resolve({ error: err.code, reused: req.reusedSocket }));
    });
}

/* How many of n requests, one after another and each on a connection of its own, each worker answered */
async function spread(port, n, options) {
    const answers = {};
    for (let i = 0; i < n; i++) {
        const { body, error } = await request(port, options);
        answers[error ?? body] = (answers[error ?? body] ?? 0) + 1;
    }
    return answers;
}

const exited = (worker) => (worker.isDead() ? Promise.resolve() : event(worker, 'exit'));

/* Three workers, requests, one worker disconnected, then all */
async function lifecycle({ tls, even }) {
    const seen = watch();
    const port = {};
    const workers = await forkListening(3, port);
    const result = { states: workers.map((worker) => worker.state), seen };
    const counts = async (n) => {
        const answers = await spread(port.address.port, n, { tls });
        return even ? answers : Object.values(answers).reduce((sum, count) => sum + count, 0) - (answers.ECONNREFUSED ?? 0);
    };
    result.byThree = await counts(60);
    const client = await request(port.address.port, { tls, pathname: '/address' });
    const address = JSON.parse(client.body);
    result.address = [address.ip, address.port === client.port, address.local === port.address.port, address.secure];
    const began = Date.now();
    workers[0].disconnect();
    await exited(workers[0]);
    result.exitsSoon = Date.now() - began < 1500;
    result.byTwo = await counts(30);
    const exits = workers.map(exited);
    await new Promise((resolve) => cluster.disconnect(resolve));
    result.left = Object.keys(cluster.workers).length;
    await Promise.all(exits);
    /* the other two end in any order */
    result.seen = [...seen.slice(0, 5), ...seen.slice(5).sort()];
    result.after = await request(port.address.port, { tls });
    return result;
}

const scenarios = {
    'round robin': { run: () => lifecycle({ even: true }), worker: {} },
    'round robin, TLS': { run: () => lifecycle({ tls: true, even: true }), worker: { tls: true } },
    'the operating system distributes': { policy: 'none', run: () => lifecycle({ even: false }), worker: {} },
    'the operating system distributes, TLS': { policy: 'none', run: () => lifecycle({ tls: true, even: false }), worker: { tls: true } },

    'a request in flight when its worker is disconnected': {
        async run() {
            const port = {};
            const [first, second] = await forkListening(2, port);
            const seen = [];
            const slow = request(port.address.port, { pathname: '/after/600' }).then((answer) => seen.push(`answer ${answer.error ?? answer.body}`));
            const idle = new http.Agent({ keepAlive: true });
            const other = await request(port.address.port, { agent: idle });
            await wait(100);
            first.on('exit', (code) => seen.push(`exit ${code}`));
            const firstExit = exited(first);
            first.disconnect();
            const during = await spread(port.address.port, 10);
            await slow;
            await firstExit;
            idle.destroy();
            await new Promise((resolve) => cluster.disconnect(resolve));
            return { seen, other: other.body, during, second: second.exitedAfterDisconnect };
        },
        worker: {},
    },

    'a connection has one socket in its worker, from before its first request until it closes': {
        async run() {
            const port = {};
            const workers = await forkListening(2, port);
            const closed = [];
            for (const worker of workers) worker.on('message', (message) => closed.push(message));
            const answers = [];
            for (let i = 0; i < 4; i++) {
                const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
                for (let n = 0; n < 3; n++) answers.push((await request(port.address.port, { pathname: '/count', agent })).body);
                agent.destroy();
            }
            await wait(100);
            const result = { answers, closed: [...closed] };
            await new Promise((resolve) => cluster.disconnect(resolve));
            return result;
        },
        worker: {},
        inWorker: (server) => server.on('connection', (socket) => {
            socket.requests = 0;
            socket.on('close', () => process.send(`closed after ${socket.requests} requests`));
        }),
    },

    'an idle keep-alive connection does not hold a worker': {
        async run() {
            const port = {};
            const [worker] = await forkListening(1, port);
            const agent = new http.Agent({ keepAlive: true });
            const first = await request(port.address.port, { agent });
            const began = Date.now();
            worker.disconnect();
            await exited(worker);
            return { first: first.body, soon: Date.now() - began < 1500, code: worker.process.exitCode };
        },
        worker: {},
    },

    'upgraded connections hold a worker that is disconnected, until they close': {
        async run({ tls = false }) {
            const seen = watch();
            const port = {};
            const [worker] = await forkListening(1, port);
            const at = { port: port.address.port, tls };
            const echo = async (client, text) => {
                client.write(text);
                return String((await event(client, 'data'))[0]);
            };
            const raw = dial(at);
            const upgraded = await echo(raw, `GET /raw HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`) === ANSWER;
            const ws = connect(`${urlOf(at)}/ws`);
            const result = { upgraded, opened: await ws.opened };
            worker.disconnect();
            await wait(300);
            result.another = (await request(port.address.port, { tls })).error;
            ws.send('a message');
            result.went = [await echo(raw, 'some bytes'), await ws.next(), worker.isDead()];
            raw.end();
            await wait(100);
            result.withOne = worker.isDead();
            ws.close(1000, 'done');
            result.closed = await ws.closed;
            const began = Date.now();
            await exited(worker);
            return { ...result, soon: Date.now() - began < 1500, seen };
        },
        worker: {},
        inWorker(server) {
            const wss = new WebSocketServer({ noServer: true });
            server.on('upgrade', (req, socket, head) => {
                if (req.url === '/ws') {
                    wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (data) => ws.send(`echo of ${data}`)));
                } else {
                    socket.write(ANSWER);
                    socket.on('data', (data) => socket.write(`echo of ${data}`));
                    socket.on('end', () => socket.end());
                }
            });
        },
    },

    'a worker killed': {
        async run() {
            const seen = watch();
            const port = {};
            const workers = await forkListening(2, port);
            workers[0].process.kill('SIGKILL');
            await exited(workers[0]);
            const answers = await spread(port.address.port, 10);
            const [replacement] = await forkListening(1, port);
            const both = await spread(port.address.port, 10);
            const exits = [workers[1], replacement].map(exited);
            await new Promise((resolve) => cluster.disconnect(resolve));
            await Promise.all(exits);
            return { seen: [...seen.slice(0, 5), ...seen.slice(5).sort()], answers, both, replacement: replacement.id };
        },
        worker: {},
    },

    'the primary dies': {
        async run() {
            const workers = await forkListening(2, {});
            process.send({ pids: workers.map((worker) => worker.process.pid) });
            await wait(50);
            process.kill(process.pid, 'SIGKILL');
        },
        worker: {},
    },

    'the worker disconnects itself': {
        async run() {
            const seen = watch();
            const port = {};
            const [worker] = await forkListening(1, port);
            worker.send('disconnect');
            await exited(worker);
            return { seen, after: await request(port.address.port) };
        },
        worker: {},
        inWorker: () => process.on('message', () => cluster.worker.disconnect()),
    },

    'listen() refused': {
        async run() {
            const taken = http.createServer().listen(0, host);
            await event(taken, 'listening');
            const worker = cluster.fork({ PORT: taken.address().port });
            const [error] = await event(worker, 'message');
            error.message = error.message.replace(/\d+$/, 'port');
            error.port = error.port === taken.address().port;
            taken.close();
            worker.kill();
            await exited(worker);
            return { error, state: worker.state };
        },
        worker: () => ({ args: [Number(process.env.PORT), host] }),
    },

    'exclusive: each worker listens itself': {
        async run() {
            const seen = watch();
            const ports = new Set();
            for (let i = 0; i < 2; i++) {
                const worker = cluster.fork();
                const [port] = await event(worker, 'message');
                ports.add(port);
            }
            const states = Object.values(cluster.workers).map((worker) => worker.state);
            const answers = [];
            for (const port of ports) answers.push(await spread(port, 3));
            for (const worker of Object.values(cluster.workers)) worker.kill('SIGKILL');
            await Promise.all(Object.values(cluster.workers).map(exited));
            return { ports: ports.size, states, answers, seen: seen.filter((line) => line.startsWith('listening')) };
        },
        worker: { args: [{ port: 0, host, exclusive: true }] },
        inWorker: (server) => {
            server.removeAllListeners('listening');
            server.on('listening', () => process.send(server.address().port));
        },
    },

    'exclusive: the port of another worker is taken': {
        async run() {
            const free = http.createServer().listen(0, host);
            await event(free, 'listening');
            const port = free.address().port;
            await new Promise((resolve) => free.close(resolve));
            const messages = [];
            for (let i = 0; i < 2; i++) {
                const [message] = await event(cluster.fork({ PORT: port }), 'message');
                messages.push(message.code ?? message);
            }
            for (const worker of Object.values(cluster.workers)) worker.kill('SIGKILL');
            return messages;
        },
        worker: () => ({ args: [{ port: Number(process.env.PORT), host, exclusive: true }] }),
    },

    'reusePort: the workers share the port without the primary': {
        async run() {
            const free = http.createServer().listen(0, host);
            await event(free, 'listening');
            const port = free.address().port;
            await new Promise((resolve) => free.close(resolve));
            const seen = watch();
            const messages = [];
            for (let i = 0; i < 2; i++) messages.push((await event(cluster.fork({ PORT: port }), 'message'))[0]);
            const answers = Object.keys(await spread(port, 60)).sort();
            for (const worker of Object.values(cluster.workers)) worker.kill('SIGKILL');
            return { messages, answers, seen };
        },
        worker: () => ({ args: [{ port: Number(process.env.PORT), host, reusePort: true }] }),
        /* since Node 22.12, where the system has SO_REUSEPORT that distributes */
        skip: () => (process.platform !== 'linux' ? 'no reusePort here' : ''),
    },

    'a unix socket': {
        async run() {
            const file = path.join(os.tmpdir(), `uws-cluster-${process.pid}.sock`);
            const seen = [];
            for (let i = 0; i < 2; i++) await event(cluster.fork({ FILE: file }), 'listening');
            const answers = await spread(file, 10);
            seen.push(fs.existsSync(file));
            await new Promise((resolve) => cluster.disconnect(resolve));
            await wait(50);
            seen.push(fs.existsSync(file));
            return { answers, seen };
        },
        worker: () => ({ args: [process.env.FILE] }),
        skip: async () => {
            const file = path.join(os.tmpdir(), `uws-probe-${process.pid}.sock`);
            const server = http.createServer().listen(file);
            const refused = await Promise.race([event(server, 'error'), event(server, 'listening')]);
            server.close();
            return refused.length ? `binding a unix socket is refused here: ${refused[0].code}` : '';
        },
    },

    /* A new worker, and when it listens the old one is told to stop, all the while requests come in, on connections
     * kept and on ones for a single request. A client whose kept connection is closed before a byte of the answer came
     * asks again on a new one, as RFC 9112 9.3.1 has it and browsers and proxies do */
    'a rolling reload under load loses no request': {
        alone: true,
        async run({ tls, stop = (worker) => worker.disconnect() }) {
            const port = {};
            const old = await forkListening(3, port);
            const result = { failed: [], requests: 0, exits: [], slowest: 0 };
            let going = true;
            let retried = 0;
            const client = async (agent, gap) => {
                while (going) {
                    let answer = await request(port.address.port, { tls, agent, pathname: `/after/${Math.random() * 8 | 0}` });
                    if (answer.error === 'ECONNRESET' && answer.reused) {
                        retried++;
                        answer = await request(port.address.port, { tls, agent, pathname: '/after/1' });
                    }
                    result.requests++;
                    if (answer.status !== 200) result.failed.push(answer.error ?? answer.status);
                    if (gap) await wait(Math.random() * gap);
                }
            };
            const Agent = tls ? https.Agent : http.Agent;
            const agents = Array.from({ length: 12 }, () => new Agent({ keepAlive: true, maxSockets: 1 }));
            const clients = agents.map((agent, i) => client(agent, i % 3 * 4));
            for (let i = 0; i < 4; i++) clients.push(client(false, 2));
            await wait(300);
            for (const worker of old) {
                await forkListening(1, port);
                const began = Date.now();
                stop(worker);
                await exited(worker);
                result.exits.push([worker.process.exitCode, worker.process.signalCode]);
                result.slowest = Math.max(result.slowest, Date.now() - began);
            }
            await wait(300);
            going = false;
            await Promise.all(clients);
            for (const agent of agents) agent.destroy();
            await new Promise((resolve) => cluster.disconnect(resolve));
            console.error(`    ${result.requests} requests, ${retried} asked again, slowest exit of a worker ${result.slowest} ms`);
            return { failed: result.failed, exits: result.exits, enough: result.requests > 200, soon: result.slowest < 2000 };
        },
        worker: {},
        expected: { failed: [], exits: [[0, null], [0, null], [0, null]], enough: true, soon: true },
    },
};
scenarios['a rolling reload under load loses no request, TLS'] = {
    ...scenarios['a rolling reload under load loses no request'],
    run: () => scenarios['a rolling reload under load loses no request'].run({ tls: true }),
    worker: { tls: true },
};
const held = scenarios['upgraded connections hold a worker that is disconnected, until they close'];
scenarios['upgraded connections hold a worker that is disconnected, until they close, TLS'] = { ...held, run: () => held.run({ tls: true }), worker: { tls: true } };
scenarios['upgraded connections hold a worker that is disconnected, the operating system distributes'] = { ...held, policy: 'none' };
/* As "pm2 reload" does it (pm2 7): SIGINT to the old worker, and SIGKILL if it still lives 1.6 s later. The worker
 * disconnects before it exits, which waits for the primary: else the connection that the primary hands over at that
 * moment is lost, also on node:http */
scenarios['a rolling reload by signals loses no request'] = {
    ...scenarios['a rolling reload under load loses no request'],
    run: () => scenarios['a rolling reload under load loses no request'].run({
        stop(worker) {
            worker.process.kill('SIGINT');
            const late = setTimeout(() => worker.process.kill('SIGKILL'), 1600);
            worker.once('exit', () => clearTimeout(late));
        },
    }),
    inWorker: (server) => process.on('SIGINT', () => server.close(() => {
        cluster.worker.once('disconnect', () => process.exit(0));
        cluster.worker.disconnect();
    })),
};

/* The primary of a scenario, in a process of its own, which sends what it saw */
async function primary(name) {
    const scenario = scenarios[name];
    cluster.schedulingPolicy = scenario.policy === 'none' ? cluster.SCHED_NONE : cluster.SCHED_RR;
    const result = await scenario.run({});
    process.send({ result });
    process.disconnect();
}

function worker(name) {
    const scenario = scenarios[name];
    const server = serve(typeof scenario.worker === 'function' ? scenario.worker() : scenario.worker);
    scenario.inWorker?.(server);
}

const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

/* What a scenario gives on an engine, or why it gave nothing within the time */
async function outcome(name, engine) {
    const child = spawn(process.execPath, [__filename], {
        env: { ...process.env, ENGINE: engine, SCENARIO: name },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        detached: true,
    });
    let result;
    let pids;
    child.on('message', (message) => {
        if (message.pids) pids = message.pids;
        else result = message.result;
    });
    const late = setTimeout(() => { result = 'no result within 30 s'; child.kill('SIGKILL'); }, 30000);
    const [code, signal] = await event(child, 'exit');
    clearTimeout(late);
    if (pids !== undefined) {
        for (let i = 0; i < 40 && pids.some(alive); i++) await wait(50);
        result = { signal, workersLeft: pids.filter(alive).length };
    }
    /* what is left of it, if anything: the group is its own */
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nothing is */ }
    return result ?? `exit ${code} ${signal}`;
}

async function main() {
    const only = process.argv[2] === '--only' ? process.argv[3] : '';
    let failures = 0;
    let passed = 0;
    for (const [name, scenario] of Object.entries(scenarios)) {
        if (!name.includes(only)) continue;
        const skipped = createsServer && scenario.alone ? 'what node:http does not do' : await scenario.skip?.();
        if (skipped) {
            console.log(`Test skipped: ${name} (${skipped})`);
            continue;
        }
        const [target, reference] = await Promise.all([outcome(name, 'target'), scenario.alone ? scenario.expected : outcome(name, 'reference')]);
        if (JSON.stringify(target) === JSON.stringify(reference)) {
            passed++;
            console.log(`Test passed: ${name}`);
        } else {
            failures++;
            console.error(`Test failed: ${name}\n  expected ${JSON.stringify(reference)}\n  actual   ${JSON.stringify(target)}`);
        }
        if (process.env.VERBOSE) console.log(`  ${JSON.stringify(target)}`);
    }
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log(`All ${passed} cluster tests passed`);
    }
}

if (SCENARIO === undefined) main();
else if (cluster.isPrimary) primary(SCENARIO);
else worker(SCENARIO);
