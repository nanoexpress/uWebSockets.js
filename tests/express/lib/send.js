/* The check of src/express/lib/send.js against send as express@5.3.0 resolves it (1.2.1):
 *   suite, suite-reference  send's own tests at the tag of that version, on this module and on the reference
 *   express                 Express's tests of res.sendFile and res.download at v5.3.0, on the real
 *                           express@5.3.0 with its send (and serve-static) replaced by these
 *   differential            seeded random requests to send() over node:http, this module against the
 *                           reference: status, headers but Date, body bytes and the events; then
 *                           clients that leave mid-download, which must leave no descriptor open. The same
 *                           again over the layer (src/express): both piped into its response
 *   kernel                  which files above 64 kB the kernel sends over the layer, and which are streamed; and
 *                           what the application does with the response meanwhile
 * FILES_DIFF_REQUESTS (default 2000, for each server) and FILES_DIFF_SEED (default 1) set the differential.
 * send.js reads a file of up to 64 kB with its stat in one call of uWS.readFile, which it takes from the package's
 * index.js: under Node the addon built in dist/ (src/ has none), under Bun src/bun.js. It does so for a response of
 * the layer only: over node:http it states files with fs.stat and streams them, as the reference does.
 * FILES_READFILE=none checks it without uWS.readFile, where it does so over the layer as well. */

'use strict';

const fs = require('fs');
const http = require('http');
const Module = require('module');
const path = require('path');
const { check } = require('./files/check');
const { TESTS, fetchSuite, resolveAround, runMocha } = require('./files/suite');
const diff = require('./files/differential');
const { KERNEL, makeFiles, serve, collect } = require('./files/kernel');

const LIB = path.join(__dirname, '../../../src/express/lib');

/* What require('../../index.js') gives send.js and the layer (see above) */
(() => {
    const none = process.env.FILES_READFILE === 'none';
    if (process.versions.bun && !none) return;
    const index = path.join(LIB, '../../index.js');
    const module = new Module(index);
    module.filename = index;
    module.loaded = true;
    const uWS = require(path.join(LIB, '../../../dist/index.js'));
    module.exports = none ? Object.create(uWS, { readFile: { value: undefined } }) : uWS;
    require.cache[index] = module;
})();
const EXPRESS = require.resolve('express', { paths: [TESTS] });
const REFERENCE = require.resolve('send', { paths: [EXPRESS] });
const VERSION = require(path.join(path.dirname(REFERENCE), 'package.json')).version;

const suite = (subject) => async () => {
    const dir = fetchSuite('pillarjs/send', VERSION);
    resolveAround(dir, subject, {});
    return runMocha(dir, ['test/send.js']);
};

async function express() {
    const dir = fetchSuite('expressjs/express', 'v5.3.0');
    require(path.join(dir, 'test/support/env'));
    resolveAround(dir, EXPRESS, { send: path.join(LIB, 'send.js'), 'serve-static': path.join(LIB, 'serve-static.js') });
    return runMocha(dir, ['test/res.sendFile.js', 'test/res.download.js']);
}

/* How a request is handed to send(): the options, what the path is, which events are listened to,
 * and what the response already has */
