/* The server's 'upgrade' event under random load: the same connections, drawn from a seed, to Express on node:http(s) and
 * to this package. Raw ones send both ways at once, in pieces of any size, with pauses of either reader, and end in order
 * or are given up anywhere by either side; those of ws echo messages of any size and close or vanish. All that was sent
 * must come, in order, up to where a side gave up, and both servers must agree on the rest. Then, for this package alone,
 * connections by the thousand that come and go in the worst ways, after which descriptors and memory must be back.
 * Run with each Node, after the build copied src to dist: node upgrade-random.js
 * SEED (default: a new one), CONNECTIONS (of each kind, 200), CHURN (3000), CREATE_SERVER=1 (over TCP the server of
 * http.createServer(app) in place of that of app.listen()) */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');
const v8 = require('v8');
const vm = require('vm');
const { isDeepStrictEqual } = require('util');
const { listeningAsTold } = require('./compat/lib/create-server.js');
const target = listeningAsTold(require('../../dist/index.js'));
const { ANSWER, WebSocketServer } = require('./compat/lib/upgrade.js');
const WebSocket = require('ws');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const CONNECTIONS = Number(process.env.CONNECTIONS ?? 200);
const CHURN = Number(process.env.CHURN ?? 3000);
const AT_ONCE = 40;
const host = '127.0.0.1';
const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');
const key = path.join(misc, 'key.pem');
const cert = path.join(misc, 'cert.pem');

const express = require('express');
const servers = {
    reference: (secure) => (secure ? https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, express()) : http.createServer(express())).listen(0, host),
    target: (secure) => target().listen(secure ? target.SSLApp({ key_file_name: key, cert_file_name: cert }) : target.App(), 0, host),
};

/* Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* From 0 to almost 2^bits, small ones as often as large ones */
const size = (random, bits) => Math.floor(2 ** (random() * bits)) - 1;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* What is sent is a place in these bytes, so what arrives can be checked wherever it stops */
const POOL = Buffer.alloc((1 << 20) + 7);
const fill = generator(1);
for (let i = 0; i < POOL.length; i++) POOL[i] = fill() * 256;

/* Writes total bytes as the stream takes them */
function send(stream, offset, total, random, done) {
    let at = 0;
    const next = () => {
        while (at < total && !stream.destroyed) {
            const place = (offset + at) % POOL.length;
            const data = POOL.subarray(place, place + Math.min(total - at, size(random, 18) + 1));
            at += data.length;
            if (!stream.write(data)) {
                stream.once('drain', next);
                return;
            }
            if (random() < 0.02) {
                setTimeout(next, random() * 10);
                return;
            }
        }
        if (at === total) done();
    };
    next();
}

/* Checks what comes of a stream, which stops reading now and then */
function receive(stream, offset, random, seen) {
    stream.on('data', (data) => {
        for (let i = 0; i < data.length;) {
            const place = (offset + seen.length) % POOL.length;
            const length = Math.min(data.length - i, POOL.length - place);
            if (POOL.compare(data, i, i + length, place, place + length) !== 0) seen.wrong = true;
            seen.length += length;
            i += length;
        }
        seen.progress?.();
        if (random() < 0.05) {
            stream.pause();
            setTimeout(() => stream.resume(), random() * 10);
        }
    });
}

/* One raw connection. The answer of the server comes first, and the server knows its plan by the path */
function rawPlan(seed) {
    const random = generator(seed);
    const plan = { seed, up: size(random, 22), down: size(random, 22), offset: Math.floor(random() * POOL.length), noDelay: random() < 0.5 };
    if (random() < 0.3) {
        plan.givesUp = ['client', 'client resets', 'server'][Math.floor(random() * 3)];
        plan.at = random() * plan.down;
    }
    return plan;
}

