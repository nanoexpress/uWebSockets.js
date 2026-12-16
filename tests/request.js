/* req.getHeaders(), req.getFullUrl() and req.getBody(): what forEach (with values as Node.js gives them),
 * getUrl with getQuery, and onData give, in one call each; header values with bytes from 0x80 up, raw and
 * through the Express layer. Requests are written byte for byte, so that their headers, and where a body
 * ends up in the packets that carry it, are known. And req.getJoinedHeaders(), getHeaders() in one string, and
 * both with the spelling of the keys: getHeadersWithCapitals() and getJoinedHeadersWithCapitals(). And
 * uWS.getHeadersObject(), the object that Node.js makes of them, of what the latter gave.
 * Run with both: node request.js, bun request.js */
const uWS = require('../dist/index.js');
const net = require('net');

const port = 9007;
const isBun = process.versions.bun !== undefined;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* Writes the parts of a request one by one with a pause in between, so that each comes in a packet of
 * its own, and resolves with the bodies of the responses once the server closes the connection */
function exchange(parts, pause = 50) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        const chunks = [];
        const timer = setTimeout(() => socket.destroy(), 5000);
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', reject);
        socket.on('close', () => {
            clearTimeout(timer);
            const text = Buffer.concat(chunks).toString('latin1');
            resolve(text.split('HTTP/1.1 ').slice(1).map((response) => response.slice(response.indexOf('\r\n\r\n') + 4)));
        });
        socket.on('connect', async () => {
            for (let i = 0; i < parts.length; i++) {
                if (i !== 0) await new Promise((r) => setTimeout(r, pause));
                socket.write(parts[i]);
            }
        });
    });
}

/* a request head, and what follows it */
const head = (method, url, headers, body = '') => `${method} ${url} HTTP/1.1\r\nHost: localhost\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`;
const hex = (buffer) => Buffer.from(buffer).toString('hex');

/* What a handler saw of its request: getHeaders() next to forEach(), getFullUrl() next to getUrl() and
 * getQuery(), and getBody() next to what onData gives */
const seen = [];
const app = uWS.App();
app.any('/*', (res, req) => {
    const headers = req.getHeaders();
    const each = [];
    req.forEach((key, value) => each.push(key, value));
    const query = req.getQuery();
    const record = {
        headers,
        each,
        joined: typeof req.getJoinedHeaders === 'function' ? req.getJoinedHeaders() : null,
        withCapitals: isBun ? null : req.getHeadersWithCapitals(),
        joinedWithCapitals: isBun ? null : req.getJoinedHeadersWithCapitals(),
        fullUrl: req.getFullUrl(),
        url: query === undefined ? req.getUrl() : req.getUrl() + '?' + query,
        body: req.getBody(),
        again: req.getBody(),
        streamed: null,
        after: undefined,
        high: Object.fromEntries(high.map(([name]) => [name.toLowerCase(), req.getHeader(name.toLowerCase())])),
    };
    /* copied into a view at an offset, into one too small for it, into a DataView, and a wrong target */
    const target = Buffer.alloc(2000, 0xee);
    const view = target.subarray(5);
    record.into = req.getBody(view);
    record.intoBytes = record.into === undefined ? null : Buffer.from(view.subarray(0, record.into));
    record.intoUntouched = target.subarray(0, 5).every((b) => b === 0xee) && view.subarray(record.into ?? 0).every((b) => b === 0xee);
    const small = new Uint8Array(3).fill(7);
    record.small = req.getBody(small);
    record.smallUntouched = small.every((b) => b === 7);
    record.dataView = req.getBody(new DataView(new ArrayBuffer(2000)));
    try {
        req.getBody('not a view');
        record.wrongTarget = 'returned';
    } catch (e) {
        record.wrongTarget = e instanceof TypeError ? 'TypeError' : 'other';
    }
    seen.push(record);
    const chunks = [];
    res.onAborted(() => {});
    res.onData((chunk, isLast) => {
        chunks.push(Buffer.from(chunk.slice(0)));
        if (isLast) {
            record.streamed = Buffer.concat(chunks);
            res.cork(() => res.end(`${seen.length - 1}`));
        }
    });
    /* like every other method, not to be used once the handler returned */
    setTimeout(() => {
        try {
            req.getBody();
            record.after = 'returned';
        } catch (e) {
            record.after = 'threw';
        }
    });
});

