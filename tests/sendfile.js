/* res.respondWithFile(status, headerLines, path, offset, length, closeConnection, callback): a response whose body the
 * kernel takes from a file, or uWS over TLS. The bytes on the wire against the file and against respond() with the same
 * bytes, for readers fast, slow and gone; what it refuses, after which nothing is written; what may be called while the
 * file is sent; and the descriptors of the process afterwards (Linux). All of it without TLS, and then what is not the
 * same code with it. Skips with a line where the method is missing (Bun) or cannot be had (Windows). SENDFILE_REQUESTS
 * (default 400) and SENDFILE_SEED (default 1) set the random requests that are compared with respond(). The clients at
 * the idle timeout make it take some 45 seconds */
const uWS = require('../dist/index.js');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { spawnSync } = require('child_process');
const { Worker, isMainThread, workerData, parentPort } = require('worker_threads');

const linux = process.platform === 'linux';
const root = typeof process.getuid === 'function' && process.getuid() === 0;
const INDEX = JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'));
const CERTIFICATE = { key_file_name: path.join(__dirname, 'tls', 'a.test-key.pem'), cert_file_name: path.join(__dirname, 'tls', 'a.test.pem') };
/* More than the buffers of both sockets hold, so that a client that does not read stops it half way */
const BIG = 30 * 1024 * 1024;
let failures = 0;
let passes = 0;

