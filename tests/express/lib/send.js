/* The check of src/express/lib/send.js against send as express@5.3.0 resolves it (1.2.1):
 *   suite, suite-reference  send's own tests at the tag of that version, on this module and on the reference
 *   express                 Express's tests of res.sendFile and res.download at v5.3.0, on the real
 *                           express@5.3.0 with its send (and serve-static) replaced by these
 *   differential            seeded random requests to send() over node:http, this module against the
 *                           reference: status, headers but Date, body bytes and the events; then
 *                           clients that leave mid-download, which must leave no descriptor open
 * FILES_DIFF_REQUESTS (default 2000) and FILES_DIFF_SEED (default 1) set the differential. */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { check } = require('./files/check');
const { TESTS, fetchSuite, resolveAround, runMocha } = require('./files/suite');
const diff = require('./files/differential');

const LIB = path.join(__dirname, '../../../src/express/lib');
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

function server(send, cases, tree, logs) {
    return http.createServer((req, res) => {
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
    const cases = [{ options: { root: tree.root }, mode: 'root', preset: [], status: 200 }];
    while (cases.length < 300) cases.push(randomCase(rand, tree));
    const logs = [[], []];
    const servers = [require(path.join(LIB, 'send.js')), require(REFERENCE)].map((send, i) => server(send, cases, tree, logs[i]));
    const ports = await Promise.all(servers.map(diff.listen));
    const result = await diff.compareServers(ports, requests, 8, (i) =>
        diff.randomRequest(rand, tree, '', [['X-Case', rand.int(cases.length)], ['X-Id', i]]));
    for (let i = 0; i < requests; i++) {
        const [mine, reference] = [JSON.stringify(logs[0][i]), JSON.stringify(logs[1][i])];
        if (mine !== reference && ++result.failed <= 20) result.differences.push(`#${i} events:\n    mine      ${mine}\n    reference ${reference}`);
    }
    const rounds = 10;
    const leak = await diff.abortDownloads(ports, '/video.mp4', rounds);
    for (const s of servers) s.close();
    diff.removeTree(tree);
    return { seed, requests, statuses: result.statuses, failed: result.failed, differences: result.differences, aborts: rounds * 3 * ports.length, leak, errors };
}

check('send', __filename, {
    suite: suite(path.join(LIB, 'send.js')),
    'suite-reference': suite(REFERENCE),
    express,
    differential,
});
