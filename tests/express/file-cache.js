/* The option `cache` of res.sendFile(), res.download() and express.static(), which Express does not have: the fields of
 * every form, the errors of what makes no sense, what conditional requests, HEAD and Range get with each form, the fields
 * an application sets itself, and what an error says to caches. Then { maxAge, immutable } in it against the options
 * maxAge and immutable of Express itself, on random values: the same head and body, field for field.
 * Through app.listen() and http.createServer(app). Run with each engine, after the build copied src to dist:
 *   node file-cache.js [--no-addon]
 *     --no-addon  no .node file loads, as on a system without a binary of the package
 * FILE_CACHE_CASES (default 500) and FILE_CACHE_SEED (default 1) set the comparison with Express */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

if (process.argv.includes('--no-addon')) process.dlopen = (module, filename) => {
    throw new Error(`${filename}: not loaded (--no-addon)`);
};
const express = require('../../dist/index.js');
const expressItself = require('express');

const host = '127.0.0.1';
const YEAR = 31536000;
let checks = 0;
let failures = 0;

function check(what, actual, expected) {
    checks++;
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    failures++;
    console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
}

/* no part of the path may start with a dot */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-cache-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const TIME = new Date('2026-01-01T00:00:00Z');
const LAST_MODIFIED = TIME.toUTCString();
const FILES = { 'small.js': 1000, 'large.js': 200000, 'unreadable.js': 10 };
for (const [name, size] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(dir, name), Buffer.from(Array.from({ length: size }, (_, i) => 97 + i % 26)));
    fs.utimesSync(path.join(dir, name), TIME, TIME);
}
fs.chmodSync(path.join(dir, 'unreadable.js'), 0);
const tagOf = (name) => `W/"${FILES[name].toString(16)}-${TIME.getTime().toString(16)}"`;

/* `cache`, the Cache-Control it gives */
const FORMS = [
    ['immutable', `public, max-age=${YEAR}, immutable`],
    ['1h', 'public, max-age=3600'],
    ['2.5 hrs', 'public, max-age=9000'],
    ['90000', 'public, max-age=90'],
    ['10y', `public, max-age=${YEAR}`],
    [3600000, 'public, max-age=3600'],
    [1999, 'public, max-age=1'],
    [0, 'public, max-age=0'],
    [Infinity, `public, max-age=${YEAR}`],
    [true, 'public, no-cache'],
    [false, 'no-store'],
    [{}, 'public, max-age=0'],
    [{ maxAge: '10m', sMaxAge: '1d', staleWhileRevalidate: '1m', staleIfError: '1d', private: false },
        'public, max-age=600, s-maxage=86400, stale-while-revalidate=60, stale-if-error=86400'],
    [{ maxAge: '1y', immutable: true }, `public, max-age=${YEAR}, immutable`],
    [{ maxAge: '1h', immutable: false }, 'public, max-age=3600'],
    [{ maxAge: undefined, private: undefined }, 'public, max-age=0'],
    [{ private: true }, 'private, max-age=0'],
    [{ private: true, maxAge: '1h' }, 'private, max-age=3600'],
    [{ private: true, noCache: true }, 'private, no-cache'],
    [{ public: true, maxAge: 60000 }, 'public, max-age=60'],
    [{ public: false, maxAge: 60000 }, 'max-age=60'],
    [{ sMaxAge: '1d' }, 'public, max-age=0, s-maxage=86400'],
    [{ noCache: true }, 'public, no-cache'],
    [{ noCache: true, mustRevalidate: true }, 'public, no-cache, must-revalidate'],
    [{ noStore: true }, 'no-store'],
    [{ noStore: true, noTransform: true, private: false }, 'no-store, no-transform'],
    [{ noStore: false, maxAge: '1s' }, 'public, max-age=1'],
    [{ maxAge: '1h', mustRevalidate: true }, 'public, max-age=3600, must-revalidate'],
    [{ maxAge: '1h', proxyRevalidate: true, staleWhileRevalidate: '1m' }, 'public, max-age=3600, proxy-revalidate, stale-while-revalidate=60'],
    [{ maxAge: '1h', noTransform: true }, 'public, max-age=3600, no-transform'],
    [{ staleIfError: 0 }, 'public, max-age=0, stale-if-error=0'],
    /* the order is that of the package, not of the object */
    [{ immutable: true, staleIfError: '1d', noTransform: true, maxAge: '1d' }, 'public, max-age=86400, no-transform, stale-if-error=86400, immutable'],
    [Object.create({ maxAge: '1h' }), 'public, max-age=3600'],
];

