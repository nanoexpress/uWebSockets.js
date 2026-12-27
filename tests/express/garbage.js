'use strict';

/* What a finished request leaves behind dies with the young generation.
 *
 * V8 collects its young generation often, and what died there costs it nothing. But an object of the old generation
 * that points to young ones keeps them through these collections, whether it is alive or not, until a full one. When
 * such an object is made for each request, every request and all that hangs on it (req.body, res.locals) outlive the
 * young generation, are copied, and fill the old one: with bodies of 100 kB the collector then took a third of the
 * server's time. It was the next() of a router: V8 makes a function literal that is assigned straight to a property
 * (`this.next = (err) => ...`) in the old generation, as a method set up once would be, until its optimizing compiler
 * has the code (see Walk in src/express/router.js, and benchmark/optimizations/express-young-generation.md).
 *
 * The same holds for an old object that a connection has: a connection that waited for its next request is in the
 * old generation, with what the layer keeps for it. An emitter takes a new table of listeners when its last one is
 * removed, and the table that the socket had until then still pointed to the listeners which on-finished, morgan or
 * res.sendFile() had put there for the request (see SocketEvents in src/express/http.js).
 *
 * Each request of tier-up.js goes to a server of its own, whose first middleware hangs BALLAST on the request and on
 * res.locals: ROUNDS times REQUESTS of them, each round after a full collection, and each request of a round on a
 * connection of its own that was there before that collection. Two collections of the young generation must then
 * have freed what the requests of the round held: the heap may be LIMIT larger than before them. A full collection
 * must leave no more either, or the layer holds on to requests. (A round is short, so that V8 does not start a full
 * collection of its own in it, which would hide what the young ones left.)
 *
 *   node garbage.js [--target <dist/index.js>] [--only <text in the name>] [--verbose]
 * Node only: gc() is V8's. */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { CASES } = require('./tier-up');

const argument = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const target = path.resolve(argument('--target') ?? path.join(__dirname, '..', '..', 'dist', 'index.js'));
const ROUNDS = 3;
/* of a round, and the connections: each has one of them */
const REQUESTS = 8;
/* parsed, about 0.3 MB of objects: a request holds it twice */
const BALLAST = JSON.stringify(Array.from({ length: 2000 }, (unused, i) => ({ id: 100000 + i, name: `item-${100000 + i}`, tags: ['a', 'b'] })));
/* MB: what three requests hold, of the 4.6 MB of a round */
const LIMIT = 2;

/* the server of one case */
if (process.argv[2] === '--serve') {
    const v8 = require('v8');
    const express = require(target);
    const app = express();
    app.use((req, res, next) => {
        req.ballast = JSON.parse(BALLAST);
        res.locals.ballast = JSON.parse(BALLAST);
        next();
    });
    CASES[Number(process.argv[3])][2](express, app, argument('--files'));
    const used = () => v8.getHeapStatistics().used_heap_size / 1048576;
    let before = 0;
    const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
    process.on('message', (message) => {
        if (message === 'before') {
            global.gc();
            global.gc();
            before = used();
            process.send({});
        } else if (message === 'after') {
            global.gc({ type: 'minor' });
            global.gc({ type: 'minor' });
            const young = used() - before;
            global.gc();
            global.gc();
            process.send({ young, full: used() - before });
        } else {
            process.exit(0);
        }
    });
    return;
}

if (process.versions.bun) {
    console.log("garbage: skipped, gc() is V8's");
    return;
}

/* the request, once on the connection of each agent, one after the other: rejects on another status than the case's */
async function send(agents, port, { method = 'GET', path: url, headers = {}, body, status = 200 }) {
    for (const agent of agents) {
        await new Promise((resolve, reject) => {
            const req = http.request({ agent, port, host: '127.0.0.1', method, path: url, headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
                res.resume();
                res.on('end', () => (res.statusCode === status ? resolve() : reject(new Error(`answered ${res.statusCode}, not ${status}`))));
            });
            req.on('error', reject);
            if (headers.Expect === undefined) req.end(body);
            else req.on('continue', () => req.end(body));
        });
    }
}

async function one(index, files) {
    const [name, request] = CASES[index];
    const child = spawn(process.execPath, ['--expose-gc', __filename, '--serve', String(index), '--target', target, '--files', files], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let ended = null;
    const exited = new Promise((resolve) => child.on('exit', (code) => { ended = new Error(`the server ended (${code})`); resolve(); }));
    const answer = () => new Promise((resolve, reject) => {
        if (ended) return reject(ended);
        child.once('message', resolve);
        exited.then(() => reject(ended));
    });
    const ask = (what) => { child.send(what); return answer(); };
    const agents = Array.from({ length: REQUESTS }, () => new http.Agent({ keepAlive: true, maxSockets: 1 }));
    const problems = [];
    let note = '';
    try {
        const { port } = await answer();
        /* the connections; and what the first requests load and compile is not theirs */
        await send(agents, port, request);
        let young = 0;
        let full = 0;
        for (let round = 0; round < ROUNDS; round++) {
            await ask('before');
            await send(agents, port, request);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const left = await ask('after');
            young = Math.max(young, left.young);
            full = Math.max(full, left.full);
        }
        note = `${young.toFixed(1)} MB more after two young collections, ${full.toFixed(1)} MB after a full one`;
        if (young > LIMIT) problems.push(`${young.toFixed(1)} MB of ${REQUESTS} requests outlived two collections of the young generation`);
        if (full > LIMIT) problems.push(`${full.toFixed(1)} MB of ${REQUESTS} requests outlived a full collection`);
    } catch (err) {
        problems.push(err.message);
    }
    for (const agent of agents) agent.destroy();
    if (!ended) child.send('exit');
    await exited;
    return { name, problems, note };
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'garbage-'));
    let results = [];
    try {
        fs.writeFileSync(path.join(dir, 'file.txt'), 'x'.repeat(1000));
        fs.writeFileSync(path.join(dir, 'file.txt.gz'), require('zlib').gzipSync('x'.repeat(1000)));
        fs.writeFileSync(path.join(dir, 'index.html'), '<p>index</p>');
        fs.writeFileSync(path.join(dir, 'view.tpl'), '');
        const only = argument('--only');
        const queue = CASES.map((entry, index) => index).filter((index) => !only || CASES[index][0].includes(only));
        /* four servers at a time */
        await Promise.all(Array.from({ length: 4 }, async () => {
            while (queue.length) {
                const index = queue.shift();
                results[index] = await one(index, dir);
            }
        }));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    results = results.filter(Boolean);
    let failed = 0;
    for (const result of results) {
        if (result.problems.length) failed++;
        if (result.problems.length || process.argv.includes('--verbose')) console.log(`${result.problems.length ? 'FAIL' : 'ok  '} ${result.name}: ${result.problems.join('; ') || result.note}`);
    }
    console.log(`garbage: ${failed ? 'FAIL' : 'PASS'}, ${results.length} requests ${ROUNDS} times ${REQUESTS} times each, ${failed} whose requests outlive the young generation, node ${process.version}`);
    process.exit(failed ? 1 : 0);
})();