function serveRaw(server, secure, results) {
    server.on('upgrade', (req, socket, head) => {
        const plan = rawPlan(Number(req.url.slice(1)));
        const random = generator(plan.seed + 1);
        const result = results[plan.seed] = { up: { length: 0 }, events: [] };
        for (const name of ['end', 'finish', 'close']) socket.on(name, () => result.events.push(name));
        socket.on('error', (err) => {
            result.error = err.code;
        });
        result.closed = new Promise((resolve) => socket.on('close', resolve));
        socket.setNoDelay(plan.noDelay);
        if (head.length) socket.unshift(head);
        receive(socket, plan.offset, random, result.up);
        socket.write(ANSWER);
        if (plan.givesUp === 'server') setTimeout(() => socket.destroy(), random() * 30);
        send(socket, plan.offset + 1, plan.down, random, () => socket.end());
    });
}

async function runRaw(seed, port, secure, results) {
    const plan = rawPlan(seed);
    const random = generator(seed + 2);
    const tcp = net.connect({ port, host, allowHalfOpen: true });
    const client = secure ? tls.connect({ socket: tcp, rejectUnauthorized: false }) : tcp;
    const down = { length: 0 };
    const closed = new Promise((resolve) => client.on('close', resolve));
    client.on('error', () => {});
    client.write(`GET /${seed} HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`);
    /* over TLS Node ends its side with ours, so there the client waits for all that comes */
    let sent = false;
    let ended = false;
    const end = () => {
        if (sent && (ended || !secure)) client.end();
    };
    const start = () => send(client, plan.offset, plan.up, random, () => {
        sent = true;
        end();
    });
    /* half of them do not wait for the answer */
    if (random() < 0.5) start();
    else client.once('data', start);
    client.on('end', () => {
        ended = true;
        end();
    });
    let answer = Buffer.alloc(0);
    const onAnswer = (data) => {
        answer = Buffer.concat([answer, data]);
        if (answer.length < ANSWER.length) return;
        client.off('data', onAnswer);
        client.pause();
        receive(client, plan.offset + 1, random, down);
        if (answer.length > ANSWER.length) client.unshift(answer.subarray(ANSWER.length));
        client.resume();
    };
    client.on('data', onAnswer);
    if (plan.givesUp?.startsWith('client')) {
        /* Node cannot reset what it has ended: there is no 'close' then */
        const giveUp = () => {
            if (down.length < plan.at || client.destroyed) return;
            if (plan.givesUp === 'client resets' && !client.writableEnded) tcp.resetAndDestroy();
            else client.destroy();
        };
        down.progress = giveUp;
        if (plan.at < 1) client.once('data', giveUp);
    }
    await closed;
    const result = results[seed];
    if (result === undefined) return { plan, answered: false };
    await result.closed;
    const whole = plan.givesUp === undefined;
    return {
        seed,
        answer: whole ? String(answer.subarray(0, ANSWER.length)) === ANSWER : undefined,
        wrong: Boolean(result.up.wrong || down.wrong),
        /* of a connection given up, how far it came is up to the clock */
        up: whole ? result.up.length : result.up.length <= plan.up,
        down: whole ? down.length : down.length <= plan.down,
        events: whole ? result.events.sort() : result.events.filter((name) => name === 'close'),
        error: whole ? result.error : undefined,
        bytes: result.up.length + down.length,
    };
}

function wsPlan(seed) {
    const random = generator(seed);
    return {
        random,
        messages: 1 + size(random, 6),
        compress: random() < 0.5,
        ending: ['client closes', 'server closes', 'client vanishes', 'server vanishes'][Math.floor(random() * 4)],
        pauses: random() < 0.3,
    };
}

function serveWs(server, secure, results) {
    const wss = new WebSocketServer({ server, perMessageDeflate: { threshold: 100 } });
    wss.on('connection', (ws, req) => {
        const seed = Number(req.url.slice(1));
        const plan = wsPlan(seed);
        const result = results[seed] = { messages: 0 };
        result.closed = new Promise((resolve) => ws.on('close', (code) => {
            result.code = code;
            resolve();
        }));
        ws.on('error', () => {});
        ws.on('message', (data, binary) => {
            result.messages++;
            ws.send(data, { binary });
            if (plan.pauses && plan.random() < 0.2) {
                ws.pause();
                setTimeout(() => ws.resume(), plan.random() * 10);
            }
            if (result.messages === plan.messages) {
                if (plan.ending === 'server closes') ws.close(4001, 'enough');
                if (plan.ending === 'server vanishes') ws.terminate();
            }
        });
    });
}