/* the options, the message of the error */
const NOT_A_FORM = /^cache option must be true, false, "immutable", a time as "1h" or an object of directives, not /;
const NOT_A_TIME = / must be a time, in milliseconds or as "1h", not /;
const BESIDE = /^cache option cannot be given with maxAge, immutable or cacheControl/;
const contradiction = (a, b) => new RegExp(`^cache option ${a} cannot be given with ${b}$`);
const INVALID = [
    ...[null, '', 'forever', '1 fortnight', 'max-age=60', 'no-store', '{', [], ['1h'], new Date(0), () => '1h', Symbol('1h'), 10n].map((cache) => [{ cache }, NOT_A_FORM]),
    ...[-1, NaN, -Infinity, '-1h'].map((cache) => [{ cache }, NOT_A_TIME]),
    ...['maxAge', 'sMaxAge', 'staleWhileRevalidate', 'staleIfError'].flatMap((name) => [-1, NaN, '-1h', '', 'soon', true, false, null, {}, ['1h'], 5n]
        .map((value) => [{ cache: { [name]: value } }, NOT_A_TIME])),
    ...['public', 'private', 'noCache', 'noStore', 'mustRevalidate', 'proxyRevalidate', 'noTransform', 'immutable'].flatMap((name) => ['true', 1, 0, null, {}]
        .map((value) => [{ cache: { maxAge: '1h', [name]: value } }, new RegExp(`^cache option ${name} must be true or false, not |cannot be given with`)])),
    ...['max-age', 'maxage', 's-maxage', 'MaxAge', 'expires', 'etag', 'toString', '__proto__x'].map((name) => [{ cache: { [name]: 1000 } }, /^cache option has no '.*', it has public, private, /]),
    ...['public', 'private', 'noCache', 'mustRevalidate', 'proxyRevalidate', 'immutable'].map((name) => [{ cache: { noStore: true, [name]: true } }, contradiction('noStore', name)]),
    ...['maxAge', 'sMaxAge', 'staleWhileRevalidate', 'staleIfError'].map((name) => [{ cache: { noStore: true, [name]: '1h' } }, contradiction('noStore', name)]),
    ...['maxAge', 'sMaxAge', 'staleWhileRevalidate', 'staleIfError'].map((name) => [{ cache: { noCache: true, [name]: '1h' } }, contradiction('noCache', name)]),
    [{ cache: { noCache: true, immutable: true } }, contradiction('noCache', 'immutable')],
    [{ cache: { private: true, public: true } }, contradiction('private', 'public')],
    [{ cache: { private: true, sMaxAge: '1h' } }, contradiction('private', 'sMaxAge')],
    [{ cache: { private: true, proxyRevalidate: true } }, contradiction('private', 'proxyRevalidate')],
    [{ cache: { mustRevalidate: true, staleWhileRevalidate: '1h' } }, contradiction('mustRevalidate', 'staleWhileRevalidate')],
    [{ cache: { mustRevalidate: true, staleIfError: '1h' } }, contradiction('mustRevalidate', 'staleIfError')],
    [{ cache: { immutable: true } }, /^cache option immutable needs a maxAge of a second or more$/],
    [{ cache: { immutable: true, maxAge: 999 } }, /^cache option immutable needs a maxAge of a second or more$/],
    [{ cache: '1h', maxAge: '1h' }, BESIDE],
    [{ cache: '1h', maxage: 0 }, BESIDE],
    [{ cache: 'immutable', immutable: true }, BESIDE],
    [{ cache: true, cacheControl: false }, BESIDE],
];