function compare(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        passes++;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (ms, promise) => Promise.race([promise, sleep(ms).then(() => 'not within ' + ms + ' ms')]);
async function until(condition, ms = 5000) {
    for (const end = Date.now() + ms; !condition() && Date.now() < end;) await sleep(5);
    return condition();
}
const descriptors = () => fs.readdirSync('/proc/self/fd').length;
/* How many there are once the connections that are closing are closed */
async function settled() {
    for (let before = -1; before !== descriptors();) {
        before = descriptors();
        await sleep(50);
    }
    return descriptors();
}
const errorOf = (f) => {
    try {
        return `returned ${f()}`;
    } catch (e) {
        return e.code || e.constructor.name;
    }
};

/* A connection that keeps what it gets. read: how it reads, default as fast as it can */
class Client {
    constructor(socket, read = () => {}) {
        this.chunks = [];
        this.length = 0;
        this.socket = socket;
        this.socket.on('error', () => {});
        this.closed = new Promise((resolve) => this.socket.on('close', () => {
            this.gone = true;
            if (this.wake) this.wake();
            resolve('closed');
        }));
        this.socket.on('data', (chunk) => {
            this.chunks.push(chunk);
            this.length += chunk.length;
            if (this.wake) this.wake();
            read(this.socket, chunk);
        });
    }

    send(text) {
        this.socket.write(text);
        return this;
    }

    /* The next response, less when the connection closes before; undefined when it closes without one */
    async response(method = 'GET') {
        let head = -1;
        let length = 0;
        while (head < 0 || this.length < head + length) {
            if (this.length !== 0 && head < 0) {
                this.chunks = [Buffer.concat(this.chunks)];
                const end = this.chunks[0].indexOf('\r\n\r\n');
                if (end >= 0) {
                    head = end + 4;
                    const match = /\r\ncontent-length: (\d+)/i.exec(this.chunks[0].toString('latin1', 0, end));
                    length = match && method !== 'HEAD' ? Number(match[1]) : 0;
                    continue;
                }
            }
            if (this.gone) break;
            await new Promise((resolve) => { this.wake = resolve; });
            this.wake = undefined;
        }
        if (head < 0) return undefined;
        const all = Buffer.concat(this.chunks);
        const rest = all.subarray(head + length);
        this.chunks = rest.length ? [rest] : [];
        this.length = rest.length;
        const lines = all.toString('latin1', 0, head - 4).split('\r\n');
        return { status: lines[0], lines: lines.slice(1), body: all.subarray(head, head + length), announced: length };
    }
}

const request = (url, { method = 'GET', headers = '', version = '1.1' } = {}) => `${method} ${url} HTTP/${version}\r\nHost: x\r\n${headers}\r\n`;

/* A response as text, but for its date */
const textOf = (response) => response && [response.status, ...response.lines.filter((line) => !line.startsWith('Date: '))].join('\n');

/* The checks over one kind of connection, with files in dir. Returns the last part, which waits for the idle timeout,
 * or undefined where there are no file responses */
async function main(secure, dir) {
    const check = (what, actual, expected) => compare(secure ? `TLS: ${what}` : what, actual, expected);
    const App = () => (secure ? uWS.SSLApp(CERTIFICATE) : uWS.App());
    const connect = (port) => (secure ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }) : net.connect(port, '127.0.0.1'));
    const listen = (app) => new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));

    const handlers = new Map();
    const app = App().any('/*', (res, req) => handlers.get(req.getUrl())(res, req)).ws('/upgrade', {
        upgrade(res, req, context) {
            res.onAborted(() => {});
            const key = req.getHeader('sec-websocket-key');
            res.respondWithFile('200 OK', undefined, big, 0, BIG, false, () => {});
            res.upgrade({}, key, '', '', context);
        },
    });
    const port = await listen(app);
    const open = () => connect(port);

    const at = (name) => path.join(dir, name);
    const big = at('big.bin');
    const content = crypto.randomBytes(BIG);
    fs.writeFileSync(big, content);
    fs.writeFileSync(at('small.txt'), 'Hello, World!');
    fs.writeFileSync(at('empty'), '');

    /* A path that this handler answers */
    let routes = 0;
    const route = (handler) => {
        const url = '/' + routes++;
        handlers.set(url, handler);
        return url;
    };
    const ok = route((res) => res.end('ok'));
    /* One that answers with a file: what the call returned, what its callback was told, and whether in the call */
    const fileRoute = ({ file = big, offset = 0, length = BIG - offset, status = '200 OK', lines, close = false, before = () => {}, after = () => {} } = {}) => {
        const calls = [];
        const url = route((res, req) => {
            const call = { url, ended: undefined, times: 0, aborted: 0 };
            calls.push(call);
            res.onAborted(() => { call.aborted++; });
            before(res, req, call);
            call.returned = res.respondWithFile(status, lines, file, offset, length, close, (sent) => {
                call.times++;
                call.ended = sent;
                call.within = call.returned === undefined;
            });
            after(res, req, call);
        });
        return { url, calls };
    };
    const getFile = async (options, ask) => {
        const { url, calls } = fileRoute(options);
        const client = new Client(open());
        const response = await client.send(request(url, ask)).response(ask && ask.method);
        client.socket.destroy();
        return { ...response, calls };
    };

    /* Whether it is there at all */
    const missing = new Client(open());
    let has;
    const answered = await missing.send(request(route((res) => {
        has = typeof res.respondWithFile === 'function' && res.respondWithFile('200 OK', undefined, at('small.txt'), 0, 13, false, () => {});
        if (!has) res.end('cannot');
    }))).response();
    missing.socket.destroy();
    if (process.versions.bun !== undefined) {
        check('under Bun, without a Content-Type: false, and nothing written', `${has} ${answered.body}`, 'false cannot');
        await underBun({ check, open, route, at, big, content, fileRoute, getFile });
        return () => {};
    }
    if (!has) {
        check('where it cannot be had, nothing is written', answered.body.toString(), 'cannot');
        check('it cannot be had under Bun and on Windows only', process.versions.bun !== undefined || process.platform === 'win32', true);
        console.log(`Skipped: no file responses here (${process.versions.bun ? 'Bun' : process.platform})`);
        return;
    }

    /* ---- the bytes, by size, offset and length ---- */
    /* 256 kB go at once */
    for (const size of [0, 1, 4095, 4096, 4097, 65535, 65536, 65537, 262143, 262144, 262145, 1048576, 3 * 1048576 + 5, BIG]) {
        const { status, lines, body, calls } = await getFile({ length: size, lines: 'X-A: b\r\n' });
        check(`${size} bytes: the head`, [status, lines[0], lines[2], lines.length].join('|'), `HTTP/1.1 200 OK|X-A: b|Content-Length: ${size}|3`);
        check(`${size} bytes: the body`, body.equals(content.subarray(0, size)), true);
        await until(() => calls[0].times);
        check(`${size} bytes: returned, told, times, aborted`, [calls[0].returned, calls[0].ended, calls[0].times, calls[0].aborted].join(), 'true,true,1,0');
    }
    for (const [offset, length] of [[1, 1], [4095, 2], [65535, 65538], [BIG - 1, 1], [BIG, 0], [12345, 20000001], [BIG - 5000000, 5000000]]) {
        const { body, announced } = await getFile({ offset, length });
        check(`${length} bytes from ${offset}`, announced === length && body.equals(content.subarray(offset, offset + length)), true);
    }
    const none = await getFile({ file: at('empty'), length: 0 });
    check('an empty file', textOf(none), 'HTTP/1.1 200 OK\nContent-Length: 0');
    const own = await getFile({ length: 5, status: undefined, before: (res) => res.writeStatus('203 Mine').writeHeader('Content-Length', '5') });
    check('what the application wrote of the head stays', textOf(own), 'HTTP/1.1 203 Mine\nContent-Length: 5');

    /* Past 2 GB and 4 GB, of a file that is mostly hole */
    const huge = fs.openSync(at('huge'), 'w');
    for (const position of [2 ** 31, 2 ** 32]) fs.writeSync(huge, 'abcdefghij', position - 5);
    fs.closeSync(huge);
    for (const position of [2 ** 31, 2 ** 32]) {
        check(`across offset ${position}`, (await getFile({ file: at('huge'), offset: position - 5, length: 10 })).body.toString(), 'abcdefghij');
        check(`past offset ${position}`, (await getFile({ file: at('huge'), offset: position + 1, length: 4 })).body.toString(), 'ghij');
    }
    /* Only counted: there are 2 GB of it */
    if (!secure) {
        const { url, calls } = fileRoute({ file: at('huge'), length: 2 ** 31 + 5 });
        let got = 0;
        let tail = Buffer.alloc(0);
        const socket = open().once('connect', () => socket.write(request(url)));
        /* macOS runners of CI send it at some 70 MB/s */
        await within(process.platform === 'darwin' ? 120000 : 30000, new Promise((resolve) => socket.on('data', (chunk) => {
            got += chunk.length;
            tail = Buffer.concat([tail, chunk]).subarray(-11);
            if (calls[0].ended !== undefined && tail.toString('latin1') === '\0abcdefghij') resolve();
        })));
        socket.destroy();
        check('a length past 2 GB', got > 2 ** 31 && tail.toString('latin1') === '\0abcdefghij' && calls[0].ended, true);
    }

    /* ---- readers that keep the kernel waiting ---- */
    const random = seeded(1);
    const trickle = new Client(open(), (socket) => {
        socket.pause();
        setTimeout(() => socket.resume(), random() < 0.1 ? 30 : 0);
    });
    const slow = fileRoute();
    trickle.send(request(slow.url));
    const trickled = await within(60000, trickle.response());
    check('a client that reads in steps', trickled.body && trickled.body.equals(content), true);
    trickle.socket.destroy();
    {
        const { url, calls } = fileRoute();
        const client = new Client(open()).send(request(url));
        client.socket.pause();
        await until(() => calls.length);
        await sleep(300);
        check('a client that does not read: the file waits for it', `${calls[0].returned} ${calls[0].ended}`, 'true undefined');
        client.socket.resume();
        check('a client that reads after a while', (await client.response()).body.equals(content), true);
        await until(() => calls[0].times);
        check('a client that reads after a while: told once', `${calls[0].ended} ${calls[0].times} ${calls[0].within}`, 'true 1 false');
        client.socket.destroy();
    }

    /* ---- on one connection ---- */
    {
        const file = fileRoute();
        const order = [];
        const small = route((res) => {
            order.push(file.calls.map((call) => call.ended).join());
            res.end('small');
        });
        const large = route((res) => res.end(content));
        const client = new Client(open());
        client.send(request(small) + request(file.url) + request(small) + request(file.url) + request(file.url) + request(small));
        const bodies = [];
        for (let i = 0; i < 6; i++) bodies.push((await client.response()).body);
        check('pipelined: in order', [0, 2, 5].every((i) => bodies[i].toString() === 'small') && [1, 3, 4].every((i) => bodies[i].equals(content)), true);
        check('pipelined: a request behind a file is handled once the file is sent', order.join('|'), '|true|true,true,true');
        client.send(request(large) + request(file.url) + request(ok));
        check('behind a body that waits in user space: that body', (await client.response()).body.equals(content), true);
        check('behind a body that waits in user space: the file', (await client.response()).body.equals(content), true);
        check('kept alive after files', (await client.response()).body.toString(), 'ok');
        client.socket.destroy();
    }

    /* A head larger than the cork buffer, and one that the socket does not take at once */
    for (const size of [20000, 8 * 1048576]) {
        const lines = `X-Long: ${'a'.repeat(size)}\r\n`;
        const { url } = fileRoute({ lines });
        const client = new Client(open()).send(request(url) + request(ok));
        const response = await client.response();
        check(`a head of ${size} bytes`, response.lines[0].length + 2 === lines.length && response.body.equals(content), true);
        check(`a head of ${size} bytes: the response behind it`, (await client.response()).body.toString(), 'ok');
        client.socket.destroy();
    }

    /* Told true, the kernel has all of it, and sends it although the connection is closed. The heads fill the socket of
     * a client that does not read yet, each a little more, so that some leave less room than the file needs */
    const arrived = await Promise.all(Array.from({ length: 64 }, async (_, i) => {
        const closing = App();
        closing.get('/', (res) => {
            res.onAborted(() => {});
            res.respondWithFile('200 OK', `X-Long: ${'a'.repeat(1048576 + i * 32768)}\r\n`, big, 0, 65536, false, () => closing.close());
        });
        const client = new Client(connect(await listen(closing))).send(request('/'));
        client.socket.pause();
        await sleep(200);
        client.socket.resume();
        await within(20000, client.closed);
        return Buffer.concat(client.chunks).subarray(-65536).equals(content.subarray(0, 65536));
    }));
    check('closed once the file is told sent: all of it arrives', arrived.filter(Boolean).length, 64);

    /* ---- clients gone ---- */
    if (linux) {
        const { url, calls } = fileRoute();
        const before = await settled();
        let left = 1000;
        await Promise.all(Array.from({ length: 50 }, async () => {
            while (left-- > 0) {
                const client = new Client(open()).send(request(url));
                /* Over TLS the first of them may wait for the last: uSockets shakes hands with the newest client first */
                await until(() => client.length, 60000);
                client.socket.destroy();
                await client.closed;
            }
        }));
        await until(() => calls.filter((call) => call.times).length === 1000);
        check('1,000 clients gone: each file told false once, and each abort', calls.filter((call) => call.ended === false && call.times === 1 && call.aborted === 1).length, 1000);
        await until(() => descriptors() === before);
        check('1,000 clients gone: no descriptor left open', descriptors(), before);
    }

    /* ---- the file changes while it is sent ---- */
    for (const [what, change, whole] of [
        ['cut short', (file) => fs.truncateSync(file, 12 * 1048576), false],
        ['deleted', (file) => fs.unlinkSync(file), true],
        ['replaced', (file) => { fs.writeFileSync(file + '.new', 'other'); fs.renameSync(file + '.new', file); }, true],
    ]) {
        const file = at(`changing-${what.replace(' ', '-')}`);
        fs.writeFileSync(file, content);
        const { url, calls } = fileRoute({ file });
        const client = new Client(open()).send(request(url) + request(ok));
        client.socket.pause();
        await until(() => calls.length);
        await sleep(100);
        change(file);
        client.socket.resume();
        const response = await within(5000, client.response());
        check(`${what} while it is sent: only its own bytes`, response.body.length >= 1048576 && response.body.equals(content.subarray(0, response.body.length)), true);
        check(`${what} while it is sent: all of them`, response.body.length === BIG, whole);
        if (whole) {
            check(`${what} while it is sent: the connection goes on`, (await client.response()).body.toString(), 'ok');
        } else {
            check(`${what} while it is sent: the connection closes`, await within(2000, client.closed), 'closed');
        }
        await until(() => calls[0].times);
        check(`${what} while it is sent: told, aborted`, `${calls[0].ended} ${calls[0].aborted}`, whole ? 'true 0' : 'false 1');
        client.socket.destroy();
    }

    /* ---- without a body, the version, the end of the connection ---- */
    const head = await getFile({ lines: 'X-A: b\r\n' }, { method: 'HEAD' });
    check('HEAD', textOf(head), `HTTP/1.1 200 OK\nX-A: b\nContent-Length: ${BIG}`);
    check('HEAD: told', `${head.calls[0].returned} ${head.calls[0].ended}`, 'true true');
    check('304', textOf(await getFile({ status: '304 Not Modified' })), 'HTTP/1.1 304 Not Modified');
    for (const size of [1000, BIG]) {
        for (const [what, options, ask, connection, closes] of [
            ['Connection: close', {}, { headers: 'Connection: close\r\n' }, 'Connection: close', true],
            ['closeConnection', { close: true }, {}, 'Connection: close', true],
            ['HTTP/1.0', {}, { version: '1.0' }, 'Connection: close', true],
            ['HTTP/1.0 with keep-alive', {}, { version: '1.0', headers: 'Connection: keep-alive\r\n' }, 'Connection: keep-alive', false],
        ]) {
            const { url } = fileRoute({ length: size, ...options });
            const client = new Client(open()).send(request(url, ask));
            const response = await client.response();
            check(`${what}, ${size} bytes: says so`, response.lines.filter((line) => line.startsWith('Connection: ')).join(), connection);
            check(`${what}, ${size} bytes: the body`, response.body.equals(content.subarray(0, size)), true);
            check(`${what}, ${size} bytes: closes`, await within(closes ? 2000 : 100, client.closed) === 'closed', closes);
            client.socket.destroy();
        }
    }

    /* ---- called later, and over a unix socket ---- */
    for (const [what, call] of [
        ['in cork() after writeStatus() and writeHeader()', (res, ...rest) => res.cork(() => {
            res.writeStatus('201 Created').writeHeader('X-A', 'b').respondWithFile(undefined, undefined, ...rest);
        })],
        ['without cork()', (res, ...rest) => res.respondWithFile('201 Created', 'X-A: b\r\n', ...rest)],
    ]) {
        for (const size of [1000, BIG]) {
            let ended;
            const url = route((res) => {
                res.onAborted(() => {});
                setImmediate(() => call(res, big, 0, size, false, (sent) => { ended = sent; }));
            });
            const client = new Client(open()).send(request(url) + request(ok));
            const response = await client.response();
            check(`later, ${what}, ${size} bytes`, textOf(response), `HTTP/1.1 201 Created\nX-A: b\nContent-Length: ${size}`);
            check(`later, ${what}, ${size} bytes: the body`, response.body.equals(content.subarray(0, size)) && ended, true);
            check(`later, ${what}, ${size} bytes: what is behind it`, (await client.response()).body.toString(), 'ok');
            client.socket.destroy();
        }
    }
    const unix = at('socket');
    const token = !secure && await new Promise((resolve) => app.listen_unix(resolve, unix));
    if (token) {
        const { url } = fileRoute();
        const client = new Client(net.connect(unix)).send(request(url) + request(ok));
        check('a unix socket', (await client.response()).body.equals(content), true);
        check('a unix socket: what is behind it', (await client.response()).body.toString(), 'ok');
        client.socket.destroy();
        uWS.us_listen_socket_close(token);
    }
    /* ---- what is refused, after which the response is as it was ---- */
    const refuse = async (what, f, expected, { body = 'other', keep } = {}) => {
        let result;
        let told = 0;
        const client = new Client(open()).send(request(route((res) => {
            res.onAborted(() => {});
            const before = linux ? descriptors() : 0;
            result = errorOf(() => f(res, () => { told++; }));
            if (linux) check(`${what}: no descriptor left open`, descriptors(), before);
            if (!keep) res.writeStatus('404 Not Found').end('other');
        })) + request(ok));
        const response = await client.response();
        check(what, result, expected);
        check(`${what}: the response that is sent instead`, response.body.toString(), body);
        check(`${what}: the next response`, (await client.response()).body.toString(), 'ok');
        check(`${what}: the callback is not called`, told, 0);
        client.socket.destroy();
    };
    const small = at('small.txt');
    const send = (...args) => (res, callback) => res.respondWithFile(...args, callback);
    await refuse('no such file', send('200 OK', undefined, at('missing'), 0, 1, false), 'ENOENT');
    await refuse('a directory', send('200 OK', undefined, dir, 0, 1, false), 'EISDIR');
    await refuse('a path below a file', send('200 OK', undefined, path.join(small, 'x'), 0, 1, false), 'ENOTDIR');
    await refuse('a device', send('200 OK', undefined, '/dev/null', 0, 0, false), 'EINVAL');
    if (!secure && spawnSync('mkfifo', [at('fifo')]).status === 0) {
        await refuse('a FIFO', send('200 OK', undefined, at('fifo'), 0, 1, false), 'EINVAL');

        /* Put at the path after its stat, the FIFO is refused as well: a thread has it and a file take turns there */
        const end = new Int32Array(new SharedArrayBuffer(4));
        const swapper = new Worker(`const { link, targets, end } = require('worker_threads').workerData;
            const fs = require('fs');
            while (!Atomics.load(end, 0)) for (const target of targets) {
                fs.symlinkSync(target, link + '-next');
                fs.renameSync(link + '-next', link);
            }`, { eval: true, workerData: { link: at('swapped'), targets: [small, at('fifo')], end } });
        await until(() => fs.existsSync(at('swapped')));
        const url = route((res) => {
            const result = errorOf(() => res.respondWithFile('200 OK', undefined, at('swapped'), 0, 13, false, () => {}));
            if (result !== 'returned true') res.end(result);
        });
        const client = new Client(open()).send(request(url).repeat(5000));
        const bodies = new Set();
        for (let i = 0; i < 5000; i++) bodies.add(String((await client.response())?.body));
        /* Only the file is sent; anything else is refused. CI's ext4 runners (x64 and arm64) gave EISDIR for one of
         * 5000 now and then, which only a stat that says directory makes: not seen in 6 million stat, open and fstat of
         * the same swap on tmpfs and ZFS, and not explained. A refusal all the same */
        const refusals = [...bodies].filter((body) => body !== 'Hello, World!');
        check('a file and a FIFO that take turns at the path', `${bodies.has('Hello, World!')} ${refusals.includes('EINVAL')} ${refusals.every((body) => /^E[A-Z]+$/.test(body))}`, 'true true true');
        client.socket.destroy();
        Atomics.store(end, 0, 1);
        await new Promise((resolve) => swapper.on('exit', resolve));
    }
    fs.writeFileSync(at('secret'), 'x', { mode: 0 });
    if (!root) await refuse('a file that may not be read', send('200 OK', undefined, at('secret'), 0, 1, false), 'EACCES');
    await refuse('more than the file has', send('200 OK', undefined, small, 0, 14, false), 'RangeError');
    await refuse('an offset past its end', send('200 OK', undefined, small, 14, 0, false), 'RangeError');
    await refuse('offset and length past 2^53', send('200 OK', undefined, small, 2 ** 53 - 1, 2 ** 53 - 1, false), 'RangeError');
    for (const value of [-1, 1.5, NaN, Infinity, 2 ** 53, undefined, 'x']) {
        await refuse(`offset ${value}`, send('200 OK', undefined, small, value, 1, false), 'RangeError');
        await refuse(`length ${value}`, send('200 OK', undefined, small, 0, value, false), 'RangeError');
    }
    await refuse('a BigInt', send('200 OK', undefined, small, 0n, 1, false), 'TypeError');
    for (const value of [undefined, null, 5, {}, Buffer.from(small)]) {
        await refuse(`path ${value}`, send('200 OK', undefined, value, 0, 1, false), 'TypeError');
    }
    await refuse('a path with a null byte', send('200 OK', undefined, small + '\0', 0, 1, false), 'TypeError');
    await refuse('no callback', (res) => res.respondWithFile('200 OK', undefined, small, 0, 1, false), 'TypeError');
    await refuse('a status that is none', send('OK', undefined, small, 0, 1, false), 'RangeError');
    await refuse('header lines without an end', send('200 OK', 'X-A: b', small, 0, 1, false), 'Error');
    await refuse('another receiver', (res, callback) => res.respondWithFile.call({}, '200 OK', undefined, small, 0, 1, false, callback), 'TypeError');
    await refuse('after tryEnd() of a part', (res, callback) => {
        res.tryEnd('abc', 6);
        const returned = send('200 OK', undefined, small, 0, 1, false)(res, callback);
        res.tryEnd('def', 6);
        return returned;
    }, 'returned false', { body: 'abcdef', keep: true });
    await refuse('after end()', (res, callback) => {
        res.end('whole');
        return send('200 OK', undefined, small, 0, 1, false)(res, callback);
    }, 'Error', { body: 'whole', keep: true });
    await refuse('after a file', (res, callback) => {
        res.respondWithFile('200 OK', undefined, small, 0, 5, false, () => {});
        return send('200 OK', undefined, small, 0, 1, false)(res, callback);
    }, 'Error', { body: 'Hello', keep: true });
    await refuse('after write() of a part of an own Content-Length', (res, callback) => {
        res.writeHeader('Content-Length', '6').write('abc');
        const returned = send('200 OK', undefined, small, 0, 1, false)(res, callback);
        res.end('def');
        return returned;
    }, 'returned false', { body: 'abcdef', keep: true });
    for (const [what, begin] of [
        ['write()', (res) => res.write('abc')],
        ['beginWrite()', (res) => res.beginWrite()],
        ['a Transfer-Encoding of the application', (res) => res.writeHeader('Transfer-Encoding', 'chunked')],
    ]) {
        let returned;
        const client = new Client(open()).send(request(route((res) => {
            begin(res);
            returned = res.respondWithFile('200 OK', 'X-A: b\r\n', small, 0, 5, false, () => {});
            res.end('def');
        }), { headers: 'Connection: close\r\n' }));
        await client.closed;
        const all = Buffer.concat(client.chunks).toString('latin1');
        check(`after ${what}: returned`, returned, false);
        check(`after ${what}: the rest of the response`, all.endsWith('3\r\ndef\r\n0\r\n\r\n') && !all.includes('X-A'), true);
    }
    {
        let late;
        const client = new Client(open()).send(request(route((res) => {
            res.onAborted(() => { late = errorOf(() => res.respondWithFile('200 OK', undefined, small, 0, 5, false, () => {})); });
        })));
        await sleep(50);
        client.socket.destroy();
        await until(() => late);
        check('after an abort', late, 'Error');
    }
    {
        /* A valueOf that ends the response */
        let result;
        const client = new Client(open()).send(request(route((res) => {
            result = errorOf(() => res.respondWithFile('200 OK', undefined, small, { valueOf: () => { res.end('mine'); return 0; } }, 5, false, () => {}));
        })));
        check('an offset that ends the response', `${(await client.response()).body} ${result}`, 'mine Error');
        client.socket.destroy();
    }

    /* ---- what the application calls while the file is sent ---- */
    const meanwhile = async (what, f, { whole = true } = {}) => {
        const { url, calls } = fileRoute();
        const client = new Client(open());
        client.socket.pause();
        let responded;
        handlers.set(url + '/then', (res) => res.end('ok'));
        const handler = handlers.get(url);
        handlers.set(url, (res, req) => { handler(res, req); responded = res; });
        client.send(request(url) + request(url + '/then'));
        await until(() => responded);
        await sleep(20);
        const result = errorOf(() => f(responded));
        client.socket.resume();
        const response = await within(10000, client.response());
        check(`${what} while a file is sent: only its bytes`, response.body.equals(content.subarray(0, response.body.length)), true);
        check(`${what} while a file is sent: all of them`, response.body.length === BIG, whole);
        if (whole) check(`${what} while a file is sent: the next response`, (await client.response()).body.toString(), 'ok');
        else check(`${what} while a file is sent: the connection closes`, await within(2000, client.closed), 'closed');
        await until(() => calls[0].times);
        check(`${what} while a file is sent: told, times, aborted`, `${calls[0].ended} ${calls[0].times} ${calls[0].aborted}`, whole ? 'true 1 0' : 'false 1 1');
        check(`${what} while a file is sent: res is not to be used after it`, errorOf(() => responded.getWriteOffset()), 'Error');
        client.socket.destroy();
        return result;
    };
    const inCork = (f) => (res) => res.cork(() => f(res));
    await meanwhile('write()', inCork((res) => res.write('wrong')));
    await meanwhile('write() of much', inCork((res) => res.write(content)));
    await meanwhile('tryEnd()', inCork((res) => res.tryEnd('wrong', 5)));
    await meanwhile('end()', inCork((res) => res.end('wrong')));
    await meanwhile('endWithoutBody()', inCork((res) => res.endWithoutBody(5)));
    await meanwhile('beginWrite()', inCork((res) => res.beginWrite()));
    await meanwhile('respond()', (res) => res.respond('500 Wrong', 'X-Wrong: 1\r\n', 'wrong'));
    await meanwhile('writeHead()', inCork((res) => res.writeHead('500 Wrong', 'X-Wrong: 1\r\n')));
    await meanwhile('writeInterim()', inCork((res) => res.writeInterim('103 Early Hints', 'X-Wrong: 1\r\n')));
    await meanwhile('writeStatus() and writeHeader()', inCork((res) => res.writeStatus('500 Wrong').writeHeader('X-Wrong', '1')));
    await meanwhile('pause() and resume()', (res) => res.pause().resume());
    {
        let other;
        const client = new Client(open()).send(request(route((res) => { other = res.onAborted(() => {}); })));
        await until(() => other);
        await meanwhile('pause() and resume(), with another connection paused in between,', (res) => {
            res.pause();
            other.pause().resume();
            res.resume();
        });
        client.socket.destroy();
    }
    {
        let held;
        const { url, calls } = fileRoute({ after: (res) => { held = res; } });
        const client = new Client(open());
        client.socket.pause();
        client.send(request(url));
        await until(() => calls.length);
        held.pause();
        client.socket.resume();
        check('pause() holds back the body of the request alone: the whole file', (await client.response()).body.equals(content), true);
        client.socket.destroy();
    }
    await meanwhile('collectBody()', (res) => res.collectBody(10, () => {}));
    await meanwhile('close()', (res) => { res.close(); }, { whole: false });
    let second = 0;
    check('a second file', await meanwhile('a second file', (res) => res.respondWithFile('200 OK', undefined, small, 0, 5, false, () => { second++; })), 'returned false');
    check('a second file: its callback is not called', second, 0);
    let writable = 0;
    await meanwhile('onWritable()', (res) => { res.onWritable(() => { writable++; return true; }); });
    check('onWritable() is not called for a file', writable, 0);
    let written;
    await meanwhile('getWriteOffset()', (res) => { written = res.getWriteOffset(); });
    check('getWriteOffset() tells how much the kernel has', written > 0 && written < BIG, true);
    {
        /* Where upgrade() could be called, the file stays the response */
        const client = new Client(open()).send(`GET /upgrade HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${'a'.repeat(22)}==\r\n\r\n`);
        check('upgrade() after a file', (await client.response()).body.equals(content), true);
        client.socket.destroy();
    }
    {
        /* A request body that comes while the file is sent */
        const { url, calls } = fileRoute({ before: (res, req, call) => {
            call.received = 0;
            res.onData((chunk, last) => {
                call.received += chunk.byteLength;
                call.last = last;
            });
        } });
        const client = new Client(open());
        client.socket.pause();
        client.send(request(url, { method: 'POST', headers: 'Content-Length: 300000\r\n' }));
        await until(() => calls.length);
        client.send('b'.repeat(300000));
        await until(() => calls[0].last);
        check('a request body while a file is sent', `${calls[0].received} ${calls[0].last}`, '300000 true');
        client.socket.resume();
        check('a request body while a file is sent: the file', (await client.response()).body.equals(content), true);
        client.socket.destroy();
    }

    /* ---- the callback ---- */
    {
        const storage = new AsyncLocalStorage();
        const stores = [];
        const url = route((res) => {
            storage.run('request', () => res.respondWithFile('200 OK', undefined, big, 0, BIG, false, () => {
                stores.push(storage.getStore());
                process.nextTick(() => stores.push(storage.getStore() + ', tick'));
            }));
        });
        const client = new Client(open()).send(request(url));
        await client.response();
        await until(() => stores.length === 2);
        check('the callback and its ticks are in the async context of the call', stores.join(), 'request,request, tick');
        client.socket.destroy();
    }
    {
        const errors = [];
        const uncaught = (e) => errors.push('uncaught ' + e.message);
        process.on('uncaughtException', uncaught);
        for (const size of [5, BIG]) {
            const url = route((res) => {
                try {
                    res.respondWithFile('200 OK', undefined, big, 0, size, false, () => { throw new Error('of the callback'); });
                } catch (e) {
                    errors.push('caught ' + e.message);
                }
            });
            const client = new Client(open()).send(request(url) + request(ok));
            check(`a callback that throws, ${size} bytes: the file`, (await client.response()).body.equals(content.subarray(0, size)), true);
            check(`a callback that throws, ${size} bytes: what is behind it`, (await client.response()).body.toString(), 'ok');
            client.socket.destroy();
        }
        await new Client(open()).send(request(route((res) => {
            res.respondWithFile('200 OK', undefined, big, 0, BIG, false, () => { throw new Error('at close()'); });
            errors.push(errorOf(() => res.close()));
        }))).closed;
        process.off('uncaughtException', uncaught);
        check('a callback that throws: to who calls what ends the response, else uncaught', errors.join(), 'caught of the callback,uncaught of the callback,Error');
    }

    /* The application closed by the callback, in the call (with the head corked for 0 bytes) or in an event of the socket */
    for (const size of [0, 5, BIG]) {
        const other = App();
        const told = [];
        other.get('/', (res) => {
            res.respondWithFile('200 OK', undefined, big, 0, size, false, (sent) => {
                told.push(sent);
                other.close();
            });
        });
        const client = new Client(connect(await listen(other)));
        const response = await client.send(request('/')).response();
        check(`a callback that closes the application, ${size} bytes`, `${told} ${await within(2000, client.closed)}`, 'true closed');
        if (size) check(`a callback that closes the application, ${size} bytes: the file`, response.body.equals(content.subarray(0, size)), true);
    }

    if (!secure) await ends(big, content);

    return async () => {
        /* These wait for the idle timeout while the random requests run */
        const timeouts = idle();
        await differential(check, open, route, big, content);
        for (const [what, result] of Object.entries(await timeouts)) check(what, result, true);

        /* Closes all connections, with files on their way */
        const { url, calls } = fileRoute();
        const clients = Array.from({ length: 10 }, () => new Client(open()).send(request(url)));
        for (const client of clients) client.socket.pause();
        await until(() => calls.length === 10);
        app.close();
        check('app.close() while files are sent: told false, aborted', calls.every((call) => call.ended === false && call.times === 1 && call.aborted === 1), true);
        for (const client of clients) client.socket.destroy();
    };

    async function idle() {
        const stopped = fileRoute();
        const uploading = fileRoute({ before: (res) => res.onData(() => {}) });
        const late = fileRoute();
        const steady = fileRoute();
        const started = Date.now();
        const after = async (calls) => {
            await until(() => calls[0].times, process.platform === 'darwin' ? 40000 : 26000);
            return calls[0].ended === false && calls[0].aborted === 1 ? (Date.now() - started) / 1000 : undefined;
        };
        const idler = new Client(open()).send(request(stopped.url));
        /* Sends the end of its request body once the socket is full, which must not stop the clock */
        const uploader = new Client(open()).send(request(uploading.url, { method: 'POST', headers: 'Content-Length: 2\r\n' }) + 'a');
        setTimeout(() => uploader.send('b'), 1000);
        /* Takes a little after six seconds, which counts although the socket is not writable from it. It is with TLS, where
         * more is taken, as the client has read some of it before */
        const little = secure ? 524288 : 131072;
        const nibbler = new Client(open(), (socket) => nibbler.length >= little && socket.pause()).send(request(late.url));
        for (const { socket } of [idler, uploader, nibbler]) socket.pause();
        setTimeout(() => nibbler.socket.resume(), 6000);
        /* Takes 64 kB every three quarters of a second, of which the server sees something every few seconds: the kernel
         * of the client tells of some 400 kB at once */
        let hurry = false;
        let taken = 0;
        const reader = new Client(open(), (socket, chunk) => {
            taken += chunk.length;
            if (hurry || taken < 65536) return;
            taken = 0;
            socket.pause();
            setTimeout(() => socket.resume(), 750);
        }).send(request(steady.url));
        await until(() => stopped.calls.length && uploading.calls.length && late.calls.length);
        const [stoppedAfter, uploadingAfter, lateAfter] = await Promise.all([after(stopped.calls), after(uploading.calls), after(late.calls), sleep(17000)]);
        console.log(`  clients that stop reading: closed after ${stoppedAfter}, ${uploadingAfter} and ${lateAfter} seconds`);
        hurry = true;
        const response = await within(10000, reader.response());
        for (const { socket } of [idler, uploader, nibbler, reader]) socket.destroy();
        const MOST = process.platform === 'darwin' ? 26 : 16;
        return {
            /* From when it last took something, which may be a little after it stopped */
            /* On macOS CI the first two were closed after up to 17 seconds, plain and TLS alike: the kernel there seems to
             * take more of the response some seconds in, which counts as progress (not checked on a Mac) */
            'a client that stops reading: the connection is closed after 8 to 12 seconds': stoppedAfter > 7 && stoppedAfter < MOST,
            'a client that stops reading and ends its request body: the connection is closed': uploadingAfter > 7 && uploadingAfter < MOST,
            'a client that takes a little after 6 seconds: the connection is closed 8 to 12 seconds after that': lateAfter > 13 && lateAfter < (process.platform === 'darwin' ? 36 : 26),
            'a client that reads slowly: gets its file': Boolean(response.body) && response.body.equals(content),
        };
    }
}

