/* Forms with files over sockets, through uWS.readForm() and through express.multipart(): in pieces as a network makes them,
 * one after the other on a connection; cut off anywhere; into files that fail, and into one that takes nothing for a while;
 * to applications that answer late, refuse, throw, or have answered before the form came. What arrives has to be what was
 * sent, each request ends in one call, after one that failed no descriptor and no file is left, and no form has the process
 * keep more than a little of what nobody takes. Run with both engines: node uploads.js [uploads to cut off], bun uploads.js.
 * Under Node it runs a second time without the addon, as where that does not load. What the middleware makes of a form is
 * compared with multer by express/multipart.js. */
const isWithoutAddon = process.argv[3] === 'no-addon';
if (isWithoutAddon) process.dlopen = () => { throw new Error('no addon'); };
const uWS = require('../dist/index.js');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { spawnSync } = require('child_process');

const cuts = Number(process.argv[2] ?? 200);
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const below = (n) => Math.floor(Math.random() * n);
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const openFiles = () => (process.platform === 'linux' ? fs.readdirSync('/proc/self/fd').length : 0);
const ignored = path.join(folder, 'ignored');
fs.writeFileSync(ignored, '');

/* ---- the servers: /<how> ---- */

/* How each of the requests with a number of its own (the others have 0) came to its end: once, or it is listed here twice */
const ends = new Map();
const ended = (id, error) => {
    if (id !== '0') ends.set(id, [...(ends.get(id) ?? []), error ? `${error.code ?? error.message}${error.cause ? ` (${error.cause.code})` : ''}` : 'stored']);
};
let ids = 0;
const endOf = async (id) => {
    await until(() => ends.has(id));
    /* (whether there is another) */
    await sleep(20);
    return String(ends.get(id));
};
/* What applications wait for, until the test lets them go on. (For a file of the name "quick" it is not long) */
let holds = [];
let isHolding = true;
const held = (filename) => (filename === 'quick' ? sleep(5) : isHolding ? new Promise((resolve) => holds.push(resolve)) : undefined);
const letGo = () => {
    isHolding = false;
    for (const resolve of holds.splice(0)) resolve();
};
/* The bytes that a second reader of a request got */
let watched = 0;
/* The most files that came in one turn of the event loop */
let inTurn = 0;
let mostInTurn = 0;
const countTurn = () => {
    if (inTurn++ === 0) setImmediate(() => { inTurn = 0; });
    mostInTurn = Math.max(mostInTurn, inTurn);
};
/* What a function was called with: the length of the piece, and isLast */
let calls = [];
/* WeakRefs to what the callbacks of a request refer to */
let requests = [];
const lateErrors = [];
let refusals = 0;
let files = 0;

function raw(app) {
    app.get('/ping', (res) => res.end('pong'));
    /* called when the client has left */
    app.post('/late', (res, req) => {
        const contentType = req.getHeader('content-type');
        res.onAborted(() => setImmediate(() => uWS.readForm(res, contentType, {}, (error) => lateErrors.push(error?.code))));
    });
    app.post('/:how/:id', (res, req) => {
        const how = req.getParameter(0);
        const id = req.getParameter(1);
        const fields = {};
        const hashes = {};
        let isAnswered = false;
        requests.push(new WeakRef(fields));
        uWS.readForm(res, req.getHeader('content-type'), {
            limits: { limit: { fileSize: 1000 }, 'held-limit': { fileSize: 1000 }, calls: { fileSize: 10 }, fields: { fields: 1 }, files: { files: 1 }, value: { fieldSize: 3 }, parts: { parts: 2 } }[how],
            field(name, value) {
                if (how === 'throw-field') throw new Error('field');
                fields[name] = value;
            },
            file(file) {
                const where = path.join(folder, `raw-${files++}`);
                if (how === 'throw-file') throw new Error('file');
                if (how === 'throw-nothing') throw undefined;
                if (how === 'reject-file') return Promise.reject(new Error('file'));
                if (how === 'refused') return countTurn();
                if (how === 'early' && !isAnswered) res.cork(() => res.end(JSON.stringify({ error: 'early' })));
                isAnswered = true;
                if (how.startsWith('held')) return () => held(file.filename);
                if (how === 'calls') return (piece, isLast) => { calls.push(isLast ? 'last' : piece.length); };
                if (how === 'throw-piece' && file.name === 'file1') return (piece, isLast) => {
                    calls.push(isLast ? 'last' : piece.length);
                    throw new Error('piece');
                };
                if (how === 'skip') return undefined;
                if (how === 'missing') return path.join(folder, 'missing', 'file');
                if (how === 'null-byte') return `${where}\0`;
                if (how === 'fifo') return path.join(folder, 'fifo');
                if (how === 'later') return sleep(20).then(() => where);
                if (how !== 'pieces' && how !== 'reject-piece' && (how !== 'cut' || id % 2 === 0)) return where;
                /* one at a time, whatever comes meanwhile */
                const hash = crypto.createHash('sha256');
                let isBusy = false;
                return async (piece, isLast) => {
                    if (isBusy) throw new Error('called before the last call was done');
                    isBusy = true;
                    hash.update(piece);
                    await sleep(below(2));
                    isBusy = false;
                    if (how === 'reject-piece') throw new Error('piece');
                    if (isLast) hashes[file.name] = hash.digest('hex');
                };
            },
        }, (error, files) => {
            ended(id, error);
            if (error?.code === 'ABORTED' || how === 'early') return;
            for (const file of files ?? []) if (file.path !== undefined && how !== 'fifo') hashes[file.name] = sha(fs.readFileSync(file.path));
            const answer = { error: error ? error.code ?? error.message : null, field: error?.field, left: stored().length, fields, files: (files ?? []).map((file) => [file.name, file.filename, file.type, file.size, hashes[file.name]]) };
            res.cork(() => res.end(JSON.stringify(answer)));
        });
    });
}