/* One request, or more in a row; returns the records of their handlers */
async function send(parts, pause) {
    const from = seen.length;
    await exchange(parts, pause);
    await new Promise((r) => setTimeout(r, 20));
    return seen.slice(from);
}

const binary = Buffer.alloc(1000);
for (let i = 0; i < binary.length; i++) binary[i] = (i * 7) % 256;

/* 200 names a client made up, in the first requests of the process, fill the table of names getHeaders keeps:
 * the names that browsers, proxies and API clients send still come back right after them */
async function commonNamesAfterMadeUpOnes() {
    for (let request = 0; request < 4; request++) {
        const madeUp = [];
        for (let i = 0; i < 50; i++) madeUp.push([`x-made-up-${request}-${i}`, `${i}`]);
        madeUp.push(['Connection', 'close']);
        const [m] = await send([head('GET', '/made-up', madeUp)]);
        check(`getHeaders of 50 made-up names, request ${request}`, JSON.stringify(m.headers), JSON.stringify(m.each));
    }
    const common = [['User-Agent', 'Mozilla/5.0 (X11; Linux x86_64)'], ['Accept', 'text/html,*/*;q=0.8'], ['Accept-Encoding', 'gzip, br'],
        ['Accept-Language', 'en-US,en;q=0.9'], ['Cookie', 'session=1'], ['Referer', 'https://example.com/'], ['Origin', 'https://example.com'],
        ['Cache-Control', 'no-cache'], ['Pragma', 'no-cache'], ['Upgrade-Insecure-Requests', '1'], ['Sec-Fetch-Dest', 'document'],
        ['Sec-Fetch-Mode', 'navigate'], ['Sec-Fetch-Site', 'same-origin'], ['Sec-Fetch-User', '?1'], ['Sec-CH-UA', '"Chromium";v="131"'],
        ['Sec-CH-UA-Mobile', '?0'], ['Sec-CH-UA-Platform', '"Linux"'], ['Priority', 'u=0, i'], ['DNT', '1'], ['Sec-GPC', '1'],
        ['If-None-Match', '"abc"'], ['If-Modified-Since', 'Tue, 15 Dec 2026 00:00:00 GMT'], ['If-Match', '"abc"'],
        ['If-Unmodified-Since', 'Tue, 15 Dec 2026 00:00:00 GMT'], ['Range', 'bytes=0-1'], ['If-Range', '"abc"'], ['Content-Type', 'text/plain'],
        ['Content-Length', '0'], ['Authorization', 'Bearer abc'], ['X-Requested-With', 'XMLHttpRequest'], ['TE', 'trailers'],
        ['Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ=='], ['Sec-WebSocket-Version', '13'], ['Sec-WebSocket-Extensions', 'permessage-deflate'],
        ['Sec-WebSocket-Protocol', 'chat'], ['Access-Control-Request-Method', 'PUT'], ['Access-Control-Request-Headers', 'content-type'],
        ['X-Forwarded-For', '203.0.113.7'], ['X-Forwarded-Proto', 'https'], ['X-Forwarded-Host', 'example.com'], ['X-Forwarded-Port', '443'],
        ['X-Real-IP', '203.0.113.7'], ['Forwarded', 'for=203.0.113.7'], ['Via', '1.1 proxy'], ['X-Request-ID', 'f3a1'],
        ['traceparent', '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'], ['tracestate', 'a=1'], ['baggage', 'b=2'], ['Connection', 'close']];
    const [c] = await send([head('GET', '/common', common)]);
    const sent = ['host', 'localhost', ...common.flatMap(([name, value]) => [name.toLowerCase(), value])];
    check('getHeaders of the common names after 200 made-up ones', JSON.stringify(c.headers), JSON.stringify(isBun ? c.each : sent));
    check('getHeaders of the common names after 200 made-up ones is what forEach gives', JSON.stringify(c.headers), JSON.stringify(c.each));
}