function randomCase(rand, tree) {
    const options = {};
    const maybe = (name, values) => {
        if (rand.chance(0.35)) options[name] = rand.pick(values);
    };
    const mode = rand.pick(['root', 'root', 'root', 'url', 'absolute']);
    if (mode !== 'absolute') {
        options.root = rand.pick([tree.root, tree.root, tree.root + '/', path.join(tree.root, 'dir'), tree.root + '/dir/..',
            path.join(tree.root, 'small.txt'), path.join(tree.root, 'missing'), path.relative(process.cwd(), tree.root)]);
    }
    maybe('dotfiles', ['allow', 'deny', 'ignore', undefined]);
    maybe('extensions', [false, 'html', ['htm', 'html', 'txt'], [], ['dir', 'html']]);
    maybe('index', [false, 'index.htm', ['index.html', 'index.htm'], [], 'default.htm', ['dir', 'index.html']]);
    maybe('etag', [true, false, 0, 'yes']);
    maybe('lastModified', [true, false]);
    maybe('maxAge', [0, 1000, '1d', '2.5 hrs', '30s', -5, Infinity, 'bogus', '1y', '2y', 123956, '500', '1.5h', '1 day',
        '3 MS', '-1d', '.5s', '1e3', ' 1d', '10 Minutes', NaN, null, '99999999999999999999 years']);
    maybe('maxage', [5000, '2h']);
    maybe('immutable', [true, false]);
    maybe('cacheControl', [true, false]);
    maybe('acceptRanges', [true, false]);
    maybe('start', [0, 1, 5, 100, 5000]);
    maybe('end', [0, 3, 50, 1e9, 2048]);
    maybe('highWaterMark', [4096, 1 << 20]);
    if (rand.chance(0.02)) options[rand.pick(['dotfiles', 'index', 'extensions'])] = rand.pick(['bogus', 42, true]);
    const presets = [['Content-Type', 'application/x-custom'], ['Cache-Control', 'no-cache'], ['ETag', 'W/"preset"'],
        ['Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT'], ['Accept-Ranges', 'none'], ['Content-Language', 'en'],
        ['Content-Encoding', 'identity'], ['X-Preset', 'yes']];
    const error = rand.chance(0.6);
    const directory = rand.chance(0.3);
    return {
        options,
        /* as serve-static hands them on */
        inherit: rand.chance(0.3),
        mode,
        error,
        directory,
        headers: rand.chance(0.3) ? rand.pick(['mark', 'cache-control', 'etag', 'content-type']) : null,
        file: rand.chance(0.3),
        streaming: rand.chance(0.3),
        preset: rand.chance(0.3) ? presets.filter(() => rand.chance(0.3)) : [],
        status: rand.pick([200, 200, 200, 200, 201, 404, 304]),
        /* send() then finds the headers sent; without 'error' and 'directory' listeners both throw */
        writeFirst: error && directory && rand.chance(0.1),
    };
}

function describeError(err) {
    return JSON.stringify({
        name: err.name, message: err.message, status: err.status, statusCode: err.statusCode, expose: err.expose,
        code: err.code, syscall: err.syscall, headers: err.headers, keys: Object.keys(err).sort(),
    });
}

/* The request handler: send() of a case, its listeners logging what they get */
function handler(send, cases, tree, logs) {
    return (req, res) => {
        const c = cases[Number(req.headers['x-case']) || 0];
        const log = [];
        if (req.headers['x-id'] !== undefined) logs[Number(req.headers['x-id'])] = log;
        const pathname = req.url.split('?')[0];
        const target = c.mode === 'url' ? req.url : c.mode === 'absolute' ? tree.root + pathname : pathname;
        for (const [name, value] of c.preset) res.setHeader(name, value);
        res.statusCode = c.status;
        if (c.writeFirst) res.write('first ');
        let stream;
        try {
            stream = send(req, target, c.inherit ? Object.create(c.options) : c.options);
        } catch (err) {
            res.statusCode = 500;
            res.end(`thrown ${err.name}: ${err.message}`);
            return;
        }
        if (c.error) {
            stream.on('error', (err) => {
                log.push(`error ${err.status}`);
                if (res.headersSent) {
                    res.end();
                    return;
                }
                res.statusCode = err.status || 500;
                res.end(describeError(err));
            });
        }
        if (c.directory) {
            stream.on('directory', (response, file) => {
                log.push(`directory ${response === res}`);
                res.end(`directory ${file}`);
            });
        }
        if (c.headers) {
            stream.on('headers', (response, file, stat) => {
                log.push(`headers ${response === res} ${file} ${stat.size}`);
                if (c.headers === 'mark') res.setHeader('X-Headers', encodeURIComponent(file));
                if (c.headers === 'cache-control') res.setHeader('Cache-Control', 'private');
                if (c.headers === 'etag') res.setHeader('ETag', '"from-listener"');
                if (c.headers === 'content-type') res.setHeader('Content-Type', 'text/x-listener');
            });
        }
        if (c.file) stream.on('file', (file, stat) => log.push(`file ${file} ${stat.size}`));
        if (c.streaming) {
            stream.on('stream', (file) => log.push(`stream ${file instanceof fs.ReadStream} ${file.readableHighWaterMark}`));
            stream.on('end', () => log.push('end'));
        }
        stream.pipe(res);
    };
}