/* The end of a worker and of the process while a file is sent */
async function ends(big, content) {
    const before = linux ? await settled() : 0;
    for (const how of ['app.close()', 'process.exit()']) {
        const worker = new Worker(__filename, { workerData: { file: big, length: BIG, how } });
        const messages = [];
        worker.on('message', (message) => messages.push(message));
        worker.on('error', (e) => messages.push(e.message));
        const exited = new Promise((resolve) => worker.on('exit', resolve));
        await until(() => messages.length);
        const client = new Client(net.connect(messages[0], '127.0.0.1')).send(request('/'));
        compare(`a worker that ends with ${how}: a file`, (await client.response()).body.equals(content), true);
        client.socket.pause();
        client.send(request('/'));
        await until(() => messages.length === 3);
        await sleep(100);
        worker.postMessage('end');
        compare(`a worker that ends with ${how} while it sends a file`, `${await within(5000, exited)} ${messages.slice(1).join()}`, '0 true,sending,false');
        client.socket.destroy();
    }
    if (linux) {
        await until(() => descriptors() === before);
        compare('workers ended while they send a file: no descriptor left open', descriptors(), before);
    }
    const exit = spawnSync(process.execPath, ['-e', `const uWS = require(${INDEX});
        uWS.App().get('/', (res) => {
            res.respondWithFile('200 OK', undefined, ${JSON.stringify(big)}, 0, ${BIG}, false, () => console.log('called back after the end'));
            setTimeout(() => process.exit(0), 50);
        }).listen('127.0.0.1', 0, (token) => {
            require('net').connect(uWS.us_socket_local_port(token), '127.0.0.1').pause().write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n');
        });`], { encoding: 'utf8', timeout: 30000 });
    compare('process.exit() while a file is sent', `${exit.status} ${exit.stdout}${exit.stderr}`, '0 ');
}