async function headersAndUrl() {
    const headers = [['X-Custom', 'one'], ['Accept', 'text/html'], ['x-custom', 'two'], ['Cookie', 'a=1'], ['cookie', 'b=2'],
        ['Sec-Fetch-Dest', 'document'], ['Sec-Fetch-Mode', 'navigate'], ['Sec-Fetch-Site', 'none'], ['Empty', ''],
        ['X-Unicode', Buffer.from('a café ✓ b', 'utf8').toString('latin1')], ['X-Latin1', 'x été x'], ['Connection', 'close']];
    const [r] = await send([Buffer.from(head('GET', '/a/b?x=1&y=%20z', headers), 'latin1')]);
    if (isBun) {
        /* as the runtime gives them */
        check('getHeaders gives what forEach gives', JSON.stringify(r.headers), JSON.stringify(r.each));
    } else {
        const names = ['host', 'x-custom', 'accept', 'x-custom', 'cookie', 'cookie', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site',
            'empty', 'x-unicode', 'x-latin1', 'connection'];
        const values = ['localhost', 'one', 'text/html', 'two', 'a=1', 'b=2', 'document', 'navigate', 'none', '', 'a café ✓ b', 'x \ufffdt\ufffd x', 'close'];
        const pairs = (decoded) => names.flatMap((name, i) => [name, decoded[i]]);
        check('forEach keeps order and duplicates, keys in lowercase, values decoded from UTF-8', JSON.stringify(r.each), JSON.stringify(pairs(values)));
        /* one character per byte, as Node.js gives them */
        const latin1 = values.map((value, i) => (names[i] === 'x-unicode' ? Buffer.from(value, 'utf8').toString('latin1') : names[i] === 'x-latin1' ? 'x été x' : value));
        check('getHeaders keeps order and duplicates, keys in lowercase, values in Latin-1', JSON.stringify(r.headers), JSON.stringify(pairs(latin1)));
    }
    check('getFullUrl with a query', r.fullUrl, '/a/b?x=1&y=%20z');
    check('getFullUrl is getUrl ? getQuery', r.fullUrl, r.url);

    for (const url of ['/plain', '/empty?', '/two??marks', '/p%20q?r=%C3%A9', '/x?a=1#frag']) {
        const [u] = await send([head('GET', url, [['Connection', 'close']])]);
        check(`getFullUrl of ${url}`, u.fullUrl, url);
        check(`getFullUrl of ${url} is getUrl ? getQuery`, u.fullUrl, u.url);
    }

    /* more names than any cache of them holds, long ones, and the same names again */
    for (let round = 0; round < 2; round++) {
        const many = [];
        for (let i = 0; i < 90; i++) many.push([`x-name-${round}-${i}`, `${i}`]);
        many.push(['x-a-name-longer-than-forty-bytes-is-made-as-it-is', 'long'], ['Connection', 'close']);
        const [m] = await send([head('GET', '/many', many)]);
        check(`getHeaders of many names, round ${round}`, JSON.stringify(m.headers), JSON.stringify(m.each));
        check(`getHeaders of many names, round ${round}, count`, m.headers.length, 2 * (many.length + 1));
        const [s] = await send([head('GET', '/same', [['X-Name-0-1', 'a'], ['x-name-1-89', 'b'], ['Accept', 'c'], ['Connection', 'close']])]);
        check(`getHeaders of known names, round ${round}`, JSON.stringify(s.headers), JSON.stringify(s.each));
    }
}

/* Values that start with, end with and are only bytes from 0x80 up: whitespace around them is trimmed, they are not */
const high = [
    ['X-Start', Buffer.from([0xc3, 0xa9, 0x74, 0x61, 0x74])],
    ['X-End', Buffer.from([0x4a, 0x6f, 0x73, 0xc3, 0xa9])],
    ['X-Only', Buffer.from([0xc3, 0xa9])],
    ['X-Ff', Buffer.from([0xff])],
    ['X-Spaced', Buffer.from([0x20, 0x09, 0xe9, 0x78, 0xe9, 0x20])],
];
const highTrimmed = (bytes) => bytes.subarray(bytes[0] === 0x20 ? 2 : 0, bytes[bytes.length - 1] === 0x20 ? bytes.length - 1 : bytes.length);
function highRequest(url) {
    return Buffer.concat([Buffer.from(`GET ${url} HTTP/1.1\r\nHost: localhost\r\n`), ...high.flatMap(([name, bytes]) => [Buffer.from(`${name}: `), bytes, Buffer.from('\r\n')]),
        Buffer.from('Connection: close\r\n\r\n')]);
}

