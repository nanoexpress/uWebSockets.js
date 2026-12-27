/* The check of src/express/lib/serve-static.js against serve-static as express@5.3.0 resolves it (2.2.1):
 *   suite, suite-reference  serve-static's own tests at the tag of that version, on this module and on the reference
 *   express                 Express's tests of express.static at v5.3.0, on the real express@5.3.0 with
 *                           its serve-static (and send) replaced by these
 *   differential            seeded random requests over node:http to the middleware, mounted in Express
 *                           and called bare, this module against the reference: status, headers but
 *                           Date, body bytes; then clients that leave mid-download, which must leave no
 *                           descriptor open. The same again over the layer (src/express), mounted in
 *                           applications of the layer
 *   kernel                  which files above 64 kB the kernel sends over the layer, and which are streamed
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
const REFERENCE = require.resolve('serve-static', { paths: [EXPRESS] });
const VERSION = require(path.join(path.dirname(REFERENCE), 'package.json')).version;

const suite = (subject) => async () => {
    const dir = fetchSuite('expressjs/serve-static', `v${VERSION}`);
    resolveAround(dir, subject, {});
    return runMocha(dir, ['test/test.js']);
};

async function express() {
    const dir = fetchSuite('expressjs/express', 'v5.3.0');
    require(path.join(dir, 'test/support/env'));
    resolveAround(dir, EXPRESS, { send: path.join(LIB, 'send.js'), 'serve-static': path.join(LIB, 'serve-static.js') });
    return runMocha(dir, ['test/express.static.js']);
}

/* a setHeaders option: what it is called with goes into the response */
function markHeaders(res, file, stat) {
    res.setHeader('X-Static', `${encodeURIComponent(file)} ${stat.size} ${typeof this.hasTrailingSlash}`);
}

/* A middleware: its root and options, where it is mounted and on what */
function randomCase(rand, tree) {
    const options = {};
    const maybe = (name, values) => {
        if (rand.chance(0.3)) options[name] = rand.pick(values);
    };
    maybe('fallthrough', [true, false, 0, undefined]);
    maybe('redirect', [true, false, 0]);
    maybe('dotfiles', ['allow', 'deny', 'ignore']);
    maybe('extensions', [false, 'html', ['htm', 'html', 'txt'], [], ['dir', 'html']]);
    maybe('index', [false, 'index.htm', ['index.html', 'index.htm'], [], 'default.htm', ['dir', 'index.html']]);
    maybe('etag', [true, false]);
    maybe('lastModified', [true, false]);
    maybe('maxAge', [0, 1000, '1d', '2.5 hrs', '30s', -5, Infinity, 'bogus', '1y', '2y', 123956, '1 day']);
    maybe('maxage', [5000, '2h']);
    maybe('immutable', [true, false]);
    maybe('cacheControl', [true, false]);
    maybe('acceptRanges', [true, false]);
    if (rand.chance(0.25)) options.setHeaders = markHeaders;
    if (rand.chance(0.03)) options[rand.pick(['dotfiles', 'index', 'extensions', 'setHeaders'])] = rand.pick(['bogus', 42, true]);
    /* roots that throw are rare: every request to them gets the same answer */
    return {
        root: rand.chance(0.03) ? rand.pick(['', 42]) : rand.pick([tree.root, tree.root, tree.root, tree.root + '/',
            path.join(tree.root, 'dir'), path.join(tree.root, 'small.txt'), path.join(tree.root, 'missing'), path.relative(process.cwd(), tree.root)]),
        options,
        mount: rand.pick(['', '', '', '/static', '/a/b', '/dir']),
        host: rand.pick(['express', 'express', 'http']),
    };
}

function describeError(err) {
    return JSON.stringify({
        name: err.name, message: err.message, status: err.status, statusCode: err.statusCode, expose: err.expose,
        code: err.code, syscall: err.syscall, headers: err.headers, keys: Object.keys(err).sort(),
    });
}

/* The request handler of a case: the middleware in an Express app, or called bare with the mount
 * done by hand as serve-static's own tests do */
