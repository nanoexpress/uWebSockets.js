/* app.set('etag', express.fastETag): the tags of a list of bodies, written down here, so that every engine that passes
 * gives the same ones; from app.listen(), from http.createServer(app), and from Express itself, given that function.
 * Then the 304 of a conditional request, HEAD, a tag the application sets, files, and the default tags, which are
 * those of the etag package as before.
 * Run with each engine, after the build copied src to dist: node fast-etag.js, bun fast-etag.js */
const express = require('../../dist/index.js');
const expressItself = require('express');
const crypto = require('crypto');
const http = require('http');

const host = '127.0.0.1';
let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

const bytes = (length) => Buffer.from(Array.from({ length }, (_, i) => i * i * 31 + i));
const catalog = Array.from({ length: 1400 }, (_, id) => ({ id, name: `Item ${id} – «é»`, price: id * 1.25, tags: ['a', 'b'] }));

/* what, how it is sent, its tag: the length of the bytes and their XXH64, as the xxhsum of xxHash's authors prints it */
const BODIES = [
    ['an empty string', (res) => res.send(''), 'W/"0-ef46db3751d8e999"'],
    ['null', (res) => res.send(null), 'W/"0-ef46db3751d8e999"'],
    ['a string', (res) => res.send('Hello, World!'), 'W/"d-c49aacf8080fe47f"'],
    ['a string in Latin-1', (res) => res.send('Grüße aus dem Café'), 'W/"15-4b21cbcbf829ec3c"'],
    ['a string beyond Latin-1', (res) => res.send('Тошкент ☃ 😀'), 'W/"17-c93bc0ba37a47de2"'],
    ['a string with half a surrogate pair', (res) => res.send('a\uD83Db'), 'W/"5-e8db167d4502e4c3"'],
    ['16383 characters', (res) => res.send('0123456789abcde'.repeat(1100).slice(0, 16383)), 'W/"3fff-461b20e17a44eaab"'],
    ['16384 characters', (res) => res.send('0123456789abcde'.repeat(1100).slice(0, 16384)), 'W/"4000-373d216866a126d6"'],
    ['100000 characters', (res) => res.send('0123456789'.repeat(10000)), 'W/"186a0-4135230adee24d34"'],
    ['50000 characters beyond ASCII', (res) => res.send('é☃é9abc!xy'.repeat(5000)), 'W/"11170-727ce86ba618ddd0"'],
    ['1 MB of characters', (res) => res.send('0123456789abcdef'.repeat(65536)), 'W/"100000-d3a96a02217e4be5"'],
    ['an empty Buffer', (res) => res.send(Buffer.alloc(0)), 'W/"0-ef46db3751d8e999"'],
    ['a Buffer of 1 byte', (res) => res.send(bytes(1)), 'W/"1-e934a84adb052768"'],
    ['a Buffer of 8 kB', (res) => res.send(bytes(8192)), 'W/"2000-637bca2b30488741"'],
    ['a Buffer of 100 kB', (res) => res.send(bytes(100000)), 'W/"186a0-06977e90494992d7"'],
    ['a part of an ArrayBuffer', (res) => res.send(new Uint8Array(bytes(64)).subarray(3, 50)), 'W/"2f-9dddea9095b127f8"'],
    ['an object', (res) => res.json({ id: 1, name: 'Ada', tags: ['a', 'b'] }), 'W/"26-bc6920ad710eaa6b"'],
    ['an array through send()', (res) => res.send([1, 'two', null]), 'W/"e-dc806452bd863048"'],
    ['a number', (res) => res.json(42), 'W/"2-6de6f5d076d742b9"'],
    ['100 kB of JSON', (res) => res.json(catalog), 'W/"1888d-82fb99bc65d5d701"'],
    ['JSONP', (res) => res.jsonp({ a: '<\u2028>' }), 'W/"36-9d9808f70e6b1888"'],
];

function application(createApplication, etag) {
    const app = createApplication();
    if (etag !== undefined) app.set('etag', etag);
    BODIES.forEach(([, send], i) => app.get(`/${i}`, (req, res) => send(res)));
    /* a middleware sees the head go: the tag is made before, not with the body */
    app.get('/patched', (req, res) => {
        const { writeHead } = res;
        res.writeHead = function (...args) {
            res.setHeader('X-Seen', String(res.getHeader('ETag')));
            return writeHead.apply(this, args);
        };
        res.send('Hello, World!');
    });
    app.get('/own', (req, res) => res.set('ETag', '"own"').send('Hello, World!'));
    app.get('/none', (req, res) => res.send());
    app.get('/error', (req, res) => res.status(500).send('Hello, World!'));
    app.get('/returned', (req, res) => {
        res.send('Hello, World!');
        app.returned = res.get('ETag');
    });
    /* the body of the request is not read */
    app.post('/unread', (req, res) => res.send('Hello, World!'));
    app.get('/file', (req, res) => res.sendFile(__filename, { dotfiles: 'allow' }));
    return app;
}