function express(app) {
    const { multipart } = uWS;
    const name = (req, file, callback) => callback(null, `express-${files++}`);
    const diskStorage = (options) => multipart.diskStorage({ destination: (req, file, callback) => callback(null, folder), filename: name, ...options });
    const disk = diskStorage();
    /* an engine that takes the next piece of a file when it is done with the last, and one that calls back for all files at
     * the end */
    const readsWith = (wait) => ({
        _handleFile(req, file, callback) {
            (async () => {
                await wait(file.originalname);
                const hash = crypto.createHash('sha256');
                let size = 0;
                for await (const piece of file.stream) {
                    hash.update(piece);
                    size += piece.length;
                    await wait(file.originalname);
                }
                return { size, hash: hash.digest('hex') };
            })().then((info) => callback(null, info), (error) => {
                calls.push(error.message);
                callback(error);
            });
        },
        _removeFile: (req, file, callback) => callback(null),
    });
    const atTheEnd = {
        _handleFile(req, file, callback) {
            file.stream.resume().on('end', () => holds.push(() => callback(null, { size: 1, hash: '' })));
        },
        _removeFile: (req, file, callback) => callback(null),
    };
    /* what takes the first file refuses it, and takes a little longer for that than for the others */
    const later = (file, callback, answer) => {
        if (file.fieldname === 'file0') setTimeout(() => {
            refusals++;
            callback(new Error('refused'));
        }, 5);
        else setImmediate(callback, null, answer);
    };
    const uploads = {
        disk: multipart({ storage: disk }),
        memory: multipart(),
        limit: multipart({ storage: disk, limits: { fileSize: 1000 } }),
        fifo: multipart({ storage: diskStorage({ filename: (req, file, callback) => callback(null, 'fifo') }) }),
        'null-byte': multipart({ storage: diskStorage({ filename: (req, file, callback) => callback(null, `${file.originalname}\0`) }) }),
        'late-memory': multipart({ fileFilter: (req, file, callback) => setTimeout(callback, 10, null, true) }),
        'late-disk': multipart({ storage: diskStorage({ destination: (req, file, callback) => setTimeout(callback, 5, null, folder), filename: (req, file, callback) => setTimeout(name, 5, req, file, callback) }) }),
        'late-engine': multipart({ storage: readsWith(() => sleep(1)) }),
        'refused-filter': multipart({ storage: disk, fileFilter: (req, file, callback) => later(file, callback, true) }),
        'refused-destination': multipart({ storage: diskStorage({ destination: (req, file, callback) => later(file, callback, folder) }) }),
        'refused-filename': multipart({ storage: diskStorage({ filename: (req, file, callback) => later(file, callback, `express-${files++}`) }) }),
        'refused-engine': multipart({ storage: { _handleFile: (req, file, callback) => (file.fieldname === 'file0' ? later(file, callback) : disk._handleFile(req, file, callback)), _removeFile: (req, file, callback) => disk._removeFile(req, file, callback) } }),
        refused: multipart({ fileFilter: (req, file, callback) => callback(null, countTurn()) }),
        throw: multipart({ storage: diskStorage({ destination: (req, file, callback) => {
            if (file.fieldname === 'file1') throw new Error('destination');
            callback(null, folder);
        } }) }),
        early: multipart({ storage: disk, fileFilter: (req, file, callback) => {
            if (!req.res.headersSent) req.res.json({ error: 'early' });
            callback(null, true);
        } }),
        held: multipart({ storage: readsWith(held) }),
        'at-the-end': multipart({ storage: atTheEnd }),
    };
    uploads.later = uploads.cut = uploads['early-handler'] = uploads.awaiting = uploads.timed = uploads.disk;
    uploads['cut-memory'] = uploads.watched = uploads.memory;
    app.get('/ping', (req, res) => res.end('pong'));
    app.post('/:how/:id', (req, res, next) => {
        requests.push(new WeakRef(req));
        if (req.params.how === 'early-handler') res.json({ error: 'early' });
        const { how } = req.params;
        /* behind something that goes on in a promise, as a rate limiter does; then with a second reader of the request, or a
         * timeout for it, while the form is still on its way */
        if (how === 'awaiting' || how === 'watched' || how === 'timed') Promise.resolve().then(next);
        else if (how === 'later') setTimeout(next, 20);
        else next();
        if (how === 'watched') setTimeout(() => req.on('data', (piece) => (watched += piece.length)), 2);
        if (how === 'timed') setTimeout(() => req.setTimeout(60000), 2);
    }, (req, res, next) => uploads[req.params.how].any()(req, res, next), (req, res) => {
        ended(req.params.id, null);
        if (res.headersSent) return;
        /* (way: whether the request was made a stream, where the layer tells) */
        res.json({ error: null, way: String(req._streaming), fields: req.body, files: req.files.map((file) => [file.fieldname, file.originalname, file.mimetype, file.size, file.hash ?? sha(file.buffer ?? (req.params.how === 'fifo' ? '' : fs.readFileSync(file.path)))]) });
    }, (error, req, res, next) => {
        ended(req.params.id, error);
        if (!res.headersSent) res.json({ error: error.code ?? error.message, field: error.field, left: stored().length, fields: req.body, files: [] });
    });
}