function handler(serveStatic, express, c) {
    let middleware;
    try {
        middleware = serveStatic(c.root, { ...c.options });
    } catch (err) {
        return (req, res) => res.writeHead(500).end(`thrown ${err.name}: ${err.message}`);
    }
    if (c.host === 'express') {
        const app = express();
        app.set('env', 'production');
        if (c.mount) app.use(c.mount, middleware);
        else app.use(middleware);
        app.use((err, req, res, next) => res.status(err.status || 500).end(describeError(err)));
        return app;
    }
    return (req, res) => {
        if (c.mount) {
            const url = req.url;
            if (url !== c.mount && !url.startsWith(c.mount + '/') && !url.startsWith(c.mount + '?')) {
                res.writeHead(404).end('not mounted');
                return;
            }
            req.originalUrl = url;
            req.url = url.slice(c.mount.length);
            if (req.url[0] !== '/') req.url = '/' + req.url;
        }
        /* invalid options of send throw on each request */
        try {
            middleware(req, res, (err) => {
                res.statusCode = err ? err.status || 500 : 404;
                res.end(err ? describeError(err) : `next ${req.url}`);
            });
        } catch (err) {
            res.writeHead(500).end(`thrown ${err.name}: ${err.message}`);
        }
    };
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
    const cases = [{ root: tree.root, options: {}, mount: '', host: 'express' }];
    while (cases.length < 120) cases.push(randomCase(rand, tree));
    const rounds = 10;
    const total = { seed, requests: 0, statuses: {}, failed: 0, differences: [], aborts: 0, leak: null, errors };
    for (const host of ['node:http', 'layer']) {
        const servers = await Promise.all([require(path.join(LIB, 'serve-static.js')), require(REFERENCE)].map((serveStatic) => listen(host, serveStatic, cases)));
        const ports = servers.map((s) => s.port);
        const result = await diff.compareServers(ports, requests, 8, () => {
            const i = rand.int(cases.length);
            return diff.randomRequest(rand, tree, cases[i].mount, [['X-Case', i]]);
        });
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

/* The cases behind one server of node:http, Express applications for those in Express; or of the layer, applications
 * of the layer for them, all behind one of the layer. Resolves to its port */
function listen(host, serveStatic, cases) {
    if (host === 'node:http') {
        const express = require(EXPRESS);
        const handlers = cases.map((c) => handler(serveStatic, express, c));
        const server = http.createServer((req, res) => handlers[Number(req.headers['x-case']) || 0](req, res));
        return diff.listen(server).then((port) => ({ port, close: () => server.close() }));
    }
    const express = require(path.join(LIB, '../index.js'));
    const handlers = cases.map((c) => handler(serveStatic, express, c));
    const app = express();
    app.use((req, res, next) => handlers[Number(req.headers['x-case']) || 0](req, res, next));
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
    });
}

async function kernel() {
    const { is, result } = collect();
    const serveStatic = require(path.join(LIB, 'serve-static.js'));
    const layer = require(path.join(LIB, '../index.js'));
    const uWS = require(path.join(LIB, '../../index.js'));
    const { dir, contents } = makeFiles({ 'file.mp4': 300000, 'index.html': 70000, 'small.txt': 1000 });
    const content = contents['file.mp4'];
    const middleware = serveStatic(dir, { setHeaders: (res, file, stat) => res.setHeader('X-Size', stat.size) });
    const server = await serve(layer, uWS, middleware);
    const { headers } = await server.get({ path: '/file.mp4' });
    const other = (await server.get({ path: '/small.txt' })).headers;
    const cases = [
        ['a file', { path: '/file.mp4' }, true, 200, content],
        ['an index', { path: '/' }, true, 200, contents['index.html']],
        ['what is read whole', { path: '/small.txt' }, false, 200, contents['small.txt']],
        ['a range', { path: '/file.mp4', headers: { range: 'bytes=-200000' } }, true, 206, content.subarray(100000)],
        /* a whole file to a Range: Bun would apply it itself, so a stream sends it there */
        ['a range of another file', { path: '/file.mp4', headers: { range: 'bytes=0-9', 'if-range': other.etag } }, !process.versions.bun, 200, content],
        ['several ranges', { path: '/file.mp4', headers: { range: 'bytes=0-9,20-29' } }, !process.versions.bun, 200, content],
        ['a file that changed', { path: '/file.mp4', headers: { 'if-none-match': other.etag } }, true, 200, content],
        ['a file that did not', { path: '/file.mp4', headers: { 'if-none-match': headers.etag } }, false, 304, Buffer.alloc(0)],
        ['HEAD', { method: 'HEAD', path: '/file.mp4' }, false, 200, Buffer.alloc(0)],
    ];
    for (const [what, options, byKernel, status, bytes] of cases) {
        const response = await server.get(options);
        is(what, [response.kernel, response.status, response.body.equals(bytes)], [KERNEL && byKernel, status, true]);
    }
    is('what setHeaders sets', headers['x-size'], '300000');
    server.close();
    const secure = await serve(layer, uWS, middleware, true);
    const response = await secure.get({ path: '/file.mp4' });
    is('over TLS', [response.kernel, response.status, response.body.equals(content)], [KERNEL, 200, true]);
    secure.close();
    fs.rmSync(dir, { recursive: true });
    return result;
}

check('serve-static', __filename, {
    suite: suite(path.join(LIB, 'serve-static.js')),
    'suite-reference': suite(REFERENCE),
    express,
    differential,
    kernel,
});
