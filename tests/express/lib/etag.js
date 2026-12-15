'use strict';

/* src/express/lib/etag.js against etag@1.8.1: the cases of its suite, strings with every kind of UTF-16
 * (the length counts UTF-8 bytes), Buffers, fs.Stats and look-alikes, and seeded random bodies. */

const fs = require('fs');
const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('etag');
const mine = inHouse('etag');
const check = new Check('etag');

/* The same file as dist/ has it, next to the addon (or src/bun.js under Bun): its tags of bodies come from
 * uWS.etag there. Checked too when dist/ is built */
const path = require('path');
const DIST = path.join(__dirname, '../../../dist');
const built = fs.existsSync(path.join(DIST, 'express/lib/etag.js')) ? require(path.join(DIST, 'express/lib/etag.js')) : null;
if (built !== null) check.ok('uWS.etag is there for dist/express/lib/etag.js', typeof require(DIST).etag === 'function');

const show = (entity) => (typeof entity === 'string' ? JSON.stringify(entity.length > 40 ? entity.slice(0, 40) + '...' : entity)
    : Buffer.isBuffer(entity) ? 'Buffer(' + entity.length + ')' : String(entity));
const etag = (entity, options) => {
    check.compare('etag(' + show(entity) + ', ' + JSON.stringify(options) + ')', () => ref(entity, options), () => mine(entity, options));
    if (built !== null) check.compare('dist etag(' + show(entity) + ', ' + JSON.stringify(options) + ')', () => ref(entity, options), () => built(entity, options));
};

const next = random(0xE7A6);
const randomBuffer = (length) => {
    const buf = Buffer.alloc(length);
    for (let i = 0; i < length; i++) buf[i] = next.int(256);
    return buf;
};
const buf5kb = randomBuffer(5 * 1024);

/* the suite */
etag(undefined);
etag(4);
for (const options of [undefined, { weak: false }, { weak: true }]) {
    for (const entity of ['beep boop', '论', '', Buffer.from([1, 2, 3]), Buffer.alloc(0), buf5kb, buf5kb.toString(), fs.statSync(__filename),
        { ctime: new Date('2014-09-01T14:52:07Z'), mtime: new Date('2014-09-01T14:52:07Z'), ino: 0, size: 3027 }]) etag(entity, options);
}
etag('plumless', { weak: true });
etag('buckeroo', { weak: true });

/* edges: surrogates, other types, look-alikes, options that are not booleans */
for (const entity of ['\ud800', 'a\udc00b', '😀', '\u0000', 'é'.repeat(1000), 'x'.repeat(1 << 20), Buffer.alloc(1 << 20, 7), null, true, {},
    [], new Uint8Array(3), new ArrayBuffer(3), new String('abc'), fs.statSync(__dirname),
    { ctime: new Date(0), mtime: new Date(1e12), ino: 1, size: 0 }, { ctime: new Date(0), mtime: new Date(0), ino: '1', size: 1 },
    { ctime: 0, mtime: new Date(0), ino: 1, size: 1 }, { ctime: new Date(0), mtime: new Date(NaN), ino: 1, size: 1 },
    Object.assign(Buffer.from('buffer'), { ctime: new Date(0), mtime: new Date(5), ino: 1, size: 6 })]) {
    for (const options of [undefined, null, {}, { weak: 1 }, { weak: 'true' }, { weak: true }, { weak: false }]) etag(entity, options);
}

/* random bodies, as strings and as Buffers */
const PIECES = ['a', 'Z', ' ', '"', '\n', 'é', '论', '😀', '\ud83d', '\ude00', '\u0000', '<html>', '{"a":1}'];
const rounds = 20000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    const options = next.pick([undefined, { weak: true }, { weak: false }]);
    if (next.chance(0.5)) {
        let s = '';
        for (let n = next.int(30); n > 0; n--) s += next.pick(PIECES);
        etag(s, options);
    } else {
        etag(randomBuffer(next.chance(0.9) ? next.int(200) : next.int(70000)), options);
    }
}

/* res.send() leaves the tag of a body to the addon, which makes it as it sends the body: res.respondWithETag,
 * whose tag is checked on the wire and as it returns it. It is given a body as res.send() gives it: a string
 * with a lone surrogate as the Buffer Express makes of it, the addon writes a string as end() does. When dist/
 * is built; Bun until its adapter has it */
const tagged = async () => {
    const net = require('net');
    const uWS = require(DIST);
    const entities = ['beep boop', '论', '', '\ud800', 'a\udc00b', '😀', '\u0000', 'é'.repeat(1000), 'x'.repeat(1 << 20), buf5kb, buf5kb.toString(),
        Buffer.alloc(1 << 20, 7), new Uint8Array(3)];
    for (let i = 0; i < 2000 * VOLUME; i++) {
        if (next.chance(0.5)) {
            let s = '';
            for (let n = next.int(30); n > 0; n--) s += next.pick(PIECES);
            entities.push(s);
        } else {
            entities.push(randomBuffer(next.chance(0.9) ? next.int(200) : next.int(70000)));
        }
    }
    const returned = [];
    let missing = false;
    const app = uWS.App().get('/*', (res, req) => {
        const [i, weak] = req.getQuery().split(',').map(Number);
        if (typeof res.respondWithETag !== 'function') {
            missing = true;
            res.end();
        } else {
            const entity = entities[i];
            const body = typeof entity === 'string' && !entity.isWellFormed() ? Buffer.from(entity) : entity;
            returned[i * 2 + weak] = res.respondWithETag('200 OK', '', body, weak === 1, true);
        }
    });
    const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
    const onWire = (i, weak) => new Promise((resolve) => {
        const chunks = [];
        const socket = net.connect(port, '127.0.0.1', () => socket.end(`GET /?${i},${weak} HTTP/1.1\r\nHost: x\r\n\r\n`));
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', () => {});
        socket.on('close', () => {
            const match = /\r\nETag: ([^\r]*)\r\n/i.exec(Buffer.concat(chunks).toString('latin1'));
            resolve(match && match[1]);
        });
    });
    for (let i = 0; i < entities.length; i++) {
        for (const weak of [0, 1]) {
            const wire = await onWire(i, weak);
            if (missing) break;
            const label = 'respondWithETag(' + show(entities[i]) + ', ' + (weak === 1) + ')';
            /* etag takes the bytes of a typed array as a Buffer */
            const entity = ArrayBuffer.isView(entities[i]) && !Buffer.isBuffer(entities[i]) ? Buffer.from(entities[i]) : entities[i];
            check.compare(label + ' on the wire', () => ref(entity, { weak: weak === 1 }), () => wire);
            check.compare(label + ' returned', () => ref(entity, { weak: weak === 1 }), () => returned[i * 2 + weak]);
        }
        if (missing) break;
    }
    check.ok('respondWithETag is there', !missing || process.versions.bun !== undefined);
    app.close();
};

(built !== null ? tagged() : Promise.resolve()).then(() => check.done());
