/* Responses as middleware makes them, drawn from a seed: header fields set, appended to, removed and set again in any order,
 * through the response and through node:http's own methods, with names in any case and values good and bad, up to more than a
 * response usually has; then the body, whole or in parts, some of them a tick, a turn of the loop or a timer later, as
 * strings and Buffers, of which the caller reuses the bytes once write() has called back; some write megabytes to a client
 * that does not read at first, and wait for 'drain'. The same program runs on Express over node:http and on this package:
 * what each step returned or threw, and what the client got, must be the same. Some clients leave half way; then the
 * response has to close. Node only, after the build copied src to dist:
 *   node response-random.js [--target <dist/index.js>] [--against <a main, or express>]
 * SEED (default: a new one), REQUESTS (4000), PROGRAM (one that failed, alone) */
const crypto = require('crypto');
const http = require('http');
const path = require('path');

const argument = (name, value) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : value);
const main = (name) => (name === 'express' ? name : path.resolve(name));
const target = main(argument('--target', path.join(__dirname, '..', '..', 'dist', 'index.js')));
const reference = main(argument('--against', 'express'));
const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const REQUESTS = Number(process.env.REQUESTS ?? 4000);
const AT_ONCE = 32;
const LIMIT_MS = 10000;

/* Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const NAMES = ['X-Powered-By', 'x-powered-by', 'X-Frame-Options', 'Vary', 'vary', 'ETag', 'Cache-Control', 'Set-Cookie', 'set-cookie', 'X-A', 'X-B', 'x-b', 'X-B', 'Link', 'Content-Language', 'X-Content-Type-Options', '7', 'x y', ''];
const VALUES = ['DENY', 'nosniff', 'Accept-Encoding', 'no-store, max-age=0', 'é', '', ' a ', 'x'.repeat(2000), 'line\nbreak', '€', 7, 0, true, null, undefined, ['a=1', 'b=2'], [], ['one']];
const SIZES = [1, 1, 10, 100, 1500, 5000, 16383, 16384, 40000, 200000];
const ENCODINGS = [undefined, 'utf8', 'utf-8', 'latin1', 'hex', 'base64'];
const LATER = ['now', 'now', 'now', 'microtask', 'tick', 'turn', 'turn', 'timer'];

/* The program of a request: the same on both sides */
function program(seed) {
    const next = generator(seed);
    const int = (n) => Math.floor(next() * n);
    const any = (list) => list[int(list.length)];
    const steps = [];
    const count = next() < 0.15 ? 60 : int(14);
    for (let i = 0; i < count; i++) {
        const name = count === 60 && next() < 0.8 ? `X-Field-${int(45)}` : any(NAMES);
        const step = any(['set', 'set', 'set', 'set', 'set', 'append', 'remove', 'remove', 'get', 'has', 'names', 'raw', 'all', 'node set', 'node append', 'node remove', 'res.set']);
        steps.push([step, name, next() < 0.2 ? `${int(1000)} ms` : structuredClone(any(VALUES))]);
    }
    const body = any(['send', 'json', 'buffer', 'end', 'parts', 'parts', 'parts', 'parts']);
    const parts = [];
    const large = next() < 0.04;
    for (let i = 0; i < 1 + int(5); i++) {
        const size = large && next() < 0.6 ? 3e6 : any(SIZES);
        const encoding = any(ENCODINGS);
        const isCoded = encoding === 'hex' || encoding === 'base64';
        const text = isCoded || next() < 0.5 ? 'ab12'.repeat(Math.ceil(size / 4)) : 'é€ü4'.repeat(Math.ceil(size / 4)).slice(0, size);
        parts.push({ later: any(LATER), text, encoding, buffer: next() < 0.4, called: next() < 0.5, drains: next() < 0.5 });
    }
    return {
        steps, body, parts, large, headFirst: next() < 0.2, withLength: next() < 0.4, ends: any(['with the last', 'alone', 'alone']), endsLater: any(LATER),
        leaves: next() < 0.04 ? 1 + int(30000) : 0,
    };
}

const node = http.OutgoingMessage.prototype;
const STEPS = {
    set: (res, name, value) => res.setHeader(name, value) === res,
    append: (res, name, value) => res.appendHeader(name, value) === res,
    remove: (res, name) => res.removeHeader(name),
    get: (res, name) => res.getHeader(name),
    has: (res, name) => res.hasHeader(name),
    names: (res) => res.getHeaderNames(),
    raw: (res) => res.getRawHeaderNames(),
    all: (res) => Object.entries(res.getHeaders()),
    'node set': (res, name, value) => node.setHeader.call(res, name, value) === res,
    'node append': (res, name, value) => node.appendHeader.call(res, name, value) === res,
    'node remove': (res, name) => node.removeHeader.call(res, name),
    'res.set': (res, name, value) => res.set(name, value) === res,
};

const bytesOf = (part) => Buffer.from(part.text, part.buffer ? 'utf8' : part.encoding);
const later = { now: (fn) => fn(), microtask: (fn) => void Promise.resolve().then(fn), tick: process.nextTick, turn: setImmediate, timer: (fn) => setTimeout(fn, 1) };

function write(res, part, log) {
    const chunk = part.buffer ? bytesOf(part) : part.text;
    const callback = part.called ? () => {
        log.called++;
        /* the bytes are the caller's again */
        if (part.buffer) chunk.fill(0);
    } : undefined;
    return part.buffer ? res.write(chunk, callback) : res.write(chunk, part.encoding, callback);
}