function seeded(seed) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* Random requests, pipelined over connections read at random, each answered by respondWithFile() on one connection and
 * by respond() with the same bytes on another: what comes must be the same */
async function differential(check, open, route, file, content) {
    const requests = Number(process.env.SENDFILE_REQUESTS || 400);
    const seed = Number(process.env.SENDFILE_SEED || 1);
    const random = seeded(seed);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const sizes = [0, 1, 100, 4096, 16000, 16384, 65536, 100000, 262144, 262145, 1048577, 5000000];
    let different = 0;
    let done = 0;
    let bytes = 0;
    while (done < requests) {
        const cases = [];
        for (let i = Math.ceil(random() * 8); i > 0; i--) {
            const length = random() < 0.5 ? pick(sizes) : Math.floor(random() * 300000);
            const offset = Math.floor(random() * (content.length - length));
            const last = i === 1 && random() < 0.5;
            cases.push({
                offset, length,
                status: pick(['200 OK', '200 OK', '206 Partial Content', '304 Not Modified', '204 No Content', '404 Not Found', undefined]),
                lines: pick([undefined, '', 'X-A: b\r\n', 'X-A: b\r\nContent-Type: text/plain\r\n', `X-A: ${'c'.repeat(20000)}\r\n`]),
                close: last && random() < 0.5,
                later: random() < 0.3,
                before: random() < 0.2,
                method: random() < 0.15 ? 'HEAD' : 'GET',
                /* keep-alive has to be asked for with HTTP/1.0 */
                version: random() < 0.2 ? '1.0' : '1.1',
                headers: last && random() < 0.5 ? 'Connection: close\r\n' : 'Connection: keep-alive\r\n',
            });
        }
        const pauses = random() < 0.5;
        const answers = await Promise.all([true, false].map(async (byKernel) => {
            const asked = cases.map((c) => request(route((res) => {
                res.onAborted(() => {});
                const answer = () => res.cork(() => {
                    if (c.before) res.writeInterim('103 Early Hints', 'Link: </a>\r\n');
                    if (byKernel) res.respondWithFile(c.status, c.lines, file, c.offset, c.length, c.close, () => {});
                    else res.respond(c.status, c.lines, content.subarray(c.offset, c.offset + c.length), c.close);
                });
                if (c.later) setImmediate(answer);
                else answer();
            }), c)).join('');
            const client = new Client(open(), (socket) => {
                if (!pauses) return;
                socket.pause();
                setTimeout(() => socket.resume(), 1);
            });
            /* The last response ends the exchange, when it does not close the connection */
            client.send(asked + request(route((res) => res.end('that was all'))));
            await Promise.race([client.closed, until(() => client.length > 12 && Buffer.concat(client.chunks.slice(-2)).includes('that was all'), 20000)]);
            client.socket.destroy();
            return Buffer.concat(client.chunks);
        }));
        const same = withoutDates(answers[0]).equals(withoutDates(answers[1]));
        if (!same) {
            different++;
            console.error(`Different: ${JSON.stringify(cases)}: ${answers.map((a) => a.length)}`);
        }
        bytes += answers[0].length;
        done += cases.length;
    }
    check(`${done} random requests (seed ${seed}) are answered as by respond()`, different, 0);
    console.log(`  ${done} random requests, ${(bytes / 1e6).toFixed(0)} MB: ${different} different`);
}

