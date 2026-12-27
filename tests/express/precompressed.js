/* The option `precompressed` of res.sendFile(), res.download() and express.static(), which Express does not have: for
 * every Accept-Encoding which of the files beside a file is sent, with which fields; conditional requests, HEAD and Range
 * on it; files that are missing, or are no files; errors; and nothing of it without the option.
 * Through app.listen() and http.createServer(app). Run with each engine, after the build copied src to dist:
 *   node precompressed.js [--no-addon]
 *     --no-addon  no .node file loads, as on a system without a binary of the package */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

if (process.argv.includes('--no-addon')) process.dlopen = (module, filename) => {
    throw new Error(`${filename}: not loaded (--no-addon)`);
};
const express = require('../../dist/index.js');

const host = '127.0.0.1';
let checks = 0;
let failures = 0;

function check(what, actual, expected) {
    checks++;
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    failures++;
    console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
}

/* no part of the path may start with a dot */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precompressed-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const EXTENSIONS = { br: '.br', zstd: '.zst', gzip: '.gz' };
let seconds = Date.UTC(2026, 0, 1) / 1000;
/* what is written, by name: the bytes and the fields that tell one file from another */
const files = {};
function write(name, bytes) {
    seconds += 10;
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), bytes);
    fs.utimesSync(path.join(dir, name), seconds, seconds);
    files[name] = { bytes, tag: `W/"${bytes.length.toString(16)}-${(seconds * 1000).toString(16)}"`, time: new Date(seconds * 1000).toUTCString() };
}
const text = (length) => Buffer.from(Array.from({ length }, (_, i) => 32 + (i * i * 31 + (i >> 3)) % 90));
/* noise, so that what is compressed is above the 64 kB that are read whole too */
const noise = (length) => {
    let x = 1;
    return Buffer.from(Array.from({ length }, () => (x = (x * 48271) % 2147483647) >> 8 & 255));
};
const gzip = zlib.gzipSync, brotli = zlib.brotliCompressSync;
/* Node 22.15 has zstd; the server does not look into the file */
const zstd = zlib.zstdCompressSync ?? ((bytes) => Buffer.concat([Buffer.from('not zstd '), bytes.subarray(0, 100)]));
for (const [name, bytes] of [['app.js', text(3000)], ['big.js', noise(300000)], ['docs/index.html', text(2000)]]) {
    write(name, bytes);
    write(name + '.br', brotli(bytes));
    write(name + '.zst', zstd(bytes));
    write(name + '.gz', gzip(bytes));
}
write('only-gzip.css', text(1500));
write('only-gzip.css.gz', gzip(files['only-gzip.css'].bytes));
write('plain.txt', text(1000));
write('odd.txt', text(1200));
fs.mkdirSync(path.join(dir, 'odd.txt.br'));
write('odd.txt.gz', gzip(files['odd.txt'].bytes));
write('closed.txt', text(900));
write('closed.txt.br', brotli(files['closed.txt'].bytes));
fs.chmodSync(path.join(dir, 'closed.txt.br'), 0);
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };

/* Accept-Encoding, and the encodings that are looked for, in order */
const ACCEPTED = [
    ['gzip, deflate, br, zstd', ['br', 'zstd', 'gzip']],
    ['gzip, deflate, br', ['br', 'gzip']],
    ['gzip, deflate', ['gzip']],
    ['GZIP', ['gzip']],
    ['zstd, gzip', ['zstd', 'gzip']],
    ['*', ['br', 'zstd', 'gzip']],
    ['identity', []],
    ['', []],
    [undefined, []],
    ['deflate', []],
    ['x-gzip', []],
    ['br;q=0', []],
    ['br;q=0, gzip', ['gzip']],
    ['br;q=0, *', ['zstd', 'gzip']],
    ['*;q=0', []],
    ['br;q=0.5, gzip;q=0.9', ['gzip', 'br']],
    ['gzip;q=0.5, *;q=0.8', ['br', 'zstd']],
    ['gzip;q=0.5', ['gzip']],
    ['identity;q=0.5, gzip;q=1.0', ['gzip']],
    ['identity, gzip;q=0.5, br;q=0.1', []],
    ['gzip;q=0.5, identity;q=0.5', ['gzip']],
    ['gzip;q=1.0, identity;q=0.5, *;q=0', ['gzip']],
    ['gzip, '.padEnd(400, 'x-y, ') + 'br', ['br', 'gzip']],
];