async function highBytes() {
    const [r] = await send([highRequest('/high')]);
    for (const [name, bytes] of high) {
        const key = name.toLowerCase();
        const value = highTrimmed(bytes);
        const each = r.each[r.each.indexOf(key) + 1];
        const all = r.headers[r.headers.indexOf(key) + 1];
        if (isBun) {
            check(`getHeaders of ${name} with bytes from 0x80 up is what forEach gives`, all, each);
        } else {
            check(`getHeader of ${name} with bytes from 0x80 up, Latin-1`, r.high[key], value.toString('latin1'));
            check(`forEach of ${name} with bytes from 0x80 up, UTF-8`, each, value.toString('utf8'));
            check(`getHeaders of ${name} with bytes from 0x80 up, Latin-1`, all, value.toString('latin1'));
        }
    }

    /* the Express layer: as node:http, one character per byte (on Bun: as the runtime gives them) */
    const express = uWS;
    const layer = express();
    layer.use((req, res) => res.json({ headers: req.headers, rawHeaders: req.rawHeaders, get: req.get('X-End') }));
    const server = await new Promise((resolve) => { const s = layer.listen(0, '127.0.0.1', () => resolve(s)); });
    const answer = await new Promise((resolve) => {
        const socket = net.connect(server.address().port, '127.0.0.1');
        const chunks = [];
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('close', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)));
        });
        socket.write(highRequest('/layer'));
    });
    server.close();
    for (const [name, bytes] of high) {
        const key = name.toLowerCase();
        const expected = isBun ? answer.headers[key] : highTrimmed(bytes).toString('latin1');
        check(`req.headers of the layer, ${name}`, answer.headers[key], expected);
        check(`req.rawHeaders of the layer, ${name}`, answer.rawHeaders[answer.rawHeaders.findIndex((n) => n.toLowerCase() === key) + 1], expected);
    }
    check('req.get() of the layer, X-End', answer.get, isBun ? answer.headers['x-end'] : 'JosÃ©');
}

/* getJoinedHeaders() of every request so far, of one with no header at all (HTTP/1.0 needs no Host) and of one with
 * more than 4 kB of them */
async function joinedHeaders() {
    const [none] = await send(['GET /none HTTP/1.0\r\n\r\n']);
    check('getHeaders of a request with no header', JSON.stringify(none.headers), '[]');
    check('getJoinedHeaders of a request with no header', none.joined, '');
    /* more than 4 kB of them, which it joins on the heap */
    const [large] = await send([head('GET', '/large', [['X-Large', 'l'.repeat(6000)], ['X-After', 'after'], ['Connection', 'close']])]);
    const items = [['host', 'localhost'], ['x-large', 'l'.repeat(6000)], ['x-after', 'after'], ['connection', 'close']];
    /* Bun gives them sorted by name, as its Headers have them */
    if (isBun) items.sort(([a], [b]) => (a < b ? -1 : 1));
    check('getJoinedHeaders of more than 4 kB of headers', large.joined, items.flat().join('\0'));
    const differing = seen.filter((r) => r.joined !== r.headers.join('\0'));
    check(`getJoinedHeaders of ${seen.length} requests is getHeaders joined with NUL`, differing.length, 0);
    const back = seen.filter((r) => r.headers.length !== 0 && JSON.stringify(r.joined.split('\0')) !== JSON.stringify(r.headers));
    check(`getJoinedHeaders of ${seen.length} requests, split at NUL, is getHeaders`, back.length, 0);
}

/* The keys as they came, from the items and the capitals that getHeadersWithCapitals() and getJoinedHeadersWithCapitals() give */
function spelled(items, capitals) {
    const capital = (n, i) => i < 64 && (capitals.charCodeAt(8 * n + (i >> 3)) >> (i & 7)) & 1;
    return items.map((item, at) => (at % 2 !== 0 ? item : [...item].map((c, i) => (capital(at / 2, i) ? c.toUpperCase() : c)).join('')));
}

/* Keys in the spelling most clients use, in lower case, in capitals and mixed, in one packet and in more, and of a request
 * with no header, with more than there is room for on the stack, and after another on the same connection */