const WAYS = {
    'res.sendFile()': (options, name) => (req, res) => res.sendFile(name, { root: dir, ...options }),
    'res.sendFile(), one object': (options, name) => {
        const all = { ...options };
        return (req, res) => res.sendFile(path.join(dir, name), all);
    },
    'res.download()': (options, name) => (req, res) => res.download(name, 'a name.js', { root: dir, ...options }),
    'express.static()': (options) => express.static(dir, options),
};
/* the handler of the test that runs: every server asks it */
let handler;
const thrown = (f) => {
    try {
        f();
        return null;
    } catch (error) {
        return error;
    }
};

function application(createApplication) {
    const app = createApplication();
    app.set('env', 'test');
    app.use((req, res, next) => handler(req, res, next));
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        res.status(err.status ?? 500).json({ name: err.name, message: err.message });
    });
    return app;
}

function ask(server, name, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port: server.address().port, method, path: '/' + name, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: res.rawHeaders, cache: res.headers['cache-control'], body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
    });
}

const started = (server) => new Promise((resolve) => server.once('listening', () => resolve(server)));
const named = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value));

/* every field that caching is about, of a whole file */
function fieldsOf({ status, headers, body }) {
    return [status, headers['cache-control'], headers.etag, headers['last-modified'], headers['accept-ranges'], headers['content-length'], headers['content-type'],
        headers['transfer-encoding'], headers.expires, headers.vary, body.length];
}

async function checkForms(where, server) {
    for (const [cache, control] of FORMS) {
        const stored = !control.startsWith('no-store');
        for (const [way, make] of Object.entries(WAYS)) {
            for (const name of ['small.js', 'large.js']) {
                const what = `${where}, ${way}, ${name}, cache: ${named(cache)}`;
                const size = FILES[name];
                const tag = stored ? tagOf(name) : undefined;
                const time = stored ? LAST_MODIFIED : undefined;
                const type = 'text/javascript; charset=utf-8';
                handler = make({ cache }, name);
                const get = (headers, method) => ask(server, name, headers, method);

                const whole = [200, control, tag, time, 'bytes', String(size), type, undefined, undefined, undefined, size];
                check(`${what}: GET`, fieldsOf(await get()), whole);
                check(`${what}: HEAD`, fieldsOf(await get({}, 'HEAD')), [...whole.slice(0, -1), 0]);
                /* what a client has of before, and what it asks with it */
                const unchanged = stored ? [304, control, tag, time, 'bytes', undefined, undefined, undefined, undefined, undefined, 0] : whole;
                check(`${what}: If-None-Match`, fieldsOf(await get({ 'If-None-Match': tagOf(name) })), unchanged);
                check(`${what}: If-Modified-Since`, fieldsOf(await get({ 'If-Modified-Since': LAST_MODIFIED })), unchanged);
                check(`${what}: If-None-Match of another version`, fieldsOf(await get({ 'If-None-Match': 'W/"1-1"', 'If-Modified-Since': LAST_MODIFIED })), whole);
                check(`${what}: If-None-Match on a reload`, fieldsOf(await get({ 'If-None-Match': tagOf(name), 'Cache-Control': 'no-cache' })), whole);
                const range = await get({ Range: 'bytes=100-199' });
                check(`${what}: Range`, [...fieldsOf(range), range.headers['content-range']], [206, control, tag, time, 'bytes', '100', type, undefined, undefined, undefined, 100, `bytes 100-199/${size}`]);
                check(`${what}: Range, If-Range`, (await get({ Range: 'bytes=100-199', 'If-Range': tagOf(name) })).status, stored ? 206 : 200);
                check(`${what}: Range, If-Range of another version`, fieldsOf(await get({ Range: 'bytes=100-199', 'If-Range': '"1-1"' })), whole);
                for (const [condition, status, headers] of [
                    ['a Range beyond the file', 416, { Range: `bytes=${size}-` }],
                    ['If-Match of another version', 412, { 'If-Match': '"1-1"' }],
                    ['If-Unmodified-Since', 412, { 'If-Unmodified-Since': new Date(0).toUTCString() }],
                ]) {
                    const refused = await get(headers);
                    check(`${what}: ${condition}`, [refused.status, refused.cache], [status, 'no-store']);
                }
            }
        }
    }
}