/* A server of node:http, or of the layer with the handler as its one middleware; resolves to its port */
function listen(host, send, cases, tree, logs) {
    if (host === 'node:http') {
        const server = http.createServer(handler(send, cases, tree, logs));
        return diff.listen(server).then((port) => ({ port, close: () => server.close() }));
    }
    const app = require(path.join(LIB, '../index.js'))();
    app.use(handler(send, cases, tree, logs));
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
    });
}

async function differential() {
    const seed = Number(process.env.FILES_DIFF_SEED || 1);
    const requests = Number(process.env.FILES_DIFF_REQUESTS || 2000);
    const errors = [];
    process.on('uncaughtException', (err) => errors.push(`uncaught exception: ${err.stack}`));
    process.on('unhandledRejection', (err) => errors.push(`unhandled rejection: ${err && err.stack}`));
    const rand = diff.random(seed);
    const tree = diff.makeTree(rand);
    /* files of 1 byte, of 1 MB and around the 64 kB that send.js reads whole */
    for (const [name, size] of [['one.txt', 1], ['limit-1.bin', 65535], ['limit.bin', 65536], ['limit+1.bin', 65537], ['onemb.bin', 1048576]]) {
        const file = path.join(tree.root, name);
        const bytes = Buffer.alloc(size);
        for (let i = 0; i < size; i++) bytes[i] = (i * 31 + size) & 0xff;
        fs.writeFileSync(file, bytes);
        tree.entries.push({ name, file, dir: false, stat: fs.statSync(file) });
    }
    const cases = [{ options: { root: tree.root }, mode: 'root', preset: [], status: 200 }];
    while (cases.length < 300) cases.push(randomCase(rand, tree));
    const rounds = 10;
    const total = { seed, requests: 0, statuses: {}, failed: 0, differences: [], aborts: 0, leak: null, errors };
    for (const host of ['node:http', 'layer']) {
        const logs = [[], []];
        const servers = await Promise.all([require(path.join(LIB, 'send.js')), require(REFERENCE)].map((send, i) => listen(host, send, cases, tree, logs[i])));
        const ports = servers.map((s) => s.port);
        const result = await diff.compareServers(ports, requests, 8, (i) =>
            diff.randomRequest(rand, tree, '', [['X-Case', rand.int(cases.length)], ['X-Id', i]]));
        for (let i = 0; i < requests; i++) {
            const [mine, reference] = [JSON.stringify(logs[0][i]), JSON.stringify(logs[1][i])];
            if (mine !== reference && ++result.failed <= 20) result.differences.push(`#${i} events:\n    mine      ${mine}\n    reference ${reference}`);
        }
        const leak = await diff.abortDownloads(ports, '/video.mp4', rounds);
        for (const s of servers) s.close();
        total.requests += requests;
        for (const [status, n] of Object.entries(result.statuses)) total.statuses[status] = (total.statuses[status] || 0) + n;
        total.failed += result.failed;
        total.differences.push(...result.differences.map((d) => `${host} ${d}`));
        total.aborts += rounds * 3 * ports.length;
        if (leak) total.leak = `${total.leak ? total.leak + '; ' : ''}${host}: ${leak}`;
    }
    diff.removeTree(tree);
    return total;
}

