/* The sockets of connections that come and go by the thousand, over TCP and TLS. Each client, drawn from a seed, sends some
 * requests and then leaves, is sent away or becomes something else, in any way; the server sees to it that every request has
 * the socket its connection came with, with what the requests before it left there, and that each socket closes once. After
 * that nothing may be left of them: no socket, no object of uWS, no descriptor, no memory. And an application that never
 * asks for a socket must have none. Of this package alone, on Node: node connection-random.js, after the build copied src
 * to dist. SEED (default: a new one), CONNECTIONS (3000), CREATE_SERVER=1 (over TCP the server of http.createServer(app) in
 * place of that of app.listen()) */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const v8 = require('v8');
const { createsServer, listeningAsTold } = require('./compat/lib/create-server.js');
const express = listeningAsTold(require('../../dist/index.js'));
const { ANSWER } = require('./compat/lib/upgrade.js');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const CONNECTIONS = Number(process.env.CONNECTIONS ?? 3000);
const AT_ONCE = 100;
const host = '127.0.0.1';
const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');
const files = { key_file_name: path.join(misc, 'key.pem'), cert_file_name: path.join(misc, 'cert.pem') };
const WEBSOCKET = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

/* Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition) {
    for (let i = 0; i < 500 && !condition(); i++) await sleep(10);
}

const listening = (server) => new Promise((resolve) => server.on('listening', () => resolve(server.address().port)));

/* The classes of what is made for a connection, to count the objects there are: the socket, the one it becomes at an
 * upgrade, what uWS has of it. NONE_LEFT are the prototype of the TLS socket, that of the socket which 'connection' of a
 * server of http.createServer(app) gives, and the object of uWS for each of TCP and TLS that the others are cloned from */
const classes = {};
const NONE_LEFT = JSON.stringify({ Socket: createsServer ? 2 : 1, HttpConnection: 2, UpgradedSocket: 0 });
const countObjects = () => JSON.stringify(Object.fromEntries(Object.entries(classes).map(([name, type]) => [name, v8.queryObjects(type, { format: 'count' })])));

function serve(secure) {
    const uws = secure ? express.SSLApp(files) : express.App();
    uws.ws('/ws', {});
    const app = express();
    const seen = { opened: 0, refused: 0, closed: 0, requests: 0, upgrades: 0, wrong: [] };
    const look = (req) => {
        const { socket } = req;
        const { state } = socket;
        const [client, n] = [req.headers['x-client'], Number(req.headers['x-request'])];
        if (state === undefined) {
            seen.wrong.push(`client ${client}, request ${n}: a socket that did not come with 'connection'`);
            return;
        }
        state.client ??= client;
        if (state.client !== client || state.requests !== n) seen.wrong.push(`client ${client}, request ${n}: the socket of client ${state.client} after ${state.requests}`);
        if (!secure && socket.remotePort !== Number(req.headers['x-port'])) seen.wrong.push(`client ${client}, request ${n}: the port of another`);
        state.requests++;
    };
    app.use((req, res, next) => {
        seen.requests++;
        look(req);
        if (res.socket !== req.socket || req.socket._httpMessage !== res) seen.wrong.push('the response has another socket');
        next();
    });
    app.get('/', (req, res) => res.send('now'));
    app.get('/later', (req, res) => setTimeout(() => res.send('later'), 2));
    app.post('/json', express.json(), (req, res) => res.json(req.body));
    app.post('/stream', (req, res) => {
        let length = 0;
        req.on('data', (data) => { length += data.length; });
        req.on('end', () => res.json({ length }));
        req.on('error', () => {});
    });
    app.get('/never', (req, res) => res.on('close', () => {}));
    app.get('/destroys', (req) => req.socket.destroy());
    app.get('/ends', (req, res) => {
        res.send('ends');
        req.socket.end();
    });
    app.get('/destroyed-idle', (req, res) => {
        res.send('soon');
        setTimeout(() => req.socket.destroy(), 3);
    });
    const server = app.listen(uws, 0, host);
    server.on('connection', (socket) => {
        classes.Socket ??= createsServer ? Object.getPrototypeOf(socket.constructor) : socket.constructor;
        classes.HttpConnection ??= socket._connection.constructor;
        socket.state = { client: undefined, requests: 0, closed: false };
        socket.on('close', () => {
            if (socket.state.closed || !socket.destroyed) seen.wrong.push(`client ${socket.state.client}: 'close' of a closed socket, or of an open one`);
            socket.state.closed = true;
            seen.closed++;
        });
        if (++seen.opened % 23 === 0) {
            seen.refused++;
            socket.destroy();
        }
    });
    server.on('upgrade', (req, socket) => {
        classes.UpgradedSocket = socket.constructor;
        seen.upgrades++;
        look(req);
        socket.on('error', () => {});
        socket.write(ANSWER);
        socket.on('data', (data) => socket.write(data));
        socket.on('end', () => socket.end());
    });
    return { server, seen };
}

