/* respond(), writeHead(), writeInterim(), omitDate(), endWithoutBody() without a length, etag() and hmac(): what
 * goes on the wire. Run with both engines: node respond.js, bun respond.js. The bytes are checked as the
 * addon writes them; under Bun, which writes a response its own way (a Date always, no interim response,
 * its own order of fields), what they mean is checked */
const uWS = require('../dist/index.js');
const net = require('net');
const crypto = require('crypto');

const port = 9012;
const bun = process.versions.bun !== undefined;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* One request on its own connection: the bytes of the response (and of interim responses before it),
 * once complete, and whether the server closed the connection after it */
function request(path, headers = '') {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let data = Buffer.alloc(0);
        let done = false;
        const finish = (closed) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.destroy();
            resolve({ ...parse(data), closed });
        };
        /* a response that keeps the connection: the time to see whether more comes, or a close */
        const settle = () => setTimeout(() => finish(false), 150);
        let timer = setTimeout(() => finish(false), 3000);
        socket.on('data', (chunk) => {
            data = Buffer.concat([data, chunk]);
            if (parse(data).complete) {
                clearTimeout(timer);
                timer = settle();
            }
        });
        socket.on('end', () => finish(true));
        socket.on('close', () => finish(true));
        socket.on('error', reject);
        socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n`);
    });
}

/* Interim responses, then the response: status line, fields as [lower-case name, value as Latin-1], body */
function parse(data) {
    const interim = [];
    let offset = 0;
    for (;;) {
        const end = data.indexOf('\r\n\r\n', offset);
        if (end < 0) return { complete: false, interim, raw: data };
        const lines = data.subarray(offset, end).toString('latin1').split('\r\n');
        const status = lines.shift();
        const fields = lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]);
        const head = data.subarray(offset, end + 4);
        offset = end + 4;
        if (/^HTTP\/1\.1 1\d\d /.test(status)) {
            interim.push({ status, fields });
            continue;
        }
        const field = (name) => fields.filter(([key]) => key === name).map(([, value]) => value);
        const length = field('content-length')[0];
        let body = data.subarray(offset);
        let complete = true;
        if (field('transfer-encoding')[0] === 'chunked') {
            const chunks = [];
            let at = offset;
            complete = false;
            for (;;) {
                const line = data.indexOf('\r\n', at);
                if (line < 0) break;
                const size = parseInt(data.subarray(at, line).toString('latin1'), 16);
                if (size === 0) {
                    complete = data.length >= line + 4;
                    break;
                }
                chunks.push(data.subarray(line + 2, line + 2 + size));
                at = line + 2 + size + 2;
            }
            body = Buffer.concat(chunks);
        } else if (length !== undefined) {
            complete = body.length >= Number(length);
        }
        return { complete, interim, status, fields, field, head, body, raw: data };
    }
}

const BODY = 'Hello World!';
const app = uWS.App();

/* the whole response at once, the header lines one string */
app.get('/respond', (res) => {
    res.respond('201 Created', 'Content-Type: text/plain\r\nX-Latin: café\r\nX-Twice: 1\r\nX-Twice: 2\r\n', BODY);
});
/* nothing but the body: 200 OK, uWS's Date and length */
app.get('/respond-body', (res) => {
    res.respond(undefined, undefined, BODY);
});
/* a string beyond Latin-1 is refused, never cut to its low bytes (U+010A is not a line feed); UTF-8 goes
 * as bytes */
app.get('/respond-wide', (res) => {
    let error = '';
    try {
        res.respond('200 OK', 'X-Wide: Ċ☃\r\n', 'wide');
    } catch (e) {
        error = e.message;
    }
    res.respond('200 OK', Buffer.from(`X-Wide: Ċ☃\r\nX-Refused: ${error.includes('U+00FF') ? 'yes' : 'no'}\r\n`), 'wide');
});
/* the lines as bytes */
app.get('/respond-bytes', (res) => {
    res.respond(Buffer.from('202 Accepted'), new TextEncoder().encode('X-Bytes: yes\r\n'), new Uint8Array([111, 107]));
});
/* no body: no length either, the application's goes as it is */
app.get('/respond-empty', (res) => {
    res.respond('204 No Content', 'Content-Length: 0\r\n');
});
/* closing: Connection: close once */
app.get('/respond-close', (res) => {
    res.respond('200 OK', 'X-A: 1\r\n', BODY, true);
});
/* closing with a Connection field of the application's own: it goes as it is */
app.get('/respond-close-own', (res) => {
    res.respond('200 OK', 'Connection: Close\r\n', BODY, true);
});
/* the request asked for the close: said in the response too */
app.get('/respond-asked', (res) => {
    res.respond('200 OK', '', BODY);
});
/* from a later tick: respond corks itself */
app.get('/respond-later', (res) => {
    res.onAborted(() => {});
    setTimeout(() => res.respond('200 OK', 'X-Later: yes\r\n', 'later'), 5);
});
/* not text: thrown, nothing sent */
app.get('/respond-invalid', (res) => {
    let thrown = 'nothing';
    try {
        res.respond('200 OK', 5, BODY);
    } catch (err) {
        thrown = err.message;
    }
    let unterminated = 'nothing';
    try {
        res.respond('200 OK', 'X-A: 1', BODY);
    } catch (err) {
        unterminated = err.message;
    }
    res.end(JSON.stringify([thrown, unterminated]));
});
/* a head, then a body in parts */
app.get('/head-parts', (res) => {
    res.writeHead('200 OK', 'Content-Type: text/plain\r\nX-Latin: café\r\n');
    res.write('ab');
    res.end('cd');
});
/* a head that closes, then a body of a declared length */
app.get('/head-close', (res) => {
    res.writeHead('200 OK', 'X-A: 1\r\n', true);
    res.tryEnd('ab', 4);
    res.tryEnd('cd', 4);
});
/* no Date, the application's instead */
app.get('/omit-date', (res) => {
    res.omitDate().respond('200 OK', 'Date: Thu, 01 Jan 2026 00:00:00 GMT\r\n', BODY);
});
/* interim responses ahead of the response */
app.get('/interim', (res) => {
    res.writeInterim('103 Early Hints', 'Link: </style.css>; rel=preload; as=style\r\n');
    res.writeInterim('102 Processing');
    res.respond('200 OK', '', 'after');
});
/* an interim response once the response has begun: not written */
app.get('/interim-late', (res) => {
    res.writeStatus('200 OK');
    res.writeInterim('103 Early Hints', 'Link: </a>\r\n');
    res.end('late');
});
/* closing without a body and without a length */
app.get('/without-body-close', (res) => {
    res.writeStatus('200 OK').endWithoutBody(undefined, true);
});

/* etag(): the tag of the etag package, from node:crypto */
function referenceTag(data, weak) {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    return `${weak ? 'W/' : ''}"${bytes.length.toString(16)}-${crypto.createHash('sha1').update(bytes).digest('base64').slice(0, 27)}"`;
}

/* XXH64 with a seed of 0 by its specification (doc/xxhash_spec.md of github.com/Cyan4973/xxHash), slowly */
function xxHash64(bytes) {
    const u64 = (value) => BigInt.asUintN(64, value);
    const rotl = (value, bits) => u64(value << bits | value >> 64n - bits);
    const primes = [0x9E3779B185EBCA87n, 0xC2B2AE3D27D4EB4Fn, 0x165667B19E3779F9n, 0x85EBCA77C2B2AE63n, 0x27D4EB2F165667C5n];
    const [prime1, prime2, prime3, prime4, prime5] = primes;
    const round = (sum, lane) => u64(rotl(u64(sum + lane * prime2), 31n) * prime1);
    let at = 0;
    let hash = prime5;
    if (bytes.length >= 32) {
        const sums = [u64(prime1 + prime2), prime2, 0n, u64(-prime1)];
        for (; at + 32 <= bytes.length; at += 32) {
            for (let i = 0; i < 4; i++) sums[i] = round(sums[i], bytes.readBigUInt64LE(at + 8 * i));
        }
        hash = u64(rotl(sums[0], 1n) + rotl(sums[1], 7n) + rotl(sums[2], 12n) + rotl(sums[3], 18n));
        for (const sum of sums) hash = u64((hash ^ round(0n, sum)) * prime1 + prime4);
    }
    hash = u64(hash + BigInt(bytes.length));
    for (; at + 8 <= bytes.length; at += 8) hash = u64(rotl(hash ^ round(0n, bytes.readBigUInt64LE(at)), 27n) * prime1 + prime4);
    if (at + 4 <= bytes.length) {
        hash = u64(rotl(hash ^ u64(BigInt(bytes.readUInt32LE(at)) * prime1), 23n) * prime2 + prime3);
        at += 4;
    }
    for (; at < bytes.length; at++) hash = u64(rotl(hash ^ u64(BigInt(bytes[at]) * prime5), 11n) * prime1);
    hash = u64((hash ^ hash >> 33n) * prime2);
    hash = u64((hash ^ hash >> 29n) * prime3);
    return hash ^ hash >> 32n;
}

function referenceFastTag(data, weak) {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    return `${weak ? 'W/' : ''}"${bytes.length.toString(16)}-${xxHash64(bytes).toString(16).padStart(16, '0')}"`;
}

function checkMacs() {
    const inputs = ['', 'Hello World!', 'caf\u00e9 \u2603', 'x'.repeat(70000), Buffer.from('bytes'), new Uint8Array([1, 2, 3]).buffer, new DataView(new ArrayBuffer(65))];
    const bytes = (data) => (typeof data === 'string' ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    const wrong = inputs.flatMap((data) => inputs.filter((key) => uWS.hmac(data, key) !== crypto.createHmac('sha256', bytes(key)).update(bytes(data)).digest('base64').slice(0, 43)));
    check('hmac of each data with each key', wrong.length, 0);
    for (const [data, key] of [[undefined, 'key'], ['data', undefined], ['data', null], [5, 'key'], ['data', {}]]) {
        let thrown = 'nothing';
        try {
            uWS.hmac(data, key);
        } catch (err) {
            thrown = err.message;
        }
        check(`hmac of ${data}, ${key} throws`, thrown, 'Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
    }
}

function checkTags() {
    const entities = ['', 'Hello World!', 'café ☃', 'x'.repeat(70000), Buffer.from('bytes'), new Uint8Array([1, 2, 3]).buffer];
    for (const entity of entities) {
        const what = typeof entity === 'string' ? JSON.stringify(entity.slice(0, 12)) : entity.constructor.name;
        check(`etag of ${what}`, uWS.etag(entity), referenceTag(entity, false));
        check(`weak etag of ${what}`, uWS.etag(entity, true), referenceTag(entity, true));
        check(`fast etag of ${what}`, uWS.etag(entity, false, true), referenceFastTag(entity, false));
        check(`weak fast etag of ${what}, as fastETag gives it`, [uWS.etag(entity, true, true), uWS.fastETag(entity)].join(' '),
            [referenceFastTag(entity, true), referenceFastTag(entity, true)].join(' '));
    }
    /* what the xxhsum of its authors prints for nothing */
    check('fast etag of nothing', uWS.etag('', false, true), '"0-ef46db3751d8e999"');
    /* each way a body can end (32, 8, 4 and 1 bytes at a time), from addresses that are not aligned */
    const bytes = Buffer.from(Array.from({ length: 400 }, (_, i) => i * i * 31 + i));
    let wrong = 0;
    for (let start = 0; start < 8; start++) {
        for (let end = start; end <= bytes.length; end++) {
            const part = bytes.subarray(start, end);
            if (uWS.etag(part, true, true) !== referenceFastTag(part, true)) wrong++;
        }
    }
    check('fast etag of every length up to 400 at every alignment', wrong, 0);
    for (const invalid of [undefined, null, 5, {}]) {
        let thrown = false;
        try {
            uWS.etag(invalid);
        } catch (err) {
            thrown = true;
        }
        check(`etag of ${invalid === null ? 'null' : typeof invalid} throws`, thrown, true);
    }
    check('fastETag reads a string in its encoding', [uWS.fastETag('café', 'latin1'), uWS.fastETag('636166', 'hex'), uWS.fastETag('café', 'utf8'), uWS.fastETag('café', 'utf-8')].join(' '),
        [Buffer.from('café', 'latin1'), 'caf', 'café', 'café'].map((data) => referenceFastTag(data, true)).join(' '));
}

/* respondWithETag(): the bytes of respond() with the line of the tag that etag() makes, the last of the
 * lines, in every case the new rules of the core tell apart (no body to HEAD, 204, 304, HTTP/1.0 with and
 * without keep-alive, a length or chunked among the lines, a request behind it), and the tag returned */
const TAGGED_HEADS = [['200 OK', ''], ['201 Created', 'Content-Type: text/plain\r\nX-A: 1\r\n'], ['204 No Content', ''],
    ['304 Not Modified', 'X-B: 2\r\n'], ['200 OK', 'Content-Length: 5\r\n'], ['200 OK', 'Transfer-Encoding: chunked\r\n'],
    ['200 OK', 'Connection: close\r\n']];
const TAGGED_BODIES = ['', BODY, 'café ☃', 'x'.repeat(70000), Buffer.from('bytes'), new Uint8Array([1, 2, 3])];
let taggedMissing = false;
let taggedReturned = true;
app.any('/tagged', (res, req) => {
    const [kind, head, body, weak, fast, close] = req.getQuery().split(',').map(Number);
    const [status, lines] = TAGGED_HEADS[head];
    const data = TAGGED_BODIES[body];
    const tag = uWS.etag(data, weak === 1, fast === 1);
    if (kind === 1 && typeof res.respondWithETag === 'function') {
        if (res.respondWithETag(status, lines, data, weak === 1, close === 1, fast === 1) !== tag) taggedReturned = false;
    } else {
        if (kind === 1) taggedMissing = true;
        res.respond(status, lines + 'ETag: ' + tag + '\r\n', data, close === 1);
    }
});
app.get('/after', (res) => {
    res.end('after');
});

/* The bytes of a request on its own connection, with a request that closes it behind */
function exchange(text) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.end(text + 'GET /after HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
        const chunks = [];
        const timer = setTimeout(() => socket.destroy(), 3000);
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('close', () => {
            clearTimeout(timer);
            resolve(Buffer.concat(chunks).toString('latin1').replace(/\r\nDate: [^\r]*/g, ''));
        });
        socket.on('error', reject);
    });
}

async function checkTagged() {
    let cases = 0;
    let differences = 0;
    for (const method of ['GET', 'HEAD']) {
        for (const [version, fields] of [['HTTP/1.1', ''], ['HTTP/1.0', ''], ['HTTP/1.0', 'Connection: keep-alive\r\n']]) {
            for (let head = 0; head < TAGGED_HEADS.length; head++) {
                for (let body = 0; body < TAGGED_BODIES.length; body++) {
                    /* weak and fast */
                    for (const tag of ['0,0', '1,0', '1,1']) {
                        for (const close of [0, 1]) {
                            const query = `${head},${body},${tag},${close}`;
                            const [one, two] = await Promise.all([1, 2].map((kind) =>
                                exchange(`${method} /tagged?${kind},${query} ${version}\r\nHost: localhost\r\n${fields}\r\n`)));
                            cases++;
                            if (one !== two && ++differences <= 5) {
                                console.error(`respondWithETag ${method} ${version} ${JSON.stringify(fields)} ${query}:\n  ${JSON.stringify(one.slice(0, 300))}\n  ${JSON.stringify(two.slice(0, 300))}`);
                            }
                        }
                    }
                }
            }
        }
    }
    check('respondWithETag is there', taggedMissing, false);
    check(`respondWithETag: the bytes of respond() with the tag, ${cases} cases`, differences, 0);
    check('respondWithETag: returns the tag of etag()', taggedReturned, true);
}

app.listen(port, async (token) => {
    if (!token) {
        console.error('Test failed: cannot listen');
        process.exit(1);
    }
    checkTags();
    checkMacs();

    let r = await request('/respond');
    check('respond: status', r.status, 'HTTP/1.1 201 Created');
    check('respond: content-type', r.field('content-type')[0], 'text/plain');
    /* Bun joins the values of a name */
    check('respond: both values of a name', r.field('x-twice').join(', '), '1, 2');
    check('respond: length of the body', r.field('content-length')[0], String(BODY.length));
    check('respond: body', r.body.toString(), BODY);
    check('respond: kept open', r.closed, false);
    if (!bun) {
        check('respond: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
        check('respond: fields in order, Date and length last', r.fields.map(([name]) => name).join(','), 'content-type,x-latin,x-twice,x-twice,date,content-length');
    } else {
        check('respond: Latin-1 value of a string', r.field('x-latin')[0], 'caf\xe9');
    }

    r = await request('/respond-body');
    check('respond with the body only: status', r.status, 'HTTP/1.1 200 OK');
    check('respond with the body only: body', r.body.toString(), BODY);
    check('respond with the body only: a Date', r.field('date').length, 1);

    r = await request('/respond-wide');
    check('respond beyond Latin-1: a string refused', r.field('x-refused')[0], 'yes');
    check('respond beyond Latin-1: UTF-8 as bytes, no line feed in it', r.field('x-wide')[0], Buffer.from('Ċ☃', 'utf8').toString('latin1'));
    check('respond beyond Latin-1: one field', r.field('x-wide').length, 1);

    r = await request('/respond-bytes');
    check('respond with bytes: status', r.status, 'HTTP/1.1 202 Accepted');
    check('respond with bytes: field', r.field('x-bytes')[0], 'yes');
    check('respond with bytes: body', r.body.toString(), 'ok');

    r = await request('/respond-empty');
    check('respond without a body: status', r.status, 'HTTP/1.1 204 No Content');
    if (!bun) {
        check('respond without a body: the length of the application only', r.field('content-length').join(','), '0');
        check('respond without a body: nothing after the head', r.raw.length, r.head.length);
    }

    r = await request('/respond-close');
    check('respond closing: Connection: close once', r.field('connection').join(','), 'close');
    if (!bun) check('respond closing: closed', r.closed, true);

    r = await request('/respond-close-own');
    check('respond closing, own Connection field: as it is, once', r.field('connection').join(','), 'Close');
    if (!bun) {
        check('respond closing, own Connection field: spelled as given', r.head.includes(Buffer.from('Connection: Close\r\n')), true);
        check('respond closing, own Connection field: closed', r.closed, true);
    }

    if (!bun) {
        r = await request('/respond-asked', 'Connection: close\r\n');
        check('respond to a request that closes: Connection: close', r.field('connection').join(','), 'close');
        check('respond to a request that closes: closed', r.closed, true);
    }

    r = await request('/respond-later');
    check('respond from a later tick: field', r.field('x-later')[0], 'yes');
    check('respond from a later tick: body', r.body.toString(), 'later');

    r = await request('/respond-invalid');
    const [thrown, unterminated] = JSON.parse(r.body.toString());
    check('respond with lines that are not text: thrown', thrown, 'Status and header lines can only be passed by String, ArrayBuffer or ArrayBufferView.');
    check('respond with a line not ended: thrown', unterminated, 'Header lines must each end with \\r\\n.');
    check('respond that threw: nothing of it sent', r.status, 'HTTP/1.1 200 OK');

    r = await request('/head-parts');
    check('writeHead then parts: body', r.body.toString(), 'abcd');
    if (!bun) {
        check('writeHead then parts: chunked', r.field('transfer-encoding')[0], 'chunked');
        check('writeHead then parts: Latin-1 byte of a string', r.head.includes(Buffer.from('X-Latin: caf\xe9\r\n', 'latin1')), true);
    }

    r = await request('/head-close');
    check('writeHead closing: body', r.body.toString(), 'abcd');
    check('writeHead closing: Connection: close once', r.field('connection').join(','), 'close');
    if (!bun) {
        check('writeHead closing: the declared length', r.field('content-length')[0], '4');
        check('writeHead closing: closed once the body is out', r.closed, true);
    }

    r = await request('/omit-date');
    if (!bun) check('omitDate: the Date of the application only', r.field('date').join(','), 'Thu, 01 Jan 2026 00:00:00 GMT');
    check('omitDate: body', r.body.toString(), BODY);

    r = await request('/interim');
    if (!bun) {
        check('writeInterim: two interim responses', r.interim.map(({ status }) => status).join(','), 'HTTP/1.1 103 Early Hints,HTTP/1.1 102 Processing');
        check('writeInterim: its fields', JSON.stringify(r.interim[0].fields), JSON.stringify([['link', '</style.css>; rel=preload; as=style']]));
    } else {
        check('writeInterim: nothing sent under Bun', r.interim.length, 0);
    }
    check('writeInterim: the response after', r.body.toString(), 'after');

    r = await request('/interim-late');
    check('writeInterim once the response began: not written', r.interim.length, 0);
    check('writeInterim once the response began: the response', r.body.toString(), 'late');

    if (!bun) {
        r = await request('/without-body-close');
        check('endWithoutBody without a length, closing: no length', r.field('content-length').length, 0);
        check('endWithoutBody without a length, closing: Connection: close', r.field('connection').join(','), 'close');
        check('endWithoutBody without a length, closing: closed', r.closed, true);
    }

    await checkTagged();

    uWS.us_listen_socket_close(token);
    if (failures) {
        console.error(`\n${failures} respond tests failed`);
        process.exit(1);
    }
    console.log('\nAll respond tests passed');
    process.exit(0);
});