async function runWs(seed, port, secure, results) {
    const plan = wsPlan(seed);
    const random = generator(seed + 1);
    const tcp = net.connect(port, host);
    const ws = new WebSocket(`${secure ? 'wss' : 'ws'}://${host}:${port}/${seed}`, {
        perMessageDeflate: plan.compress,
        createConnection: () => (secure ? tls.connect({ socket: tcp, rejectUnauthorized: false }) : tcp),
    });
    ws.on('error', () => {});
    const closed = new Promise((resolve) => ws.on('close', resolve));
    await new Promise((resolve) => ws.on('open', resolve));
    const sent = [];
    let received = 0;
    let wrong = false;
    let bytes = 0;
    ws.on('message', (data, binary) => {
        const expected = sent[received++];
        if (!expected || expected.binary !== binary || !data.equals(expected.data)) wrong = true;
        bytes += data.length;
        if (received === plan.messages && plan.ending === 'client closes') ws.close(4000, 'done');
    });
    for (let i = 0; i < plan.messages; i++) {
        const place = Math.floor(random() * POOL.length);
        const binary = random() < 0.5;
        const part = POOL.subarray(place, place + size(random, 19));
        const data = binary ? part : Buffer.from(part.toString('base64'));
        sent.push({ data, binary });
        if (random() < 0.1) {
            /* in fragments */
            const middle = Math.floor(random() * data.length);
            ws.send(data.subarray(0, middle), { binary, fin: false });
            ws.ping();
            ws.send(data.subarray(middle), { fin: true });
        } else {
            ws.send(data, { binary });
        }
        if (random() < 0.2) await sleep(random() * 10);
    }
    if (plan.ending === 'client vanishes') setTimeout(() => (random() < 0.5 ? ws.terminate() : tcp.resetAndDestroy()), random() * 20);
    const code = await closed;
    const result = results[seed];
    await result.closed;
    const whole = plan.ending.endsWith('closes');
    return { seed, wrong, received: whole ? received : received <= plan.messages, seen: whole ? result.messages : undefined, codes: whole ? [code, result.code] : undefined, bytes: 2 * bytes };
}

/* All connections of a kind to one server: their outcomes, in the order of the seeds */
async function load(listen, secure, serve, run, seeds) {
    const server = listen(secure);
    await new Promise((resolve) => server.on('listening', resolve));
    const { port } = server.address();
    const results = {};
    serve(server, secure, results);
    const outcomes = [];
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (next < seeds.length) {
            const i = next++;
            const timer = setTimeout(() => {
                console.error(`Test failed: the connection of seed ${seeds[i]} does not end (${serve.name}, ${secure ? 'TLS' : 'TCP'}, ${listen === servers.target ? 'target' : 'reference'})`);
                process.exit(1);
            }, 30000);
            outcomes[i] = await run(seeds[i], port, secure, results);
            clearTimeout(timer);
        }
    }));
    const left = await new Promise((resolve) => server.getConnections((err, count) => resolve(count)));
    server.close();
    return { outcomes, left };
}

