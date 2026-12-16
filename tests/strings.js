/* Strings from JS to C++ and out on the wire, compared byte for byte. A one-byte V8 string is
 * Latin-1, not utf-8: #1262 mixed the two and #1280 got "str<?>ngar" back. */
const uWS = require('../dist/index.js');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

const port = 9002;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* no keep-alive: a client socket still open at process.exit trips a libuv assert on Windows */
function get(path, headers) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, headers, agent: false }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

/* V8 keeps the first five as one-byte strings, and only ASCII is the same bytes in Latin-1 and utf-8 */
const CASES = {
    'ascii': 'the quick brown fox',
    'latin1': 'Har dina strängar gått av?',
    'latin1 edge': 'ÿ',
    'empty': '',
    'nul inside': 'a\u0000b',
    'bmp': '中文テスト',
    'astral': 'a\u{1f600}b\u{1f4a9}c',
    'mixed': 'aä中\u{1f600}z',
    /* past the 128 KB pool in NativeString, so the copy takes the malloc fallback */
    'past the pool, ascii': 'x'.repeat(200 * 1024),
    'past the pool, latin1': 'x'.repeat(200 * 1024) + 'é',
    /* two-byte past a third of the pool: malloc for the most it can take, or where V8 encodes, measured first */
    'two-byte past the pool': '€'.repeat(50 * 1024),
    'two-byte in the pool': 'x'.repeat(100 * 1024) + '€'
};

/* Half a surrogate pair goes out as U+FFFD, as Buffer.from() writes it: the three bytes of its code unit are no UTF-8,
 * and a browser closes a WebSocket that gets them in a text message. The encoder of the addon takes 32 and 16 units
 * a step, its pool 128 KB: a two-byte string of 43690 units is the longest it encodes into that */
const LONE = {
    'high surrogate': '\ud800',
    'low surrogate': '\udfff',
    'reversed pair': '\udc00\ud800',
    'at the start': '\udbffabc',
    'at the end': 'abc\ud83d',
    'before a pair': '\ud83d\ud83d\ude00',
    'among latin-1': 'ä\udc00é',
    ...Object.fromEntries([15, 16, 17, 31, 32, 33].map((n) => [`after ${n} ascii`, 'a'.repeat(n) + '\ud800' + 'b'.repeat(40)])),
    'last that fits the pool': 'x'.repeat(43689) + '\ud800',
    'first past the pool': 'x'.repeat(43690) + '\udc00'
};

/* Random strings, as the addon has an encoder of its own on x64 and takes V8's elsewhere. A part of a multipart body
 * comes back as the bytes the string became */
let seed = 1;
const below = (n) => (seed = seed * 48271 % 2147483647) % n;
const KINDS = [
    () => 'abcdefgh'[below(8)].repeat(1 + below(40)),
    () => String.fromCharCode(0x80 + below(0x80)),
    () => String.fromCharCode(0x100 + below(0xff00)),
    () => String.fromCodePoint(0x10000 + below(0x100000)),
    () => String.fromCharCode(0xd800 + below(0x800))
];
const wrong = [];
for (let i = 0; i < 20000; i++) {
    const kinds = 1 + below(KINDS.length);
    let text = '';
    for (let n = below(20); n; n--) {
        text += KINDS[below(kinds)]();
    }
    const [part] = uWS.getParts(`--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n${text}\r\n--b--`, 'multipart/form-data; boundary=b');
    if (!Buffer.from(text).equals(Buffer.from(part.data))) {
        wrong.push(text);
    }
}
check('20000 random strings', wrong.slice(0, 3).join(' | '), '');

/* and long ones, of which the pool holds some, some not and some not for sure */
const wrongLong = [];
for (let i = 0; i < 300; i++) {
    const kinds = 1 + below(KINDS.length);
    let text = '';
    while (text.length < 500) {
        text += KINDS[below(kinds)]();
    }
    text = text.repeat(1 + below(400)) + KINDS[below(kinds)]();
    if (uWS.etag(text) !== uWS.etag(Buffer.from(text))) {
        wrongLong.push(`${text.length} units of ${kinds} kinds`);
    }
}
check('300 long random strings', wrongLong.slice(0, 3).join(' | '), '');

for (const [name, text] of Object.entries(LONE)) {
    check(`lone surrogate in etag(), ${name}`, uWS.etag(text), uWS.etag(Buffer.from(text)));
}

const app = uWS.App();

app.get('/body/:name', (res, req) => {
    const value = CASES[decodeURIComponent(req.getParameter(0))];
    res.writeHeader('content-type', 'text/plain; charset=utf-8');
    res.end(value);
});

app.get('/header/:name', (res, req) => {
    res.writeHeader('x-echo', CASES[decodeURIComponent(req.getParameter(0))]);
    res.end('ok');
});