const WAYS = {
    'res.sendFile()': (options) => (req, res) => res.sendFile(req.path.slice(1) + (req.path.endsWith('/') ? 'index.html' : ''), { root: dir, ...options }),
    'res.download()': (options) => (req, res) => res.download(req.path.slice(1) + (req.path.endsWith('/') ? 'index.html' : ''), 'a name', { root: dir, ...options }),
    'express.static()': (options) => express.static(dir, options),
};
let handler;

function ask(server, name, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port: server.address().port, method, path: '/' + name, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
    });
}

/* which file an answer is, by its fields, and whether the bytes are those of it */
function seen({ status, headers, body }, part = [0]) {
    const [name] = Object.entries(files).find(([, file]) => file.tag === headers.etag) ?? ['?'];
    const { bytes, time } = files[name] ?? {};
    return [status, name, headers['content-encoding'], headers.vary, headers['content-type'], headers['content-length'], headers['last-modified'] === time, body.equals(bytes?.subarray(...part) ?? body)];
}

async function checkAll(where, server) {
    for (const [way, make] of Object.entries(WAYS)) {
        for (const [option, allowed] of [[true, ['br', 'zstd', 'gzip']], [['gzip'], ['gzip']], [['gzip', 'br'], ['gzip', 'br']]]) {
            for (const [accept, inOrder] of ACCEPTED) {
                /* of one quality, the order is that of the option */
                const wanted = option === true ? inOrder : /q=0\.[1-9]/.test(accept) ? inOrder.filter((name) => allowed.includes(name)) : allowed.filter((name) => inOrder.includes(name));
                const headers = accept === undefined ? {} : { 'Accept-Encoding': accept };
                handler = make({ precompressed: option });
                for (const [url, name] of [['app.js', 'app.js'], ['big.js', 'big.js'], ['docs/', 'docs/index.html'], ['only-gzip.css', 'only-gzip.css'], ['plain.txt', 'plain.txt'], ['odd.txt', 'odd.txt']]) {
                    const encoding = wanted.find((candidate) => files[name + EXTENSIONS[candidate]]);
                    const sent = encoding ? name + EXTENSIONS[encoding] : name;
                    const { bytes, tag, time } = files[sent];
                    const what = `${where}, ${way}, precompressed: ${JSON.stringify(option)}, ${url}, Accept-Encoding: ${accept?.slice(0, 40)}`;
                    const type = TYPES[path.extname(name)];
                    const get = (more, method) => ask(server, url, { ...headers, ...more }, method);
                    const whole = [200, sent, encoding, 'Accept-Encoding', type, String(bytes.length), true, true];
                    check(`${what}: GET`, seen(await get()), whole);
                    if (option !== true || name === 'plain.txt' || name === 'odd.txt') continue;
                    check(`${what}: HEAD`, seen(await get({}, 'HEAD'), [0, 0]), whole);
                    const same = [304, sent, undefined, 'Accept-Encoding', undefined, undefined, true, true];
                    check(`${what}: If-None-Match`, seen(await get({ 'If-None-Match': tag }), [0, 0]), same);
                    check(`${what}: If-Modified-Since`, seen(await get({ 'If-Modified-Since': time }), [0, 0]), same);
                    if (encoding) check(`${what}: If-None-Match of the file itself`, seen(await get({ 'If-None-Match': files[name].tag })), whole);
                    const range = await get({ Range: 'bytes=10-29', 'If-Range': tag });
                    check(`${what}: Range`, [...seen(range, [10, 30]), range.headers['content-range']], [206, sent, encoding, 'Accept-Encoding', type, '20', true, true, `bytes 10-29/${bytes.length}`]);
                    const beyond = await get({ Range: `bytes=${bytes.length}-` });
                    check(`${what}: Range beyond the file`, [beyond.status, beyond.headers['content-encoding'], beyond.headers['content-range']], [416, undefined, `bytes */${bytes.length}`]);
                }
            }
        }
        const all = { 'Accept-Encoding': 'gzip, deflate, br, zstd' };
        handler = make({});
        const { headers } = await ask(server, 'app.js', all);
        check(`${where}, ${way}: without the option`, [headers.etag, headers.vary, headers['content-encoding']], [files['app.js'].tag, undefined, undefined]);
        for (const option of [false, undefined]) {
            handler = make({ precompressed: option });
            check(`${where}, ${way}, precompressed: ${option}`, seen(await ask(server, 'app.js', all)).slice(0, 4), [200, 'app.js', undefined, undefined]);
        }
        handler = make({ precompressed: true });
        const asked = await ask(server, 'app.js.br', all);
        check(`${where}, ${way}: the compressed file by its own name`, seen(asked).slice(0, 4), [200, 'app.js.br', undefined, 'Accept-Encoding']);
        check(`${where}, ${way}: no file`, (await ask(server, 'missing.js', all)).status, 404);
        if (process.platform !== 'win32' && process.getuid() !== 0) {
            const failed = await ask(server, 'closed.txt', all);
            check(`${where}, ${way}: a compressed file that cannot be read`, [failed.status, failed.headers['content-encoding']], [500, undefined]);
        }
        handler = make({ precompressed: true, cache: 'immutable' });
        const cached = await ask(server, 'app.js', all);
        check(`${where}, ${way}: with cache`, [...seen(cached).slice(0, 4), cached.headers['cache-control']], [200, 'app.js.br', 'br', 'Accept-Encoding', 'public, max-age=31536000, immutable']);
        handler = make({ precompressed: true, cache: false });
        const uncached = await ask(server, 'app.js', all);
        check(`${where}, ${way}: with cache: false`, [uncached.headers['content-encoding'], uncached.headers.etag, uncached.headers['cache-control'], uncached.body.equals(files['app.js.br'].bytes)], ['br', undefined, 'no-store', true]);
        handler = (req, res, next) => make({ precompressed: true })(req, res.set('Content-Encoding', 'x-own').vary('Origin'), next);
        check(`${where}, ${way}: an encoding the application set`, seen(await ask(server, 'app.js', all)).slice(0, 4), [200, 'app.js', 'x-own', 'Origin, Accept-Encoding']);
        for (const value of ['br', [], ['deflate'], ['br', 1], 1, null, {}]) {
            let error;
            try {
                express.static(dir, { precompressed: value });
            } catch (err) {
                error = err;
            }
            check(`express.static(), precompressed: ${JSON.stringify(value)}`, [error?.name, /^precompressed option must be /.test(error?.message)], ['TypeError', true]);
            handler = WAYS['res.sendFile()']({ precompressed: value });
            check(`${where}, res.sendFile(), precompressed: ${JSON.stringify(value)}`, (await ask(server, 'app.js', all)).status, 500);
        }
    }
    /* a part of the file that the application chose is of the file itself */
    handler = WAYS['res.sendFile()']({ precompressed: true, start: 5, end: 24 });
    const part = await ask(server, 'app.js', { 'Accept-Encoding': 'br' });
    check(`${where}: start and end`, [part.headers['content-encoding'], part.body.equals(files['app.js'].bytes.subarray(5, 25))], [undefined, true]);
}

const started = (server) => new Promise((resolve) => server.once('listening', () => resolve(server)));

(async () => {
    const app = express();
    app.set('env', 'test');
    app.use((req, res, next) => handler(req, res, next));
    app.use((err, req, res, next) => (res.headersSent ? next(err) : res.status(err.status ?? 500).send(err.message)));
    const servers = { 'app.listen()': await started(app.listen(0, host)), 'http.createServer(app)': await started(http.createServer(app).listen(0, host)) };
    for (const [where, server] of Object.entries(servers)) await checkAll(where, server);
    for (const server of Object.values(servers)) server.close();
    console.log(failures ? `\n${failures} of ${checks} tests of precompressed files failed` : `All ${checks} tests of precompressed files passed`);
    process.exit(failures ? 1 : 0);
})();