const REQUESTS = [
    ['GET', '/', ''], ['GET', '/later', ''], ['POST', '/json', '{"x":"' + 'y'.repeat(50) + '"}'], ['POST', '/stream', 'z'.repeat(100000)], ['GET', '/missing', ''],
];
const ENDINGS = ['destroy', 'end', 'reset', 'never', 'close', '/destroys', '/ends', '/destroyed-idle', 'websocket', 'raw destroyed', 'raw ended'];

/* One client: some requests, now and then two at once, and an ending. Resolves when its connection is closed */
function visit(seed, port, secure) {
    const random = generator(seed);
    const ending = ENDINGS[Math.floor(random() * ENDINGS.length)];
    let left = Math.floor(random() * 5);
    let sent = 0;
    const tcp = net.connect(port, host);
    const client = secure ? tls.connect({ socket: tcp, rejectUnauthorized: false }) : tcp;
    const send = (method, url, body = '', headers = '') => client.write(`${method} ${url} HTTP/1.1\r\nHost: x\r\nX-Client: ${seed}\r\nX-Request: ${sent++}\r\nX-Port: ${tcp.localPort}\r\n`
        + `${body && `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`}${headers}\r\n${body}`);
    const end = () => {
        const leave = [() => client.destroy(), () => client.end(), () => tcp.resetAndDestroy()][Math.floor(random() * 3)];
        if (ending === 'destroy') client.destroy();
        else if (ending === 'end') client.end();
        else if (ending === 'reset') tcp.resetAndDestroy();
        else if (ending === 'never') {
            send('GET', '/never');
            setTimeout(leave, random() * 5);
        } else if (ending === 'close') {
            send('GET', '/', '', 'Connection: close\r\n');
        } else if (ending.startsWith('/')) {
            send('GET', ending);
        } else {
            send('GET', ending === 'websocket' ? '/ws' : '/raw', '', ending === 'websocket' ? WEBSOCKET : 'Connection: Upgrade\r\nUpgrade: x\r\n');
            if (ending === 'raw ended') setTimeout(() => client.end('bye'), random() * 5);
            else setTimeout(leave, random() * 5);
        }
    };
    /* the answers are counted by their status lines */
    let expected = 0;
    const next = () => {
        if (left-- === 0) {
            end();
            return;
        }
        for (let i = 0; i < (random() < 0.2 ? 2 : 1); i++) {
            expected++;
            send(...REQUESTS[Math.floor(random() * REQUESTS.length)]);
        }
    };
    client.on('data', (data) => {
        if (expected === 0) return;
        expected -= data.toString('latin1').split('HTTP/1.1 ').length - 1;
        if (expected === 0) next();
    });
    client.on('error', () => {});
    client.once(secure ? 'secureConnect' : 'connect', next);
    return new Promise((resolve) => client.on('close', resolve));
}

async function round(port, secure, seeds) {
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (next < seeds.length) await visit(seeds[next++], port, secure);
    }));
}