async function capitals() {
    const usual = (key) => key.replace(/(^|-)([a-z])/g, (start) => start.toUpperCase());
    const keys = ['host', 'user-agent', 'if-none-match', 'x-request-id', 'a', 'x_real_ip-a', 'x-0a-b', 'sec-ch-ua-platform-version',
        `x-${'long-'.repeat(12)}ab`, `x-${'longer-'.repeat(12)}a`, 'connection'];
    const spellings = {
        usual,
        'lower case': (key) => key,
        capitals: (key) => key.toUpperCase(),
        mixed: (key) => [...key].map((c, i) => ((i * 7 + key.length) % 3 === 0 ? c.toUpperCase() : c)).join(''),
        'usual but for one': (key) => (key === 'x-request-id' ? 'X-Request-ID' : usual(key)),
        'lower case but for two': (key) => (key === 'host' || key === 'connection' ? usual(key) : key),
    };
    const request = (spell, names, end) => `GET /capitals HTTP/1.1\r\n${names.map((key) => `${spell(key)}: ${key === 'connection' ? end : key}\r\n`).join('')}\r\n`;
    const many = ['host', ...Array.from({ length: 150 }, (_, i) => `x-many-${i}`), 'connection'];
    for (const [spelling, spell] of Object.entries(spellings)) {
        for (const [what, names, cut] of [['', keys, 0], [', in two packets', keys, 25], [', in three packets', keys, 140], [' of 152 headers', many, 0]]) {
            const bytes = request(spell, names, 'keep-alive') + request(spell, names, 'close');
            const got = await send(cut === 0 ? [bytes] : [bytes.slice(0, cut), bytes.slice(cut, 2 * cut), bytes.slice(2 * cut)], 10);
            check(`keys in ${spelling}${what}: requests`, got.length, 2);
            for (const [n, r] of got.entries()) {
                const value = (key) => (key === 'connection' ? ['keep-alive', 'close'][n] : key);
                const sent = names.flatMap((key) => [spell(key).slice(0, 64) + key.slice(64), value(key)]);
                const isUsual = names.every((key) => spell(key) === usual(key));
                const list = r.withCapitals.slice(0, r.headers.length);
                const mask = r.withCapitals[r.headers.length];
                check(`getHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: the headers`, JSON.stringify(list), JSON.stringify(r.headers));
                check(`getHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: one more item`, mask?.length,
                    isUsual ? undefined : spelling === 'lower case' ? 0 : 8 * names.length);
                if (!isUsual) check(`getHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: the spelling`, JSON.stringify(spelled(list, mask)), JSON.stringify(sent));
                const text = r.joinedWithCapitals;
                const items = 2 + 8 * names.length;
                check(`getJoinedHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: the number of keys`,
                    text.charCodeAt(0) + 256 * (text.charCodeAt(1) & 0x7f), names.length);
                check(`getJoinedHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: whether one begins with if-`, text.charCodeAt(1) >= 0x80, names === keys);
                check(`getJoinedHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: the headers`, text.slice(items), r.joined);
                check(`getJoinedHeadersWithCapitals of keys in ${spelling}${what}, request ${n}: the spelling`,
                    JSON.stringify(spelled(text.slice(items).split('\0'), text.slice(2, items))), JSON.stringify(sent));
            }
        }
    }
    const [none] = await send(['GET /none HTTP/1.0\r\n\r\n']);
    check('getHeadersWithCapitals of a request with no header', JSON.stringify(none.withCapitals), '[]');
    check('getJoinedHeadersWithCapitals of a request with no header', none.joinedWithCapitals, '\0\0');
}

/* What getJoinedHeadersWithCapitals() of every request so far tells of its headers next to their number */
function joinedBits() {
    const named = (r, test) => r.headers.some((item, i) => i % 2 === 0 && test(item));
    const second = (r) => r.joinedWithCapitals.charCodeAt(1);
    const wrong = (tells) => seen.filter((r) => !tells(r)).length;
    check(`getJoinedHeadersWithCapitals of ${seen.length} requests: the number of keys`,
        wrong((r) => r.joinedWithCapitals.charCodeAt(0) + 256 * (second(r) & 0x3f) === r.headers.length / 2), 0);
    check('getJoinedHeadersWithCapitals of them: whether one begins with if-', wrong((r) => second(r) >= 0x80 === named(r, (key) => key.startsWith('if-'))), 0);
    const tellsOfBody = (key) => key === 'content-length' || key === 'transfer-encoding';
    check('getJoinedHeadersWithCapitals of them: whether one tells of a body', wrong((r) => (second(r) & 0x40) !== 0 === named(r, tellsOfBody)), 0);
    check('some of them have a body', seen.some((r) => named(r, tellsOfBody)) && !seen.every((r) => named(r, tellsOfBody)), true);
}

/* uWS.getHeadersObject() next to an object made here, of lists of headers made up from a few names, of the headers of all
 * requests so far, and of strings that no request gave */