async function checkInvalid(where, server) {
    for (const [options, message] of INVALID) {
        const what = `${where}, ${Object.keys(options)}: ${Object.values(options).map((value) => { try { return named(value); } catch { return 'a BigInt'; } })}`;
        /* the second time as the first: nothing of it is kept */
        for (const time of ['once', 'twice']) {
            const error = thrown(() => express.static(dir, options));
            check(`${what}, express.static(), ${time}`, [error instanceof TypeError, message.test(error?.message)], [true, true]);
            for (const way of ['res.sendFile()', 'res.download()']) {
                handler = WAYS[way](options, 'small.js');
                const { status, body } = await ask(server, 'small.js');
                const answer = JSON.parse(status === 500 ? String(body) : '{}');
                check(`${what}, ${way}, ${time}`, [status, answer.name, message.test(answer.message)], [500, 'TypeError', true]);
            }
        }
    }
}

async function checkRest(where, server) {
    const own = { 'Cache-Control': 'private, max-age=7', ETag: '"own"', 'Last-Modified': 'Thu, 01 Jan 1970 00:00:00 GMT', 'Accept-Ranges': 'none' };
    const ownFields = async (headers) => {
        const answer = await ask(server, 'small.js', headers);
        return [answer.status, ...Object.keys(own).map((name) => answer.headers[name.toLowerCase()])];
    };
    for (const cache of ['immutable', '1h', true, false, { private: true, maxAge: '1h' }]) {
        for (const [way, make] of Object.entries(WAYS)) {
            handler = (req, res, next) => make({ cache }, 'small.js')(req, res.set(own), next);
            check(`${where}, ${way}, cache: ${named(cache)}: the fields set before win`, await ownFields(), [200, ...Object.values(own)]);
            check(`${where}, ${way}, cache: ${named(cache)}: 304 for the tag set before`, await ownFields({ 'If-None-Match': '"own"' }), [304, ...Object.values(own)]);
            handler = make({ cache, ...(way === 'express.static()' ? { setHeaders: (res) => res.set(own) } : { headers: own }) }, 'small.js');
            check(`${where}, ${way}, cache: ${named(cache)}: the fields of headers or setHeaders win`, await ownFields(), [200, ...Object.values(own)]);
            /* the application's own word on caching stays with an error too */
            handler = (req, res, next) => make({ cache }, 'small.js')(req, res.set('Cache-Control', 'max-age=7'), next);
            const refused = await ask(server, 'small.js', { Range: 'bytes=5000-' });
            check(`${where}, ${way}, cache: ${named(cache)}: 416 with the application's Cache-Control`, [refused.status, refused.cache], [416, 'max-age=7']);
            handler = make({ cache }, 'missing.js');
            check(`${where}, ${way}, cache: ${named(cache)}: no file`, await ask(server, 'missing.js').then(({ status, cache: control }) => [status, control]), [404, undefined]);
            if (process.platform !== 'win32' && process.getuid() !== 0) {
                handler = make({ cache }, 'unreadable.js');
                const failed = await ask(server, 'unreadable.js');
                check(`${where}, ${way}, cache: ${named(cache)}: a file that cannot be read`, [failed.status, failed.cache], [500, 'no-store']);
            }
        }
    }
    /* the validators are switched as without it */
    for (const [options, expected] of [[{ etag: false }, [undefined, LAST_MODIFIED]], [{ lastModified: false }, [tagOf('small.js'), undefined]]]) {
        handler = express.static(dir, { cache: '1h', ...options });
        const { headers, cache } = await ask(server, 'small.js');
        check(`${where}, cache beside ${named(options)}`, [cache, headers.etag, headers['last-modified']], ['public, max-age=3600', ...expected]);
    }
    /* undefined is no cache option */
    handler = express.static(dir, { cache: undefined, maxAge: '1h', immutable: true });
    check(`${where}, cache: undefined`, (await ask(server, 'small.js')).cache, 'public, max-age=3600, immutable');
    /* an object is read at each call of res.sendFile() */
    const cache = { maxAge: '1h' };
    handler = (req, res) => res.sendFile(path.join(dir, 'small.js'), { cache });
    const before = (await ask(server, 'small.js')).cache;
    cache.private = true;
    check(`${where}, an object that changes`, [before, (await ask(server, 'small.js')).cache], ['public, max-age=3600', 'private, max-age=3600']);
    /* more values than are remembered */
    const wrong = [];
    for (let i = 0; i < 600; i++) {
        const value = (i % 300) * 1000;
        handler = (req, res) => res.sendFile(path.join(dir, 'small.js'), { cache: i % 2 ? value : { maxAge: value } });
        const { cache: control } = await ask(server, 'small.js', {}, 'HEAD');
        if (control !== `public, max-age=${i % 300}`) wrong.push([i, control]);
    }
    check(`${where}, 600 policies`, wrong, []);
}