/* Connections that come and go in the worst ways. Descriptors and memory after a first round and after the last */
async function churn(secure) {
    const server = servers.target(secure);
    await new Promise((resolve) => server.on('listening', resolve));
    const { port } = server.address();
    const wss = new WebSocketServer({ noServer: true });
    const codes = {};
    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {});
        if (req.headers.upgrade !== 'websocket') {
            socket.resume().on('end', () => socket.end());
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            ws.on('error', () => {});
            ws.on('close', (code) => {
                codes[code] = (codes[code] ?? 0) + 1;
            });
            ws.on('message', (data) => ws.send(data));
        });
    });
    const random = generator(SEED);
    const handshake = 'GET / HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
    const ways = [
        /* half a frame and gone, garbage, nothing at all, a reset behind more than a frame, an end without a close */
        (client) => client.write(Buffer.from([0x82, 0xfe, 0x10, 0x00, 1, 2, 3, 4, 5]), () => client.destroy()),
        (client) => client.write(POOL.subarray(random() * 1000, 2000)),
        (client) => client.destroy(),
        (client, tcp) => client.write(Buffer.concat([Buffer.from([0x82, 0xfe, 0xff, 0xff, 0, 0, 0, 0]), POOL.subarray(0, 65535)]), () => tcp.resetAndDestroy()),
        (client) => client.end(),
    ];
    const one = () => new Promise((resolve) => {
        const tcp = net.connect(port, host);
        const client = secure ? tls.connect({ socket: tcp, rejectUnauthorized: false }) : tcp;
        client.on('error', () => {});
        client.on('close', resolve);
        const way = ways[Math.floor(random() * ways.length)];
        const websocket = random() < 0.8;
        client.write(websocket ? handshake : handshake.replace('websocket\r\n', 'nothing\r\n'));
        if (websocket) client.once('data', () => way(client, tcp));
        else setTimeout(() => (random() < 0.5 ? client.destroy() : tcp.resetAndDestroy()), random() * 5);
        client.resume();
    });
    const round = async (count) => {
        let next = 0;
        await Promise.all(Array.from({ length: 100 }, async () => {
            while (next++ < count) await one();
        }));
        for (let i = 0; i < 200 && (await connections()) !== 0; i++) await sleep(10);
        await sleep(50);
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc');
        for (let i = 0; i < 3; i++) {
            gc();
            await sleep(20);
        }
        const { rss, heapUsed, external } = process.memoryUsage();
        return { rss, heapUsed, external, descriptors: fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd').length : 0 };
    };
    const connections = () => new Promise((resolve) => server.getConnections((err, count) => resolve(count)));
    const before = await round(Math.max(1000, CHURN / 10));
    const after = await round(CHURN);
    const left = { connections: await connections(), clients: wss.clients.size, descriptors: after.descriptors - before.descriptors };
    server.close();
    return { left, codes, grown: Object.fromEntries(['rss', 'heapUsed', 'external'].map((name) => [name, Math.round((after[name] - before[name]) / 1024)])) };
}

(async () => {
    console.log(`SEED=${SEED}`);
    let failures = 0;
    const check = (name, passed, detail) => {
        if (!passed) failures++;
        console.log(`Test ${passed ? 'passed' : 'failed'}: ${name}, ${detail}`);
    };
    for (const secure of [false, true]) {
        for (const [kind, serve, run] of [['raw', serveRaw, runRaw], ['ws', serveWs, runWs]]) {
            const seeds = Array.from({ length: CONNECTIONS }, (_, i) => SEED + i * 10);
            const bytes = [];
            const [expected, actual] = [await load(servers.reference, secure, serve, run, seeds), await load(servers.target, secure, serve, run, seeds)];
            for (const { outcomes } of [expected, actual]) {
                bytes.push(outcomes.reduce((sum, outcome) => sum + outcome.bytes, 0));
                for (const outcome of outcomes) delete outcome.bytes;
            }
            const different = actual.outcomes.filter((outcome, i) => outcome.wrong || !isDeepStrictEqual(outcome, expected.outcomes[i]));
            const name = `${CONNECTIONS} ${kind} connections over ${secure ? 'TLS' : 'TCP'}`;
            check(name, different.length === 0 && actual.left === expected.left,
                `${(bytes[0] / 1e6).toFixed(0)} MB on the reference, ${(bytes[1] / 1e6).toFixed(0)} MB on the target`);
            for (const outcome of different.slice(0, 5)) {
                console.log(JSON.stringify({ actual: outcome, expected: expected.outcomes.find((each) => each.seed === outcome.seed) }));
            }
            if (actual.left !== expected.left) console.log(`connections left: ${actual.left}, not ${expected.left}`);
        }
    }
    for (const secure of [false, true]) {
        const { left, codes, grown } = await churn(secure);
        check(`${CHURN} connections that come and go over ${secure ? 'TLS' : 'TCP'}`, left.connections === 0 && left.clients === 0 && left.descriptors <= 0 && grown.heapUsed + grown.external < 2048,
            `left: ${JSON.stringify(left)}, grown (KiB): ${JSON.stringify(grown)}, closed: ${JSON.stringify(codes)}`);
    }
    console.log(failures ? `${failures} random tests failed (SEED=${SEED})` : 'All random tests passed');
    process.exit(failures ? 1 : 0);
})();