async function kernel() {
    const { is, result } = collect();
    const send = require(path.join(LIB, 'send.js'));
    const layer = require(path.join(LIB, '../index.js'));
    const uWS = require(path.join(LIB, '../../index.js'));
    const SIZE = 300000;
    const { dir, contents } = makeFiles({ 'file.bin': SIZE, 'limit.bin': 65536, 'limit+1.bin': 65537, 'unreadable.bin': SIZE, 'huge.bin': 30e6 });
    const content = contents['file.bin'];
    const at = (name) => path.join(dir, name);
    const pipe = (options, name = 'file.bin') => (req, res) => send(req, at(name), options).pipe(res);
    const before = (f, options) => (req, res) => {
        f(res, req);
        send(req, at('file.bin'), options).pipe(res);
    };
    /* A middleware that has a method of the response go through f first */
    const patch = (res, name, f) => {
        const method = res[name];
        res[name] = function (...args) {
            f(...args);
            return method.apply(this, args);
        };
    };

    /* who sends what: the handler, whether it is the kernel, what is asked, the status and the bytes that come */
    let streams = 0;
    const seen = { write: 0, end: 0, pipe: 0, writeHead: 0 };
    const countHead = (res) => patch(res, 'writeHead', () => seen.writeHead++);
    const cases = [
        ['a file', pipe(), true, {}, 200, content],
        ['a range', pipe(), true, { headers: { range: 'bytes=100-200099' } }, 206, content.subarray(100, 200100)],
        ['a byte more than is read whole', pipe({}, 'limit+1.bin'), true, {}, 200, contents['limit+1.bin']],
        ['what is read whole', pipe({}, 'limit.bin'), false, {}, 200, contents['limit.bin']],
        ['HEAD', pipe(), false, { method: 'HEAD' }, 200, content.subarray(0, 0)],
        ['a HEAD that middleware made a GET', before((res, req) => {
            countHead(res);
            req.method = 'GET';
        }), false, { method: 'HEAD' }, 200, content.subarray(0, 0)],
        ["a listener of 'stream'", (req, res) => send(req, at('file.bin')).on('stream', () => streams++).pipe(res), false, {}, 200, content],
        ['an option of the stream', pipe({ highWaterMark: 1000 }), false, {}, 200, content],
        ['start and end, which are options of the stream too', pipe({ start: 10, end: 99999 }), false, {}, 200, content.subarray(10, 100000)],
        ["a listener of 'pipe'", before((res) => res.on('pipe', () => seen.pipe++)), false, {}, 200, content],
        ['a write() of a middleware', before((res) => patch(res, 'write', (chunk) => { seen.write += chunk.length; })), false, {}, 200, content],
        ['an end() of a middleware', before((res) => patch(res, 'end', () => seen.end++)), false, {}, 200, content],
        ['a writeHead() of a middleware', before(countHead), true, {}, 200, content],
        ['a Transfer-Encoding of the application', before((res) => {
            countHead(res);
            res.setHeader('Transfer-Encoding', 'chunked');
        }), false, {}, 200, content],
        ['a length that goes when the head is written', before((res) => patch(res, 'writeHead', () => res.removeHeader('Content-Length'))), false, {}, 200, content],
    ];
    const server = await serve(layer, uWS, (req, res) => cases[Number(req.headers['x-case'])][1](req, res));
    for (const [i, [what, , byKernel, options, status, bytes]] of cases.entries()) {
        const response = await server.get({ ...options, headers: { ...options.headers, 'x-case': i } });
        is(what, [response.kernel, response.status, response.body.equals(bytes)], [KERNEL && byKernel, status, true]);
    }
    is('who waits for the stream has it', [streams, seen], [1, { write: SIZE, end: 1, pipe: 1, writeHead: 3 }]);
    server.close();

    const secure = await serve(layer, uWS, before(countHead), true);
    const response = await secure.get();
    is('over TLS', [response.kernel, response.status, response.body.equals(content), seen.writeHead], [KERNEL, 200, true, 4]);
    secure.close();

    /* A file that does not open: the error it has as a stream, and no head but the one of the error, which is the only
     * one that somebody who waits for the head (on-headers) is told of */
    if (process.platform !== 'win32' && process.getuid() !== 0) {
        fs.chmodSync(at('unreadable.bin'), 0);
        for (const heads of [[], undefined]) {
            const unreadable = await serve(layer, uWS, (req, res) => {
                if (heads) patch(res, 'writeHead', (status) => heads.push(status));
                send(req, at('unreadable.bin')).on('error', (err) => {
                    res.statusCode = err.status;
                    res.end(`${err.code} ${res.headersSent}`);
                }).pipe(res);
            });
            const refused = await unreadable.get({ headers: { range: 'bytes=0-99999' } });
            is('a file that may not be read', [refused.kernel, refused.status, refused.message, String(refused.body), heads], [false, 500, 'Internal Server Error', 'EACCES false', heads && [500]]);
            unreadable.close();
        }
    }

    /* While a file is sent, by default one larger than what the system holds of a connection: whether all of it came,
     * and what the application saw, until `last`. The client reads nothing for `wait` ms, and waits 50 ms after every 2 MB */
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const meanwhile = async (f, wait, { name = 'huge.bin', after = 0, last = 'close', ...options } = {}) => {
        const events = [];
        const server = await serve(layer, uWS, async (req, res) => {
            for (const event of ['finish', 'close']) res.on(event, () => events.push(event));
            f(res, req, events);
            if (after) await sleep(after);
            send(req, at(name)).on('end', () => events.push('end')).pipe(res);
        });
        const response = await server.ask(options);
        await sleep(wait);
        let read = 0;
        response.on('data', (chunk) => {
            if (Math.floor(read / 2e6) === Math.floor((read += chunk.length) / 2e6)) return;
            response.pause();
            setTimeout(() => response.resume(), 50);
        });
        const { body, complete } = await server.read(response);
        for (let waited = 0; waited < 5000 && !events.includes(last); waited += 5) await sleep(5);
        server.close();
        return [complete && body.equals(contents[name]), events.join()];
    };
    if (KERNEL) {
        /* The file is the body: what is written into it is left out, and the end waits for it. A stream is cut short */
        const prefinish = (res, events) => res.on('prefinish', () => events.push('prefinish'));
        is('end() meanwhile', await meanwhile((res, req, events) => prefinish(res, events) && setTimeout(() => res.end('more'), 50), 100), [true, 'prefinish,end,finish,close']);
        is('write() meanwhile', await meanwhile((res, req, events) => prefinish(res, events) && setTimeout(() => res.write('more'), 50), 100), [true, 'prefinish,end,finish,close']);
    }
    /* 300 ms with nothing sent pass only when the client stops reading, not in the 750 that the whole file takes it */
    is('a timeout, and a client that reads on', await meanwhile((res) => res.setTimeout(300), 0), [true, 'end,finish,close']);
    is('a timeout, and a client that stops', await meanwhile((res) => res.setTimeout(300), 1000), [false, 'close']);
    /* A request body that the application lets wait does not hold up the file, nor does the file, which may go at
     * once, leave the body where it is. Not so under Bun, whose server gives no more of the body of a request once
     * its response is complete, and tells nobody: the request does not end there */
    const read = process.versions.bun ? [] : ['read 8000000'];
    for (const [name, after] of [['huge.bin', 0], ['huge.bin', 100], ['limit+1.bin', 100]]) {
        is(`a body that is read after ${name}, sent after ${after} ms`, await meanwhile((res, req, events) => {
            let received = 0;
            req.on('data', (chunk) => { received += chunk.length; }).on('end', () => events.push(`read ${received}`));
            req.pause();
            res.on('finish', () => req.resume());
        }, 0, { name, after, last: read[0], method: 'POST', headers: { connection: 'keep-alive' }, body: Buffer.alloc(8e6) }),
        [true, ['end', 'finish', 'close', ...read].join()]);
    }

    fs.rmSync(dir, { recursive: true });
    return result;
}

check('send', __filename, {
    suite: suite(path.join(LIB, 'send.js')),
    'suite-reference': suite(REFERENCE),
    express,
    differential,
    kernel,
});