/* Under Bun the body is a slice of Bun.file() that Bun sends (src/bun.js): only where Bun sends the head as it is
 * written, with the callback told true in the call, and Bun opens the path again to send it (docs/index.d.ts) */
async function underBun({ check, open, route, at, big, content, fileRoute, getFile }) {
    const TEXT = 'Content-Type: text/plain\r\n';
    const small = at('small.txt');
    for (const size of [0, 1, 65537, 1048576, BIG]) {
        const { status, lines, body, calls } = await getFile({ length: size, lines: TEXT + 'X-A: b\r\n' });
        check(`under Bun, ${size} bytes: the head`, [status, ...lines.filter((line) => !line.startsWith('Date: '))].join('|'), `HTTP/1.1 200 OK|Content-Type: text/plain|X-A: b|content-length: ${size}`);
        check(`under Bun, ${size} bytes: the body`, body.equals(content.subarray(0, size)), true);
        check(`under Bun, ${size} bytes: returned, told, in the call, times, aborted`, [calls[0].returned, calls[0].ended, calls[0].within, calls[0].times, calls[0].aborted].join(), 'true,true,true,1,0');
    }
    /* a slice is sent with 200, as the head says */
    for (const [offset, length] of [[1, 1], [65535, 65538], [BIG - 1, 1], [BIG, 0], [12345, 20000001]]) {
        const { status, body, announced } = await getFile({ offset, length, lines: TEXT });
        check(`under Bun, ${length} bytes from ${offset}`, `${status} ${announced === length && body.equals(content.subarray(offset, offset + length))}`, 'HTTP/1.1 200 OK true');
    }

    /* where Bun would not send the head as it is, false, and a stream is to send it: whether it was the file, its
     * Content-Disposition and the body */
    const kernel = async (lines, { ask, status, offset = 0, length = 13 } = {}) => {
        const { lines: head, body, calls } = await getFile({ file: small, offset, length, lines, status, after: (res, req, call) => call.returned || res.end('other') }, ask);
        return `${calls[0].returned} [${head.filter((line) => /^content-disposition:/i.test(line))}] ${body}`;
    };
    check('under Bun, a type to which Bun adds a Content-Disposition', await kernel('Content-Type: application/octet-stream\r\n'), 'false [] other');
    check('under Bun, that type with a Content-Disposition of the application', await kernel('Content-Type: application/octet-stream\r\nContent-Disposition: attachment\r\n'), 'true [Content-Disposition: attachment] Hello, World!');
    check('under Bun, a type in capitals, to which Bun adds one', await kernel('Content-Type: TEXT/PLAIN\r\n'), 'false [] other');
    check('under Bun, JSON', await kernel('Content-Type: application/json; charset=utf-8\r\n'), 'true [] Hello, World!');
    check('under Bun, a Range answered with 200, which Bun would apply', await kernel(TEXT, { ask: { headers: 'Range: bytes=0-4\r\n' } }), 'false [] other');
    check('under Bun, a Range answered with 206', await kernel(`${TEXT}Content-Range: bytes 7-11/13\r\n`, { ask: { headers: 'Range: bytes=7-11\r\n' }, status: '206 Partial Content', offset: 7, length: 5 }), 'true [] World');
    const head = await getFile({ file: small, length: 13, lines: TEXT }, { method: 'HEAD' });
    check('under Bun, HEAD', `${head.calls[0].returned} ${head.lines.find((line) => /^content-length:/i.test(line))} ${head.body.length}`, 'true content-length: 13 0');
    const unchanged = await getFile({ file: small, length: 13, lines: TEXT, status: '304 Not Modified' });
    check('under Bun, 304', `${unchanged.calls[0].returned} ${unchanged.status} ${unchanged.body.length}`, 'true HTTP/1.1 304 Not Modified 0');
    const closing = await getFile({ file: small, length: 13, lines: TEXT, close: true });
    check('under Bun, closeConnection', closing.lines.includes('Connection: close'), true);

    /* what is refused, with nothing written and no descriptor left open: counted once Bun has closed those of the files
     * it sent before, which it does on threads of its own */
    const refuse = async (what, f, expected, sent = 'other') => {
        let result;
        let left = 0;
        if (linux) await settled();
        const client = new Client(open()).send(request(route((res) => {
            const before = linux ? descriptors() : 0;
            result = errorOf(() => f(res));
            left = (linux ? descriptors() : 0) - before;
            res.end('other');
        })));
        const { body } = await client.response();
        client.socket.destroy();
        check(`under Bun, refused: ${what}`, `${result} ${body} ${left}`, `${expected} ${sent} 0`);
    };
    const send = (path, offset, length, status = '200 OK', lines = TEXT) => (res) => res.respondWithFile(status, lines, path, offset, length, false, () => {});
    await refuse('no such file', send(at('missing'), 0, 1), 'ENOENT');
    await refuse('a directory', send(path.dirname(small), 0, 1), 'EISDIR');
    await refuse('a path below a file', send(path.join(small, 'x'), 0, 1), 'ENOTDIR');
    await refuse('a device', send('/dev/null', 0, 0), 'EINVAL');
    if (spawnSync('mkfifo', [at('fifo')]).status === 0) await refuse('a FIFO', send(at('fifo'), 0, 1), 'EINVAL');
    fs.writeFileSync(at('secret'), 'x', { mode: 0 });
    if (!root) await refuse('a file that may not be read', send(at('secret'), 0, 1), 'EACCES');
    await refuse('more than the file has', send(small, 0, 14), 'RangeError');
    await refuse('an offset past its end', send(small, 14, 0), 'RangeError');
    await refuse('offset -1', send(small, -1, 1), 'RangeError');
    await refuse('a BigInt', send(small, 0n, 1), 'TypeError');
    await refuse('a path that is no string', send(5, 0, 1), 'TypeError');
    await refuse('a path with a null byte', send(small + '\0', 0, 1), 'TypeError');
    await refuse('no callback', (res) => res.respondWithFile('200 OK', TEXT, small, 0, 1, false), 'TypeError');
    await refuse('a status that is none', send(small, 0, 1, 'OK'), 'RangeError');
    await refuse('header lines without an end', send(small, 0, 1, '200 OK', 'X-A: b'), 'Error');
    await refuse('another receiver', (res) => res.respondWithFile.call({}, '200 OK', TEXT, small, 0, 1, false, () => {}), 'TypeError');
    await refuse('after tryEnd() of a part', (res) => {
        res.tryEnd('abc', 8);
        return send(small, 0, 1)(res);
    }, 'returned false', 'abcother');
    await refuse('a Transfer-Encoding of the application', (res) => send(small, 0, 1)(res.writeHeader('Transfer-Encoding', 'chunked')), 'returned false');

    /* Bun opens the path again when it sends the file: what is put there after the call is what goes */
    const changing = at('changing.txt');
    fs.writeFileSync(changing, 'Hello, World!');
    const replaced = await getFile({ file: changing, length: 13, lines: TEXT, after: () => {
        fs.writeFileSync(changing + '.new', 'Other things!');
        fs.renameSync(changing + '.new', changing);
    } });
    check('under Bun, a file put at the path after the call is the one sent', replaced.body.toString(), 'Other things!');

    /* a client that begins to read late gets all of it, and clients that leave leave no descriptor */
    const { url } = fileRoute({ lines: TEXT });
    const late = new Client(open());
    late.socket.pause();
    late.send(request(url));
    await sleep(500);
    late.socket.resume();
    check('under Bun, a client that reads after 500 ms', (await late.response()).body.equals(content), true);
    late.socket.destroy();
    if (linux) {
        const before = await settled();
        await Promise.all(Array.from({ length: 200 }, async () => {
            const client = new Client(open()).send(request(url));
            await until(() => client.length > 0);
            client.socket.destroy();
        }));
        check('under Bun, 200 clients that leave: descriptors left', await settled() - before, 0);
    }
}