function headersObjects() {
    const { getHeadersObject } = uWS;
    const text = (items) => `${String.fromCharCode(items.length / 2 & 0xff, items.length >> 9)}${'\0'.repeat(4 * items.length)}${items.join('\0')}`;
    const keysOf = (items) => items.filter((item, i) => i % 2 === 0);
    const isRefused = (key) => /^\d/.test(key) || key === '__proto__' || key === 'set-cookie' || key.length > 47;
    const refused = (items) => items.length === 0 || items.length > 128 || new Set(keysOf(items)).size !== items.length / 2 || keysOf(items).some(isRefused);
    const isRight = (object, items) => Object.getPrototypeOf(object) === Object.prototype && JSON.stringify(Object.entries(object).flat()) === JSON.stringify(items);

    const first = ['host', 'localhost', 'x-empty', '', 'constructor', 'c', 'x-high', 'Jos\xc3\xa9 \xff', 'a', 'a'.repeat(5000)];
    const object = getHeadersObject(text(first));
    check('getHeadersObject of five headers', object !== undefined && isRight(object, first), true);
    object.host = 'another';
    object.added = 'added';
    delete object.a;
    check('getHeadersObject once more: an object of its own', isRight(getHeadersObject(text(first)), first), true);
    const many = Array.from({ length: 64 }, (_, i) => [`k${i}`, `v${i}`]).flat();
    check('getHeadersObject of 64 headers', isRight(getHeadersObject(text(many)) ?? {}, many), true);
    check('getHeadersObject of 65 headers', getHeadersObject(text([...many, 'host', 'localhost'])), undefined);
    check('getHeadersObject of none', getHeadersObject('\0\0'), undefined);

    /* the same numbers on every run */
    let state = 1;
    const random = (below) => (state = (state * 48271) % 0x7fffffff) % below;
    const names = ['host', 'accept', 'cookie', 'user-agent', 'x-request-id', 'constructor', 'k1', 'k2', 'set-cookie', '__proto__', '12', '0a', `x-${'long-'.repeat(10)}`];
    const values = ['', 'v', '\xff\x80', 'value, of some length; q=0.5', 'l'.repeat(300)];
    let made = 0, wrong = 0;
    for (let i = 0; i < 20000; i++) {
        const items = Array.from({ length: random(7) }, () => [names[random(random(2) ? 8 : names.length)], values[random(values.length)]]).flat();
        const given = getHeadersObject(text(items));
        if (given !== undefined) made++;
        if (given === undefined ? !refused(items) && i < 100 : refused(items) || !isRight(given, items)) wrong++;
    }
    check(`getHeadersObject of 20000 lists of headers, an object for ${made}: wrong ones`, wrong, 0);
    check('getHeadersObject made some of them, and once there was no more room the known ones', made > 1000 && isRight(getHeadersObject(text(first)), first), true);

    let ofRequests = 0;
    for (const { headers, joinedWithCapitals } of seen) {
        const given = getHeadersObject(joinedWithCapitals);
        if (given !== undefined && (refused(headers) || !isRight(given, headers))) ofRequests++;
    }
    check(`getHeadersObject of the headers of ${seen.length} requests: wrong ones`, ofRequests, 0);

    /* cut off, with other numbers in front, with more than a byte for a character, or no string: undefined or some object */
    let strings = 0;
    const whole = text(first.slice(0, 8));
    const broken = [...Array.from(whole, (_, i) => whole.slice(0, i)), ...Array.from({ length: 256 * 4 }, (_, i) => String.fromCharCode(i & 0xff, i >> 8) + whole.slice(2)),
        '', '\x01', '\x01\0', '\xff\xff', '\x01\0\0', '\u0100\0', `${whole}\u0100`, '\0'.repeat(100), `\x05\0${'\0'.repeat(100)}`];
    for (const string of broken) {
        const given = getHeadersObject(string);
        if (given !== undefined && Object.values(given).some((value) => typeof value !== 'string')) strings++;
    }
    check(`getHeadersObject of ${broken.length} strings that no request gave: values that are no string`, strings, 0);
    check('getHeadersObject of what is no string', [undefined, null, 1, {}, [], Symbol('s')].every((value) => getHeadersObject(value) === undefined) && getHeadersObject() === undefined, true);
}