function answer(res, { steps, body, parts, headFirst, withLength, ends, endsLater }, log) {
    for (const [step, name, value] of steps) {
        try {
            /* as text: a list in it may be appended to later */
            log.steps.push(JSON.stringify(STEPS[step](res, name, value)));
        } catch (err) {
            log.steps.push([err.name, err.code, err.message]);
        }
    }
    if (body === 'send') return res.send('é, a text'.repeat(20));
    if (body === 'json') return res.json({ id: 1, name: 'Ada' });
    if (body === 'buffer') return res.send(Buffer.alloc(300, 'b'));
    if (body === 'end') return res.end('the end');
    if (withLength) res.setHeader('Content-Length', parts.reduce((sum, part) => sum + bytesOf(part).length, 0));
    if (headFirst) res.writeHead(201, { 'X-Head': 'first' });
    let i = 0;
    const next = () => {
        const part = parts[i++];
        const isLast = i === parts.length;
        if (isLast && ends === 'with the last') return res.end(part.buffer ? bytesOf(part) : part.text, part.encoding);
        const waits = !write(res, part, log) && part.drains;
        /* the head is out with the first part, whatever comes of the response */
        res.statusCode = 500;
        const goOn = isLast ? () => later[endsLater](() => res.end()) : () => later[parts[i].later](next);
        if (waits) res.once('drain', goOn);
        else goOn();
    };
    return later[parts[0].later](next);
}

function serve(name) {
    const express = require(name);
    const app = express();
    const logs = new Map();
    app.get('/:seed', (req, res) => {
        const log = { steps: [], called: 0, finished: false };
        log.closed = new Promise((resolve) => res.on('close', resolve));
        logs.set(req.params.seed, log);
        res.on('finish', () => { log.finished = true; });
        answer(res, program(Number(req.params.seed)), log);
    });
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => resolve({ name, logs, port: server.address().port, agent: new http.Agent({ keepAlive: true, maxSockets: AT_ONCE }) }));
    });
}

/* Fields node:http and uWS write themselves, in another place. How the body is framed is not compared: one that end()
 * gives whole after writeHead() has its length here, and goes in chunks with Node */
const OWN = ['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length'];
const FRAMING = ['date', 'transfer-encoding', 'content-length'];

function ask({ logs, port, agent }, seed, { leaves, large }) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, agent, path: `/${seed}` }, (res) => {
            const chunks = [];
            let length = 0;
            const own = [], fields = [];
            for (let i = 0; i < res.rawHeaders.length; i += 2) {
                const [name, value] = [res.rawHeaders[i], res.rawHeaders[i + 1]];
                if (!OWN.includes(name.toLowerCase())) fields.push([name, value]);
                else if (!FRAMING.includes(name.toLowerCase())) own.push(`${name}: ${value}`.toLowerCase());
            }
            res.on('error', () => {});
            if (large) {
                res.pause();
                setTimeout(() => res.resume(), 20);
            }
            res.on('data', (chunk) => {
                chunks.push(chunk);
                length += chunk.length;
                if (leaves && length >= leaves) req.destroy();
            });
            res.on('close', async () => {
                const log = logs.get(String(seed));
                await log.closed;
                logs.delete(String(seed));
                const body = Buffer.concat(chunks);
                resolve(leaves ? 'left' : { status: res.statusCode, message: res.statusMessage, fields, own: own.sort(), length: body.length, hash: crypto.createHash('sha1').update(body).digest('hex'), complete: res.complete, steps: log.steps, called: log.called, finished: log.finished });
            });
        });
        req.on('error', (err) => { if (!leaves) reject(err); });
        setTimeout(() => reject(new Error('no answer')), LIMIT_MS).unref();
    });
}

(async () => {
    if (process.versions.bun) {
        console.log('response-random: skipped, of node:http under Node');
        return;
    }
    const sides = [await serve(reference), await serve(target)];
    const seeds = generator(SEED);
    let sent = 0, left = 0, wrong = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (sent < REQUESTS && wrong < 10) {
            sent++;
            const seed = Number(process.env.PROGRAM ?? Math.floor(seeds() * 2 ** 31));
            const asked = program(seed);
            const [expected, got] = await Promise.all(sides.map((side) => ask(side, seed, asked).catch((err) => ({ error: err.message }))));
            if (asked.leaves) left++;
            if (JSON.stringify(expected) === JSON.stringify(got)) continue;
            wrong++;
            for (const key of Object.keys({ ...expected, ...got })) {
                const [a, b] = [String(JSON.stringify(expected[key])), String(JSON.stringify(got[key]))];
                if (a === b) continue;
                let at = 0;
                while (a[at] === b[at]) at++;
                console.log(`program ${seed}, ${key}, from character ${at}:\n  reference ${a.slice(Math.max(at - 60, 0), at + 100)}\n  target    ${b.slice(Math.max(at - 60, 0), at + 100)}`);
            }
        }
    }));
    console.log(`response-random: ${wrong ? 'FAIL' : 'PASS'}, ${sent} responses on both sides, ${left} of them left half way, ${wrong} different (seed ${SEED}), node ${process.version}`);
    process.exit(wrong ? 1 : 0);
})();