app.get('/lone/:name/:call', (res, req) => {
    const text = LONE[decodeURIComponent(req.getParameter(0))];
    switch (req.getParameter(1)) {
        case 'end': res.end(text); break;
        case 'write': res.write(text); res.end(); break;
        case 'tryEnd': res.tryEnd(text, Buffer.byteLength(text)); break;
        case 'status': res.writeStatus('200 ' + text).end(); break;
        /* in a value: a name with one is no token, and its header is left out (tests/api.js) */
        case 'header': res.writeHeader('x-lone', text).end(); break;
        case 'respond': res.respond(undefined, undefined, text); break;
        /* the head of these is Latin-1, one byte per character: other text is refused */
        case 'head': res.end([() => res.respond('200 ' + text), () => res.writeHead(undefined, `x: ${text}\r\n`), () => res.writeInterim('103 ' + text)]
            .map((call) => { try { call(); return 'written'; } catch (e) { return 'refused'; } }).join());
    }
});

app.ws('/lone', {
    maxBackpressure: 64 * 1024 * 1024,
    upgrade: (res, req, context) => {
        res.upgrade({}, req.getHeader('sec-websocket-key'), req.getHeader('sec-websocket-protocol') && 'p' + LONE['high surrogate'], '', context);
    },
    open: (ws) => {
        ws.subscribe('lone');
        for (const text of Object.values(LONE)) {
            ws.send(text);
            ws.send(text, true);
            ws.sendFirstFragment(text);
            ws.sendLastFragment(text);
            app.publish('lone', text);
        }
        ws.end(1000, LONE['at the end']);
    }
});

/* The bytes of a whole response, on a connection that the server closes */
function raw(request) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
        const chunks = [];
        socket.on('data', (chunk) => {
            chunks.push(chunk);
            if (request.includes('upgrade') && Buffer.concat(chunks).includes('\r\n\r\n')) socket.end();
        });
        socket.on('close', () => resolve(Buffer.concat(chunks)));
        socket.on('error', reject);
    });
}

/* the lookup key of getHeader crosses the same way */
app.get('/read', (res, req) => {
    res.end(req.getHeader('x-ascii'));
});

app.listen(port, async (token) => {
    if (!token) {
        console.error('Test failed: could not listen on ' + port);
        process.exit(1);
    }

    /* bytes, not decoded text: a decoder can hide a wrong encoding behind a replacement char */
    for (const [name, value] of Object.entries(CASES)) {
        const { body } = await get(`/body/${encodeURIComponent(name)}`);
        check(`body bytes, ${name}`, body.toString('hex'), Buffer.from(value, 'utf8').toString('hex'));
    }

    /* read back as Latin-1, which keeps the bytes that were on the wire */
    for (const name of ['ascii', 'latin1', 'latin1 edge', 'bmp', 'astral', 'mixed']) {
        const { headers } = await get(`/header/${encodeURIComponent(name)}`);
        const echoed = headers['x-echo'];
        check(`header value, ${name}`, Buffer.from(echoed, 'latin1').toString('hex'), Buffer.from(CASES[name], 'utf8').toString('hex'));
    }

    for (const [name, text] of Object.entries(LONE)) {
        const utf8 = Buffer.from(text);
        const expected = {
            end: utf8, write: utf8, tryEnd: utf8, respond: utf8,
            status: Buffer.concat([Buffer.from('HTTP/1.1 200 '), utf8, Buffer.from('\r\n')]),
            header: Buffer.concat([Buffer.from('x-lone: '), utf8, Buffer.from('\r\n')]),
            head: Buffer.from('refused,refused,refused')
        };
        for (const call in expected) {
            const response = await raw(`GET /lone/${encodeURIComponent(name)}/${call} HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n`);
            check(`lone surrogate in ${call}(), ${name}`, response.includes(expected[call]), true);
        }
    }
    const handshake = await raw('GET /lone HTTP/1.1\r\nhost: a\r\nupgrade: websocket\r\nconnection: upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nsec-websocket-protocol: p\r\n\r\n');
    check('lone surrogate in upgrade()', handshake.includes(Buffer.concat([Buffer.from('Sec-WebSocket-Protocol: p'), Buffer.from(LONE['high surrogate']), Buffer.from('\r\n')])), true);

    /* the client closes the connection on a text message or a close reason that is no UTF-8 */
    const received = [];
    const [code, reason] = await new Promise((resolve) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/lone`);
        client.on('message', (data, isBinary) => received.push([data, isBinary]));
        client.on('close', (code, reason) => resolve([code, reason]));
    });
    const sent = Object.values(LONE).map((text) => Buffer.from(text)).flatMap((utf8) => [[utf8, false], [utf8, true], [Buffer.concat([utf8, utf8]), false], [utf8, false]]);
    check('lone surrogates in WebSocket messages: all came', received.length, sent.length);
    check('lone surrogates in send(), sendFirstFragment(), sendLastFragment() and publish()',
        received.findIndex(([data, isBinary], i) => !data.equals(sent[i][0]) || isBinary !== sent[i][1]), -1);
    check('lone surrogate in end() of a WebSocket', `${code} ${reason.toString('hex')}`, `1000 ${Buffer.from(LONE['at the end']).toString('hex')}`);

    const { body } = await get('/read', { 'x-ascii': 'plain' });
    check('getHeader key', body.toString(), 'plain');

    /* the topic fills the 128 KB pool, then the empty message gets 0 bytes of a full pool: free() crashed on it */
    app.publish('x'.repeat(128 * 1024), '');
    console.log('Test passed: empty string on a full pool');

    if (failures) {
        console.error(`\n${failures} string test(s) failed`);
        process.exit(1);
    }
    console.log('\nAll string tests passed');
    process.exit(0);
});