/* ---- against Express ---- */

/* mulberry32 */
let seed = Number(process.env.FILE_CACHE_SEED ?? 1);
function random() {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (list) => list[Math.floor(random() * list.length)];
const UNITS = ['', 'ms', 'msecs', 'millisecond', 's', 'sec', 'seconds', 'm', 'mins', 'Minutes', 'h', 'hr', 'HOURS', 'd', 'day', 'w', 'weeks', 'y', 'yrs', 'year'];

function randomMaxAge() {
    const number = pick([() => Math.floor(random() * 10), () => Math.floor(random() * 1e5), () => random() * 1e4, () => Math.floor(random() * 4e10), () => random()])();
    if (random() < 0.4) return number;
    return number.toFixed(pick([0, 0, 1, 3])).replace(/^0\./, pick(['0.', '.'])) + pick(['', ' ', '   ']) + pick(UNITS);
}

const HOP = new Set(['date', 'connection', 'keep-alive']);
const isBun = process.versions.bun !== undefined;
const headOf = ({ status, raw, body }) => {
    const fields = [];
    /* Bun.serve() has an order and capitals of its own */
    for (let i = 0; i < raw.length; i += 2) if (!HOP.has(raw[i].toLowerCase())) fields.push(`${isBun ? raw[i].toLowerCase() : raw[i]}: ${raw[i + 1]}`);
    return [status, ...(isBun ? fields.sort() : fields), body.toString('latin1')];
};

async function compare(where, server, reference) {
    const cases = Number(process.env.FILE_CACHE_CASES ?? 500);
    for (let i = 0; i < cases; i++) {
        const options = { maxAge: randomMaxAge() };
        if (random() < 0.5) options.immutable = random() < 0.8;
        const way = pick(Object.keys(WAYS));
        const name = pick(['small.js', 'small.js', 'large.js']);
        const headers = pick([{}, {}, { 'If-None-Match': tagOf(name) }, { 'If-Modified-Since': LAST_MODIFIED }, { Range: 'bytes=5-' }, { Range: 'bytes=0-9,20-29' }]);
        const method = pick(['GET', 'GET', 'HEAD']);
        handler = way === 'express.static()' ? expressItself.static(dir, options) : WAYS[way](options, name);
        const expected = headOf(await ask(reference, name, headers, method));
        /* the one thing Express takes and this does not */
        if (expected.some((field) => /^cache-control: public, max-age=0, immutable$/i.test(field))) {
            check(`${where}, ${way}: ${named(options)}`, thrown(() => express.static(dir, { cache: options }))?.message, 'cache option immutable needs a maxAge of a second or more');
            continue;
        }
        handler = WAYS[way]({ cache: options }, name);
        check(`${where}, ${way}, as Express with ${named(options)}, ${method} ${name} ${named(headers)}`, headOf(await ask(server, name, headers, method)), expected);
    }
}

(async () => {
    const app = application(express);
    const servers = {
        'app.listen()': await started(app.listen(0, host)),
        'http.createServer(app)': await started(http.createServer(app).listen(0, host)),
    };
    const reference = await started(application(expressItself).listen(0, host));
    for (const [where, server] of Object.entries(servers)) {
        await checkForms(where, server);
        await checkInvalid(where, server);
        await checkRest(where, server);
        await compare(where, server, reference);
    }
    for (const server of [...Object.values(servers), reference]) server.close();
    console.log(failures ? `\n${failures} of ${checks} tests of the cache option failed` : `All ${checks} tests of the cache option passed`);
    process.exit(failures ? 1 : 0);
})();
