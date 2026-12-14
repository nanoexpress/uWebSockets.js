/* The check of src/express/lib/serve-static.js against serve-static as express@5.3.0 resolves it (2.2.1):
 *   suite, suite-reference  serve-static's own tests at the tag of that version, on this module and on the reference
 *   express                 Express's tests of express.static at v5.3.0, on the real express@5.3.0 with
 *                           its serve-static (and send) replaced by these
 *   differential            seeded random requests over node:http to the middleware, mounted in Express
 *                           and called bare, this module against the reference: status, headers but
 *                           Date, body bytes; then clients that leave mid-download, which must leave no
 *                           descriptor open
 * FILES_DIFF_REQUESTS (default 2000) and FILES_DIFF_SEED (default 1) set the differential. */

'use strict';

const http = require('http');
const path = require('path');
const { check } = require('./files/check');
const { TESTS, fetchSuite, resolveAround, runMocha } = require('./files/suite');
const diff = require('./files/differential');

const LIB = path.join(__dirname, '../../../src/express/lib');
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
    const cases = [{ root: tree.root, options: {}, mount: '', host: 'express' }];
    while (cases.length < 120) cases.push(randomCase(rand, tree));
    const express = require(EXPRESS);
    const servers = [require(path.join(LIB, 'serve-static.js')), require(REFERENCE)].map((serveStatic) => {
        const handlers = cases.map((c) => handler(serveStatic, express, c));
        return http.createServer((req, res) => handlers[Number(req.headers['x-case']) || 0](req, res));
    });
    const ports = await Promise.all(servers.map(diff.listen));
    const result = await diff.compareServers(ports, requests, 8, () => {
        const i = rand.int(cases.length);
        return diff.randomRequest(rand, tree, cases[i].mount, [['X-Case', i]]);
    });
    const rounds = 10;
    const leak = await diff.abortDownloads(ports, '/video.mp4', rounds);
    for (const s of servers) s.close();
    diff.removeTree(tree);
    return { seed, requests, statuses: result.statuses, failed: result.failed, differences: result.differences, aborts: rounds * 3 * ports.length, leak, errors };
}

check('serve-static', __filename, {
    suite: suite(path.join(LIB, 'serve-static.js')),
    'suite-reference': suite(REFERENCE),
    express,
    differential,
});