function ask(server, method, path, headers = {}, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port: server.address().port, method, path, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, tag: res.headers.etag, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

const started = (server) => new Promise((resolve) => server.once('listening', () => resolve(server)));
const hello = BODIES[2][2];
const lengthOf = (tag) => parseInt(tag.slice(3), 16);

async function checkFast(where, server, app) {
    for (let i = 0; i < BODIES.length; i++) {
        const [what, , tag] = BODIES[i];
        const path = `/${i}?callback=cb`;
        const full = await ask(server, 'GET', path);
        check(`${where}: the tag of ${what}`, [full.status, full.tag], [200, tag]);
        check(`${where}: ${what} is what it was made of`, [full.body.length, express.fastETag(full.body)], [lengthOf(tag), tag]);
        const same = await ask(server, 'GET', path, { 'If-None-Match': tag });
        check(`${where}: 304 for ${what} the client has`, [same.status, same.tag, same.body.length, same.headers['content-type']], [304, tag, 0, undefined]);
        const head = await ask(server, 'HEAD', path);
        check(`${where}: HEAD of ${what}`, [head.status, head.tag, head.body.length, head.headers['content-length']], [200, tag, 0, String(lengthOf(tag))]);
    }
    const statusFor = async (headers) => (await ask(server, 'GET', '/2', headers)).status;
    check(`${where}: 304 for one of several tags`, await statusFor({ 'If-None-Match': `"a", ${hello}, W/"b"` }), 304);
    check(`${where}: 304 for the tag without W/`, await statusFor({ 'If-None-Match': hello.slice(2) }), 304);
    check(`${where}: 304 for any tag`, await statusFor({ 'If-None-Match': '*' }), 304);
    check(`${where}: 200 for another tag`, await statusFor({ 'If-None-Match': 'W/"d-c49aacf8080fe470"' }), 200);
    check(`${where}: 200 for a client that asks for no cached answer`, await statusFor({ 'If-None-Match': hello, 'Cache-Control': 'no-cache' }), 200);
    const patched = await ask(server, 'GET', '/patched');
    check(`${where}: the tag where a middleware replaced writeHead()`, [patched.tag, patched.headers['x-seen'], String(patched.body)], [hello, hello, 'Hello, World!']);
    check(`${where}: an ETag the application sets stays`, (await ask(server, 'GET', '/own')).tag, '"own"');
    check(`${where}: no body given, no tag`, (await ask(server, 'GET', '/none')).tag, undefined);
    check(`${where}: the tag of an error, which is sent to a client that has it`,
        await ask(server, 'GET', '/error', { 'If-None-Match': hello }).then(({ status, tag }) => [status, tag]), [500, hello]);
    await ask(server, 'GET', '/returned');
    check(`${where}: res.get('ETag') after res.send()`, app.returned, hello);
    const unread = await ask(server, 'POST', '/unread', { 'If-None-Match': hello }, 'x'.repeat(1000));
    check(`${where}: the answer to a POST whose body nobody reads`, [unread.status, unread.tag, String(unread.body)], [200, hello, 'Hello, World!']);
}

/* the tag of the etag package, from node:crypto */
const defaultTag = (body) => `W/"${body.length.toString(16)}-${crypto.createHash('sha1').update(body).digest('base64').slice(0, 27)}"`;

async function checkDefault(where, server, tagOf) {
    const wrong = [];
    for (let i = 0; i < BODIES.length; i++) {
        const path = `/${i}?callback=cb`;
        const { tag, body } = await ask(server, 'GET', path);
        const same = await ask(server, 'GET', path, { 'If-None-Match': tag });
        if (tag !== tagOf(body) || same.status !== 304 || same.tag !== tag) wrong.push([BODIES[i][0], tag, same.status]);
    }
    check(`${where}: the tags of the etag package`, wrong, []);
}

(async () => {
    const fast = application(express, express.fastETag);
    const layer = await started(fast.listen(0, host));
    await checkFast('app.listen()', layer, fast);
    const nodeHttp = await started(http.createServer(fast).listen(0, host));
    await checkFast('http.createServer(app)', nodeHttp, fast);
    const ofExpress = application(expressItself, express.fastETag);
    const reference = await started(ofExpress.listen(0, host));
    await checkFast('Express', reference, ofExpress);

    const usual = await started(application(express).listen(0, host));
    await checkDefault('by default', usual, defaultTag);
    const strong = await started(application(express, 'strong').listen(0, host));
    await checkDefault("app.set('etag', 'strong')", strong, (body) => defaultTag(body).slice(2));

    const files = await Promise.all([layer, nodeHttp, usual].map((server) => ask(server, 'GET', '/file').then(({ status, tag }) => [status, tag])));
    check('files keep the tag of their size and time', [/^W\/"[0-9a-f]+-[0-9a-f]{11}"$/.test(files[0][1]), files[0], files[1]], [true, files[2], files[2]]);

    for (const server of [layer, nodeHttp, reference, usual, strong]) server.close();
    if (failures) {
        console.error(`\n${failures} tests of the fast ETag failed`);
        process.exit(1);
    }
    console.log('\nAll tests of the fast ETag passed');
    process.exit(0);
})();
