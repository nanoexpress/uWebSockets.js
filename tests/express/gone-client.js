'use strict';
/* What an application sees of a client that has left, as Express shows it: what the callback of res.write() is told, whether
 * headersSent after an end() without a body, and the port of a client that reset its connection right behind its request.
 * node tests/express/gone-client.js, after the build copied src to dist: against Express on node:http */
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const WAYS = {
    'write() with a callback': (res, log) => {
        log(`write() ${res.write('x', (err) => log(`callback ${err ? `${err.code}: ${err.message}` : err}`))}`);
        res.end();
    },
    'write() of nothing': (res, log) => log(`write() ${res.write('', (err) => log(`callback ${err ? err.code : err}`))}`),
    'end()': (res) => res.end(),
    'end() with a body': (res) => res.end('x'),
    'end() after setHeader()': (res) => res.setHeader('X-A', '1').end(),
};

async function serve(express) {
    const lines = [];
    const app = express();
    let answered;
    app.get('/way/:n', (req, res) => {
        const [name, way] = Object.entries(WAYS)[req.params.n];
        res.on('error', (err) => lines.push(`${name}: 'error' ${err.code}`));
        res.on('close', () => setTimeout(() => {
            way(res, (text) => lines.push(`${name}: ${text}`));
            setTimeout(() => {
                lines.push(`${name}: headersSent ${res.headersSent}, writableEnded ${res.writableEnded}, writableFinished ${res.writableFinished}`);
                answered();
            }, 20);
        }, 5));
    });
    app.get('/port', (req, res) => {
        lines.push(`remotePort of a client that reset: ${typeof req.socket.remotePort}`);
        res.end();
        answered();
    });
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const visit = (url, leave) => new Promise((resolve) => {
        answered = resolve;
        const client = net.connect(server.address().port, '127.0.0.1', () => client.write(`GET ${url} HTTP/1.1\r\nHost: x\r\n\r\n`, () => leave(client)));
        client.on('error', () => {});
    });
    for (let n = 0; n < Object.keys(WAYS).length; n++) await visit(`/way/${n}`, (client) => setTimeout(() => client.destroy(), 20));
    await visit('/port', (client) => client.resetAndDestroy());
    return lines.join('\n');
}

if (process.argv[2] === 'child') {
    const subject = process.argv[3];
    serve(subject === 'express' ? require(path.join(__dirname, 'node_modules', 'express')) : require(subject)).then((out) => {
        process.stdout.write(out);
        process.exit(0);
    });
} else {
    const run = (subject) => {
        const { stdout, stderr } = spawnSync(process.execPath, [__filename, 'child', subject], { encoding: 'utf8', timeout: 30000 });
        if (stdout === '') console.log(stderr);
        return stdout.split('\n');
    };
    const expected = run('express');
    const found = run(path.join(__dirname, '..', '..', 'dist', 'index.js'));
    let failures = expected.length < 8 ? 1 : 0;
    for (let i = 0; i < Math.max(expected.length, found.length); i++) {
        if (expected[i] === found[i]) continue;
        failures++;
        console.log(`Express: ${expected[i]}\n  layer: ${found[i]}`);
    }
    console.log(failures === 0 ? `All ${expected.length} looks at a client that left are as with Express` : `${failures} looks at a client that left differ`);
    process.exit(failures === 0 ? 0 : 1);
}