/* ---- the client ---- */

const field = (name, value) => `--bound\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
const fileHead = (name, filename) => `--bound\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`;

function formOf(sizes) {
    const parts = [field('title', 'café')];
    const expected = [];
    sizes.forEach((size, i) => {
        const content = crypto.randomBytes(size);
        parts.push(fileHead(`file${i}`, `${i}.png`), content, '\r\n');
        expected.push([`file${i}`, `${i}.png`, 'image/png', size, sha(content)]);
    });
    parts.push(field('last', 'x'), '--bound--\r\n');
    return { body: Buffer.concat(parts.map((part) => Buffer.from(part))), expected };
}

/* Without a length the body is to be chunked */
const headOf = (target, length) => `POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=bound\r\n${length === undefined ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`}\r\n\r\n`;

/* In chunks of up to 30000 bytes: the server has several in one read */
function chunked(body) {
    const chunks = [];
    for (let at = 0; at < body.length;) {
        const chunk = body.subarray(at, at + 1 + below(30000));
        chunks.push(`${chunk.length.toString(16)}\r\n`, chunk, '\r\n');
        at += chunk.length;
    }
    return Buffer.concat([...chunks, '0\r\n\r\n'].map((part) => Buffer.from(part)));
}

async function connect(port) {
    const socket = net.connect(port, '127.0.0.1').setNoDelay(true);
    socket.on('error', () => {});
    await once(socket, 'connect');
    return socket;
}

/* Sends a body in pieces of up to `size` bytes, with a pause after some of them */
async function sendPieces(socket, bytes, size) {
    for (let at = 0; at < bytes.length && !socket.destroyed;) {
        const end = Math.min(bytes.length, at + 1 + below(size));
        if (!socket.write(bytes.subarray(at, end))) await Promise.race([once(socket, 'drain'), once(socket, 'close')]);
        if (below(3) === 0) await sleep(below(2));
        at = end;
    }
}

async function answerOf(socket) {
    let text = '';
    while (!text.includes('\r\n\r\n') || text.length - text.indexOf('\r\n\r\n') - 4 < Number(/content-length: (\d+)/i.exec(text)[1])) {
        const [piece] = await once(socket, 'data');
        text += piece.toString('latin1');
    }
    return JSON.parse(Buffer.from(text.slice(text.indexOf('\r\n\r\n') + 4), 'latin1').toString());
}

async function post(socket, target, body, size = 100000, isChunked = false) {
    const answer = answerOf(socket);
    socket.write(headOf(target, isChunked ? undefined : body.length));
    await sendPieces(socket, isChunked ? chunked(body) : body, size);
    return answer;
}

const ping = async (port) => {
    const socket = await connect(port);
    const start = performance.now();
    socket.write('GET /ping HTTP/1.1\r\nHost: x\r\n\r\n');
    await once(socket, 'data');
    socket.destroy();
    return performance.now() - start;
};

const isBun = process.versions.bun !== undefined;
if (!isBun) require('v8').setFlagsFromString('--expose-gc');
const collect = isBun ? () => Bun.gc(true) : require('vm').runInNewContext('gc');

/* what is in the folder, apart from what the tests put there */
const stored = () => fs.readdirSync(folder).filter((name) => name !== 'ignored' && name !== 'fifo');
const removeStored = () => stored().forEach((name) => fs.unlinkSync(path.join(folder, name)));

/* Waits for something to become true, for 10 seconds at most */
async function until(isTrue) {
    for (let i = 0; i < 1000 && !isTrue(); i++) await sleep(10);
}

/* ---- the tests ---- */

async function whole(api, port, ways) {
    const socket = await connect(port);
    for (const how of ways) {
        const wrong = [];
        for (const sizes of [[0], [1], [100, 0, 300], [70000], [100000], [700000, 100], [3000000]]) for (const isChunked of [false, true]) {
            const { body, expected } = formOf(sizes);
            const answer = await post(socket, `/${how}/0`, body, how === 'pieces' ? 300000 : pickSize(body.length), isChunked);
            const isRight = answer.error === null && answer.fields.title === 'café' && answer.fields.last === 'x' && JSON.stringify(answer.files) === JSON.stringify(how === 'skip' ? [] : expected);
            if (!isRight) wrong.push({ sizes, isChunked, answer });
        }
        check(`${api}, ${how}: files of 0 bytes to 3 MB in pieces, on one connection`, JSON.stringify(wrong), '[]');
        removeStored();
    }
    socket.destroy();
}

const pickSize = (length) => [length, 65536, 3000][length > 100000 ? below(2) : below(3)];

async function failing(api, port, ways) {
    const socket = await connect(port);
    for (const [how, code] of Object.entries(ways)) {
        const { body } = formOf([500, 200000]);
        const answer = await post(socket, `/${how}/0`, body);
        check(`${api}, ${how}: the error, and nothing left on the disk`, `${answer.error}, ${answer.left}`, `${code}, 0`);
        removeStored();
    }
    const cut = formOf([500, 200000]).body.subarray(0, 100000);
    const how = api === 'readForm' ? 'disk' : 'limit';
    const answer = await post(socket, `/disk/0`, cut);
    check(`${api}: a form without an end, and nothing left on the disk`, `${answer.error}, ${answer.left}`, `${api === 'readForm' ? 'MALFORMED_FORM' : 'Unexpected end of form'}, 0`);
    const after = await post(socket, `/${how}/0`, formOf([500]).body);
    check(`${api}: the connection goes on after all of these`, after.error, null);
    removeStored();
    socket.destroy();
}

async function cutOff(api, port) {
    const first = ids + 1;
    ids += cuts;
    await ping(port);
    await sleep(50);
    const before = openFiles();
    const uploads = [];
    for (let i = 0; i < cuts; i++) {
        uploads.push((async () => {
            const { body } = formOf([below(2000), below(i % 10 === 0 ? 3000000 : 200000)]);
            const socket = await connect(port);
            socket.write(headOf(`/cut/${first + i}`, body.length));
            await sendPieces(socket, body.subarray(0, below(body.length)), 60000);
            await sleep(below(3));
            socket.destroy();
        })());
        if (uploads.length % 20 === 0) await Promise.all(uploads);
    }
    await Promise.all(uploads);
    const wrong = () => uploads.filter((_, i) => ends.get(String(first + i))?.length !== 1).length;
    await until(() => wrong() === 0 && stored().length === 0 && openFiles() <= before);
    check(`${api}: ${cuts} uploads that are cut off end in one call each`, wrong(), 0);
    check(`${api}: they leave no file`, stored().length, 0);
    check(`${api}: they leave no descriptor`, Math.max(0, openFiles() - before), 0);
    removeStored();
}

/* Forms of up to 64 kB whose body comes after the middleware was called (behind a promise, or after the head) are waited for
 * and read whole, without a stream of the request, unless somebody else reads it or the form is longer */
async function awaited(port) {
    const socket = await connect(port);
    const ways = [];
    const wrong = [];
    for (const [how, size] of [['awaiting', 300], ['awaiting', 30000], ['disk', 300], ['disk', 30000], ['awaiting', 100000], ['watched', 30000], ['timed', 30000]]) {
        const { body, expected } = formOf([size]);
        const answer = answerOf(socket);
        socket.write(headOf(`/${how}/0`, body.length));
        await sleep(5);
        socket.write(body.subarray(0, 200));
        await sleep(5);
        socket.write(body.subarray(200));
        const { error, way, fields, files } = await answer;
        ways.push(way);
        if (error !== null || fields.title !== 'café' || fields.last !== 'x' || JSON.stringify(files) !== JSON.stringify(expected)) wrong.push({ how, size, error, fields, files });
        removeStored();
    }
    socket.destroy();
    check('multipart: forms that come in pieces after the middleware was called are read', JSON.stringify(wrong), '[]');
    /* (the layer on node:http has the stream of node:http) */
    if (!isWithoutAddon) check('multipart: those of up to 64 kB without a stream, unless somebody else reads the request', ways.join(), 'unmade,unmade,unmade,unmade,true,true,unmade');
    check('multipart: the second reader of a request got its form', watched > 30000, true);

    const first = ids + 1;
    ids += 40;
    const before = openFiles();
    const uploads = [];
    for (let i = 0; i < 40; i++) {
        uploads.push((async () => {
            const { body } = formOf([below(2000), below(20000)]);
            const cut = await connect(port);
            cut.write(headOf(`/${i % 2 === 0 ? 'awaiting' : 'watched'}/${first + i}`, body.length));
            await sleep(below(3));
            cut.write(body.subarray(0, below(body.length)));
            await sleep(below(5));
            cut.destroy();
        })());
    }
    await Promise.all(uploads);
    const ending = () => uploads.map((_, i) => String(ends.get(String(first + i))));
    await until(() => ending().every((end) => end !== 'undefined') && stored().length === 0 && openFiles() <= before);
    await sleep(20);
    check('multipart: 40 of them that are cut off end once each, as a client that left', [...new Set(ending())].join(), 'Request aborted');
    check('multipart: they leave no file and no descriptor', `${stored().length}, ${Math.max(0, openFiles() - before)}`, '0, 0');
}

async function late(port) {
    const socket = await connect(port);
    socket.write(headOf('/late', 1000));
    await sleep(50);
    socket.destroy();
    await until(() => lateErrors.length > 0);
    await sleep(20);
    check('readForm: called when the client has left', lateErrors.join(), 'ABORTED');
}

/* What a request leaves in memory: its objects can be collected, after one that ended well and after one cut off */
async function forgetting(api, port) {
    requests = [];
    const { body } = formOf([100, 300000]);
    for (let i = 0; i < 40; i++) {
        const socket = await connect(port);
        if (i % 2 === 0) {
            await post(socket, '/disk/0', body);
        } else {
            socket.write(headOf(`/cut/${++ids}`, body.length));
            await sendPieces(socket, body.subarray(0, 200000), 100000);
        }
        socket.destroy();
    }
    await until(() => stored().length === 40);
    /* (Bun has those that were cut off for some seconds more, whatever was done with them) */
    let left;
    for (let i = 0; i < (isBun ? 20 : 5); i++) {
        collect();
        await sleep(isBun ? 500 : 20);
        left = requests.filter((request) => request.deref() !== undefined).length;
        if (left <= 2) break;
    }
    /* (the last one may still be known somewhere) */
    check(`${api}: no request stays in memory (${left} of ${requests.length})`, left <= 2, true);
    removeStored();
}

/* A file that takes nothing for a while, as a disk that is slow: a FIFO nobody reads. The upload is held back, and others are
 * served meanwhile */
async function slow(api, port) {
    const fifo = path.join(folder, 'fifo');
    if (process.platform === 'win32' || spawnSync('mkfifo', [fifo]).status !== 0) return;
    const { body, expected } = formOf([3000000]);
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const socket = await connect(port);
    const answer = post(socket, '/fifo/0', body, body.length);
    await sleep(100);
    const times = [];
    for (let i = 0; i < 20; i++) times.push(await ping(port));
    check(`${api}: a file that takes nothing stops nobody else`, times.sort((a, b) => a - b)[10] < 50, true);
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(65536);
    for (let left = 3000000; left > 0;) {
        let count = 0;
        try {
            count = fs.readSync(reader, buffer);
        } catch (error) {
            if (error.code !== 'EAGAIN') throw error;
        }
        hash.update(buffer.subarray(0, count));
        left -= count;
        if (count === 0) await sleep(1);
    }
    fs.closeSync(reader);
    const { error } = await answer;
    check(`${api}: and gets all of it in the end`, `${error} ${hash.digest('hex')}`, `null ${expected[0][4]}`);
    fs.unlinkSync(fifo);
    socket.destroy();
}

/* The application refuses a file after all of it came, and the beginning of another one that it takes. The form is answered,
 * and neither that nor one whose client leaves then has anything left */
async function refusing(port) {
    for (const where of ['filter', 'destination', 'filename', 'engine']) {
        for (const [size, isCut] of [[100000, false], [2000000, false], [100000, true]]) {
            const id = ++ids;
            const { body } = formOf([70000, size]);
            const socket = await connect(port);
            const answer = answerOf(socket);
            const before = refusals;
            socket.write(headOf(`/refused-${where}/${id}`, body.length));
            socket.write(body.subarray(0, 72000));
            await until(() => refusals > before);
            await sleep(20);
            if (isCut) socket.destroy();
            else socket.write(body.subarray(72000));
            const left = isCut ? await endOf(String(id)) : (await Promise.race([answer, sleep(2000)]))?.error;
            await until(() => stored().length === 0);
            check(`multipart: a file that is refused late (${where}), in front of one of ${size} bytes${isCut ? ' that does not come' : ''}`, `${left}, ${stored().length}`, 'refused, 0');
            socket.destroy();
        }
    }
    removeStored();
}

/* An application that throws when it is asked for a file fails the form, whether that came whole with its head or in pieces.
 * Nothing is uncaught, which would end the process */
async function asked(port) {
    const uncaught = [];
    const note = (error) => uncaught.push(error.message);
    process.on('uncaughtException', note);
    for (const sizes of [[10, 10], [70000, 100000]]) {
        const { body } = formOf(sizes);
        const socket = await connect(port);
        const answer = answerOf(socket);
        socket.write(Buffer.concat([Buffer.from(headOf('/throw/0', body.length)), body.subarray(0, 50000)]));
        for (let at = 50000; at < body.length; at += 21000) {
            await sleep(10);
            socket.write(body.subarray(at, at + 21000));
        }
        const left = (await Promise.race([answer, sleep(2000)]))?.error;
        check(`multipart: a storage that throws, for a form of ${body.length} bytes`, `${left}, ${stored().length}, ${uncaught}`, 'destination, 0, ');
        socket.destroy();
    }
    process.off('uncaughtException', note);
    await until(() => stored().length === 0);
    removeStored();
}

/* The client leaves when the whole form has come, while a function still has a file of it: that is told, and what else was
 * wrong as its cause */
async function leaving(port) {
    for (const [how, sizes, cut, outcome] of [['held', [10], 0, 'ABORTED'], ['held-limit', [10, 2000], 0, 'ABORTED (LIMIT_FILE_SIZE)'], ['held', [10], 3, 'ABORTED (MALFORMED_FORM)']]) {
        const id = String(++ids);
        const { body } = formOf(sizes);
        const socket = await connect(port);
        isHolding = true;
        socket.write(headOf(`/${how}/${id}`, body.length - cut));
        socket.write(body.subarray(0, body.length - cut));
        await until(() => holds.length > 0);
        await sleep(20);
        socket.destroy();
        await sleep(50);
        letGo();
        check(`readForm: a client that leaves behind its form is told of: ${outcome}`, await endOf(id), outcome);
    }
}

/* A function that throws is not called again, and the other files are gone when the form is over */
async function throwing(port) {
    const socket = await connect(port);
    const wrong = [];
    for (let i = 0; i < 20; i++) {
        calls = [];
        const { error, left } = await post(socket, '/throw-piece/0', formOf([400000, 3]).body, 500000);
        if (error !== 'piece' || left !== 0 || calls.length !== 1) wrong.push({ error, left, calls });
    }
    check('readForm: a function that throws is not called again, and no file is left then', JSON.stringify(wrong), '[]');
    socket.destroy();
}

/* The last call says that a function has all of the file: there is none for one that was cut off */
async function lastCalls(port) {
    const socket = await connect(port);
    const { body } = formOf([200]);
    for (const at of [body.length, 300]) {
        calls = [];
        const answer = answerOf(socket);
        socket.write(headOf('/calls/0', body.length));
        socket.write(body.subarray(0, at));
        await sleep(20);
        socket.write(body.subarray(at));
        check(`readForm: the calls for a file that is too large, its end in ${at === 300 ? 'another' : 'the same'} packet`, `${(await answer).error}: ${calls}`, 'LIMIT_FILE_SIZE: 11');
    }
    calls = [];
    await post(socket, '/calls/0', formOf([10]).body, 1000000);
    check('readForm: the calls for one that is not', String(calls), '10,last');
    socket.destroy();
}

/* Sends 40 MB of a form: how much of it goes out before nothing moves any more */
async function sendUntilHeld(port, target, front, block) {
    const socket = await connect(port);
    let out = 0;
    isHolding = true;
    socket.write(headOf(target, 1e9) + front);
    for (let i = 0; i < 4e7 / block.length; i++) socket.write(block, () => { out += block.length; });
    for (let before = -1; out !== before;) {
        before = out;
        await sleep(300);
    }
    return [out, socket];
}

const tinyFile = `${fileHead('f', 'a')}x\r\n`;

/* What nobody takes for a while waits with the client: one large file behind a small one, many files for a disk that takes
 * nothing, and many small ones */
async function holding(api, port) {
    const id = String(++ids);
    const [out, socket] = await sendUntilHeld(port, `/held/${id}`, `${fileHead('f', 'quick')}x\r\n${fileHead('f', 'large')}`, Buffer.alloc(1e6, 'y'));
    check(`${api}: a large file behind a small one waits for who takes it (${(out / 1e6).toFixed(0)} of 40 MB were sent)`, out < 2e7, true);
    socket.destroy();
    letGo();
    check(`${api}: and ends with its client`, await endOf(id), api === 'readForm' ? 'ABORTED' : 'Request aborted');

    isHolding = true;
    const small = await connect(port);
    const answer = answerOf(small);
    const body = Buffer.from(`${tinyFile.repeat(5000)}--bound--\r\n`);
    small.write(headOf('/held/0', body.length));
    small.write(body);
    await until(() => holds.length > 0);
    await sleep(300);
    check(`${api}: so do small ones when they are many (${holds.length} of 5000 came)`, holds.length <= 1100, true);
    letGo();
    check(`${api}: and all of them come in the end`, (await answer).files.length, 5000);
    mostInTurn = 0;
    const { error } = await post(small, '/refused/0', body, body.length);
    check(`${api}: files that nobody wants let others have their turn (after ${mostInTurn} of 5000)`, `${error} ${mostInTurn <= 100}`, 'null true');
    small.destroy();

    const fifo = path.join(folder, 'fifo');
    if (process.platform === 'win32' || spawnSync('mkfifo', [fifo]).status !== 0) return;
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const file = String(++ids);
    const [written, slow] = await sendUntilHeld(port, `/fifo/${file}`, '', Buffer.concat([fileHead('f', 'a'), Buffer.alloc(400000, 'y'), '\r\n'].map((part) => Buffer.from(part))));
    check(`${api}: files that the disk does not take wait, too (${(written / 1e6).toFixed(0)} of 40 MB were sent)`, written < 2e7, true);
    slow.destroy();
    const buffer = Buffer.alloc(65536);
    await until(() => {
        try {
            while (fs.readSync(reader, buffer) > 0);
        } catch { /* nothing is there */ }
        return ends.has(file);
    });
    check(`${api}: and end with their client`, await endOf(file), api === 'readForm' ? 'ABORTED' : 'Request aborted');
    fs.closeSync(reader);
    removeStored();
}

/* An answer before the form has come. Node.js reads the rest and Bun does not (of a larger one): either way there is one
 * end, also when the client leaves, and nothing is left of a form that failed */
async function early(api, port, ways) {
    for (const how of ways) for (const isCut of [false, true]) {
        const id = String(++ids);
        const { body } = formOf([2000000]);
        const socket = await connect(port);
        const answer = answerOf(socket);
        socket.write(headOf(`/${how}/${id}`, body.length));
        socket.write(body.subarray(0, 100000));
        const { error } = await answer;
        await sleep(20);
        if (isCut) socket.destroy();
        else socket.write(body.subarray(100000));
        const outcome = await endOf(id);
        const isRight = outcome === 'stored' ? !isCut && stored().length === 1 : (isCut || isBun) && /^(ABORTED|Request aborted)$/.test(outcome) && stored().length === 0;
        check(`${api}, ${how}: answered before the form came, ${isCut ? 'and the client leaves' : 'which then comes'}`, `${error} ${outcome} ${isRight}`, `early ${outcome} true`);
        socket.destroy();
        removeStored();
    }
}

/* Storage engines: one that asks for file.stream when the client has left gets an error, and one that has many files at a
 * time does not wait longer for each of them */
async function engines(port) {
    isHolding = true;
    calls = [];
    const id = String(++ids);
    const { body } = formOf([300000]);
    const socket = await connect(port);
    socket.write(headOf(`/held/${id}`, body.length));
    /* (no more than is kept for an engine: who holds the body back does not see a client leave) */
    socket.write(body.subarray(0, 30000));
    await until(() => holds.length > 0);
    socket.destroy();
    await endOf(id);
    letGo();
    await until(() => calls.length > 0);
    check('multipart: an engine that reads a file when the client has left', `${ends.get(id)}, ${calls}`, 'Request aborted, Request aborted');

    const count = 40000;
    const other = await connect(port);
    const answer = answerOf(other);
    const form = Buffer.from(`${tinyFile.repeat(count)}--bound--\r\n`);
    other.write(headOf('/at-the-end/0', form.length));
    other.write(form);
    await until(() => holds.length === count);
    const start = process.cpuUsage();
    for (const callback of holds.splice(0)) callback();
    const time = process.cpuUsage(start).user / 1000;
    check(`multipart: an engine that is done with ${count} files at the end (${time.toFixed(0)} ms of CPU time)`, time < 1000, true);
    check('multipart: and all of them are there', (await answer).files.length, count);
    other.destroy();
}

/* The addon has the bytes of a file that is kept in memory until it is whole, and V8 does not know how many: those of one
 * that was cut off go at once, not with a garbage collection that may be far */
async function cutOffInMemory(port) {
    const part = Buffer.concat([Buffer.from(fileHead('f', 'a')), crypto.randomBytes(9000000)]);
    collect();
    const before = process.memoryUsage().rss;
    for (let i = 0; i < 20; i++) {
        const id = String(++ids);
        const socket = await connect(port);
        socket.write(headOf(`/cut-memory/${id}`, 1e7));
        await new Promise((resolve) => socket.write(part, resolve));
        await sleep(5);
        socket.destroy();
        await until(() => ends.has(id));
    }
    const more = (process.memoryUsage().rss - before) / 1e6;
    check(`multipart: nothing is left of 20 uploads of 9 MB into memory that were cut off (${more.toFixed(0)} MB more)`, more < 60, true);
}

(async () => {
    if (!isWithoutAddon) await readForm();
    const expressPort = await new Promise((resolve) => {
        const app = uWS();
        express(app);
        const server = app.listen(0, () => resolve(server.address().port));
    });
    await whole('multipart', expressPort, ['disk', 'memory', 'later', 'late-disk', 'late-memory', 'late-engine', 'awaiting', 'watched', 'timed']);
    await awaited(expressPort);
    await failing('multipart', expressPort, { limit: 'LIMIT_FILE_SIZE', 'null-byte': 'ERR_INVALID_ARG_VALUE' });
    await refusing(expressPort);
    await asked(expressPort);
    await engines(expressPort);
    await early('multipart', expressPort, ['early', 'early-handler']);
    await holding('multipart', expressPort);
    await slow('multipart', expressPort);
    await cutOff('multipart', expressPort);
    await forgetting('multipart', expressPort);
    if (!isBun && !isWithoutAddon) {
        await cutOffInMemory(expressPort);
        failures += spawnSync(process.execPath, ['--no-warnings', __filename, cuts, 'no-addon'], { stdio: 'inherit' }).status;
    }
    console.log(failures === 0 ? 'All tests passed' : `${failures} tests failed`);
    process.exit(failures === 0 ? 0 : 1);
})();

async function readForm() {
    const port = await new Promise((resolve) => {
        const app = uWS.App();
        raw(app);
        app.listen(0, (token) => resolve(uWS.us_socket_local_port(token)));
    });
    await whole('readForm', port, ['disk', 'pieces', 'later', 'skip']);
    await failing('readForm', port, { limit: 'LIMIT_FILE_SIZE', fields: 'LIMIT_FIELD_COUNT', files: 'LIMIT_FILE_COUNT', value: 'LIMIT_FIELD_VALUE', parts: 'LIMIT_PART_COUNT', missing: 'ENOENT',
        'null-byte': 'ERR_INVALID_ARG_VALUE', 'throw-field': 'field', 'throw-file': 'file', 'throw-nothing': 'The form was refused without an error', 'reject-file': 'file', 'reject-piece': 'piece' });
    await late(port);
    await leaving(port);
    await throwing(port);
    await lastCalls(port);
    await early('readForm', port, ['early']);
    await holding('readForm', port);
    await slow('readForm', port);
    await cutOff('readForm', port);
    await forgetting('readForm', port);
}

setTimeout(() => {
    console.error('Test failed: it took too long');
    process.exit(1);
}, 240000).unref();