/* The dates in heads, which may be a second apart: the bodies are random bytes */
function withoutDates(all) {
    const copy = Buffer.from(all);
    for (let i = copy.indexOf('\r\nDate: '); i >= 0; i = copy.indexOf('\r\nDate: ', i + 1)) copy.fill('-', i + 8, i + 37);
    return copy;
}

/* In the worker: one file after the other, until it is told to end */
function work({ file, length, how }) {
    const app = uWS.App();
    app.get('/', (res) => {
        res.respondWithFile('200 OK', undefined, file, 0, length, false, (sent) => parentPort.postMessage(sent));
        if (work.again) parentPort.postMessage('sending');
        work.again = true;
    });
    app.listen('127.0.0.1', 0, (token) => parentPort.postMessage(uWS.us_socket_local_port(token)));
    parentPort.on('message', () => {
        app.close();
        if (how === 'process.exit()') process.exit(0);
        parentPort.close();
    });
}

if (isMainThread) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-sendfile-'));
    const end = (code) => {
        fs.rmSync(dir, { recursive: true, force: true });
        process.exit(code);
    };
    setTimeout(() => {
        console.error('Test failed: not done within 4 minutes');
        end(1);
    }, 240000).unref();
    (async () => {
        try {
            const last = [];
            for (const secure of [false, true]) {
                const own = path.join(dir, String(secure));
                fs.mkdirSync(own);
                last.push(await main(secure, own));
                if (!last[0]) return end(failures ? 1 : 0);
            }
            await Promise.all(last.map((part) => part()));
        } catch (e) {
            failures++;
            console.error('Test failed:', e);
        }
        if (failures) console.error(`${failures} of ${failures + passes} sendfile tests failed`);
        else console.log(`All ${passes} sendfile tests passed`);
        end(failures ? 1 : 0);
    })();
} else {
    work(workerData);
}