function usage() {
    const { heapUsed, external } = process.memoryUsage();
    return { heap: heapUsed + external, descriptors: fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd').length : 0 };
}

(async () => {
    console.log(`SEED=${SEED}`);
    let failures = 0;
    const check = (name, passed, detail) => {
        if (!passed) failures++;
        console.log(`Test ${passed ? 'passed' : 'failed'}: ${name}, ${detail}`);
    };
    for (const secure of [false, true]) {
        const over = secure ? 'TLS' : 'TCP';
        const { server, seen } = serve(secure);
        const port = await listening(server);
        const seeds = (count, from) => Array.from({ length: count }, (_, i) => SEED + from + i);
        const warm = Math.max(500, CONNECTIONS / 4);
        await round(port, secure, seeds(warm, CONNECTIONS));
        await until(() => seen.closed === seen.opened);
        await sleep(50);
        countObjects();
        const before = usage();
        await round(port, secure, seeds(CONNECTIONS, 0));
        await until(() => seen.closed === seen.opened);
        await sleep(50);
        /* (it collects what is garbage first) */
        const objects = countObjects();
        const after = usage();
        check(`${warm + CONNECTIONS} connections over ${over}`, seen.wrong.length === 0 && seen.opened === warm + CONNECTIONS && seen.closed === seen.opened && seen.upgrades > 0,
            `${seen.requests} requests, ${seen.upgrades} upgrades, ${seen.refused} refused, ${seen.opened} opened, ${seen.closed} closed, ${seen.wrong.length} wrong`);
        for (const line of seen.wrong.slice(0, 5)) console.log(line);
        check(`what is left of them over ${over}`, objects === NONE_LEFT && after.descriptors <= before.descriptors && after.heap - before.heap < 2 << 20,
            `${objects}, ${after.descriptors - before.descriptors} descriptors, ${Math.round((after.heap - before.heap) / 1024)} KiB`);
        server.closeAllConnections();
        server.close();

        /* an application that asks for no socket (express.json() does, as body-parser) */
        const app = express();
        app.get('/', (req, res) => res.send('now'));
        app.get('/later', (req, res) => setTimeout(() => res.send('later'), 2));
        app.post('/stream', (req, res) => {
            req.on('data', () => {});
            req.on('end', () => res.json({}));
        });
        const plain = secure ? app.listen(express.SSLApp(files), 0, host) : app.listen(0, host);
        const plainPort = await listening(plain);
        const clients = await Promise.all(Array.from({ length: 20 }, () => new Promise((resolve) => {
            const options = { port: plainPort, host, rejectUnauthorized: false };
            const client = secure ? tls.connect(options) : net.connect(options);
            let answers = 0;
            client.on('data', (data) => {
                answers += data.toString('latin1').split('HTTP/1.1 200').length - 1;
                if (answers < 6) client.write(request(answers));
                else resolve(client);
            });
            const request = (n) => {
                const [method, url, body] = [REQUESTS[0], REQUESTS[1], REQUESTS[3]][n % 3];
                return `${method} ${url} HTTP/1.1\r\nHost: x\r\n${body && `Content-Length: ${body.length}\r\n`}\r\n${body}`;
            };
            client.write(request(0));
        })));
        const made = countObjects();
        /* from Node 26 on a server of node:http closes those that have not asked yet, for which what uWS has of each is kept */
        const kept = createsServer && !secure && Number.parseInt(process.versions.node, 10) >= 26 ? clients.length : 0;
        check(`an application that asks for no socket over ${over}`, made === NONE_LEFT.replace('"HttpConnection":2', `"HttpConnection":${2 + kept}`),
            `${clients.length} connections open, ${made}`);
        for (const client of clients) client.destroy();
        plain.close();
    }
    console.log(failures ? `${failures} connection tests failed (SEED=${SEED})` : 'All connection tests passed');
    process.exit(failures ? 1 : 0);
})();