async function bodies() {
    /* without a body: empty, on Bun too */
    const [get] = await send([head('GET', '/', [['Connection', 'close']])]);
    check('getBody without a body is empty', get.body instanceof ArrayBuffer && get.body.byteLength, 0);
    check('getBody without a body, onData', get.streamed.length, 0);
    check('getBody into a view without a body', get.into, 0);
    check('getBody into a small view without a body', get.small, 0);
    check('getBody into something that is not a view throws', get.wrongTarget, 'TypeError');
    check('getBody after the handler returned throws', get.after, 'threw');

    /* the whole body in the packet of the head */
    const [whole] = await send([Buffer.concat([Buffer.from(head('POST', '/', [['Content-Length', binary.length], ['Connection', 'close']])), binary])]);
    if (isBun) {
        check('getBody on Bun is undefined while there is a body', whole.body, undefined);
    } else {
        check('getBody of a whole body', whole.body instanceof ArrayBuffer && hex(whole.body), hex(binary));
        check('getBody gives a copy each time', whole.again !== whole.body && hex(whole.again), hex(binary));
        check('getBody into a view gives the length', whole.into, binary.length);
        check('getBody into a view copies to its offset', whole.intoBytes && hex(whole.intoBytes), hex(binary));
        check('getBody into a view writes nothing else', whole.intoUntouched, true);
        check('getBody into a view too small for it', whole.small, undefined);
        check('getBody into a view too small for it copies nothing', whole.smallUntouched, true);
        check('getBody into a DataView', whole.dataView, binary.length);
    }
    check('onData of a whole body', hex(whole.streamed), hex(binary));

    const [zero] = await send([head('POST', '/', [['Content-Length', '0'], ['Connection', 'close']])]);
    check('getBody of Content-Length: 0 is empty', zero.body instanceof ArrayBuffer && zero.body.byteLength, 0);

    /* a body that comes after the head, or partly with it */
    const [later] = await send([head('POST', '/', [['Content-Length', '5'], ['Connection', 'close']]), 'hello']);
    check('getBody of a body still to come', later.body, undefined);
    check('getBody into a view of a body still to come', later.into, undefined);
    check('getBody into a view of a body still to come copies nothing', later.intoUntouched, true);
    check('onData of a body still to come', later.streamed.toString(), 'hello');
    const [part] = await send([head('POST', '/', [['Content-Length', '10'], ['Connection', 'close']], 'hello'), 'world']);
    check('getBody of a body partly here', part.body, undefined);
    check('onData of a body partly here', part.streamed.toString(), 'helloworld');

    /* chunked */
    const [chunked] = await send([head('POST', '/', [['Transfer-Encoding', 'chunked'], ['Connection', 'close']], '5\r\nhello\r\n0\r\n\r\n')]);
    check('getBody of a chunked body', chunked.body, undefined);
    check('onData of a chunked body', chunked.streamed.toString(), 'hello');

    /* two in a row in one packet: each its own */
    const pipelined = await send([head('POST', '/1', [['Content-Length', '3']], 'one') + head('POST', '/2', [['Content-Length', '5'], ['Connection', 'close']], 'three')]);
    check('two requests in one packet', pipelined.length, 2);
    if (!isBun) {
        check('getBody of the first of two', Buffer.from(pipelined[0].body).toString(), 'one');
        check('getBody of the second of two', Buffer.from(pipelined[1].body).toString(), 'three');
    }
    check('onData of the second of two', pipelined[1].streamed.toString(), 'three');

    /* a head in two packets, the body with the second */
    const split = head('POST', '/split', [['Content-Length', '6'], ['X-Pad', 'p'.repeat(100)], ['Connection', 'close']], 'tail!!');
    const [twice] = await send([split.slice(0, 40), split.slice(40)]);
    if (!isBun) check('getBody of a head that came in two packets', twice.body && Buffer.from(twice.body).toString(), 'tail!!');
    check('onData of a head that came in two packets', twice.streamed.toString(), 'tail!!');
}

app.listen(port, async (token) => {
    if (!token) {
        console.error(`Test failed: could not listen on ${port}`);
        process.exit(1);
    }
    try {
        await commonNamesAfterMadeUpOnes();
        await headersAndUrl();
        await highBytes();
        await bodies();
        await joinedHeaders();
        if (isBun) {
            check('no getHeadersObject on Bun', uWS.getHeadersObject, undefined);
        } else {
            await capitals();
            joinedBits();
            headersObjects();
        }
    } catch (e) {
        failures++;
        console.error('Test failed:', e);
    }
    uWS.us_listen_socket_close(token);
    if (failures) {
        console.error(`${failures} failed`);
        process.exit(1);
    }
    console.log('All tests passed');
    process.exit(0);
});
