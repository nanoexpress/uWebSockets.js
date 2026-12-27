/* express.multipart() beside multer, on generated forms: the same application gets the same body in the same pieces from
 * both, and everything it can see has to be the same: req.body, req.file and req.files with the order and the prototypes of
 * their objects, the bytes stored, the error and its properties, the calls of fileFilter, destination, filename and of a
 * storage engine with their arguments, and what is left in the folder. The pieces come one after the other, each when
 * the application is done with the last, or all at once.
 *
 *   node tests/express/multipart.js [forms] [seed] [reader ...]
 *
 * Readers: "js" reads the form in JavaScript from a stream, "js-whole" a body that came whole; "native" and "native-whole"
 * are the same two in the addon (from dist/, see `make`), and "socket" and "socket-chunked" are a request to a server of the
 * uWS layer (for multer, too): chunked, the addon has what comes after the first pieces from the socket; with its length in
 * the head, a form of up to 64 kB is waited for and read whole, so multer gets that one in one piece. Without any, all that
 * this runtime has. A form that differs is printed with the seed that makes it: pass that one and a count of 1.
 * With CUTS=all in the environment a form of up to 450 bytes comes in two pieces, cut at each of its positions in turn, and
 * the longer ones are left out.
 *
 * Before them come names that nest deep and have far indices: the same, too, until they take a multiple of their length; and
 * forms that end early.
 *
 * multer comes from tests/express/node_modules (npm install --prefix tests/express). */
'use strict';

/* With one thread a job of ours is done when all before it are, see Request */
process.env.UV_THREADPOOL_SIZE = '1';

const assert = require('node:assert');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const net = require('node:net');
const { Readable } = require('node:stream');
const multer = require('./node_modules/multer');
const { setSeed, below, chance, pick, BOUNDARIES, NAMES, form, contentTypeOf, split } = require('./multipart-forms');

const count = Number(process.argv[2] ?? 3000);
const firstSeed = Number(process.argv[3] ?? 1);
const chosen = process.argv.slice(4);
const cutsAll = process.env.CUTS === 'all';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'multipart-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

/* ---- random applications ---- */

const near = (values) => (chance(0.1) ? pick([Infinity, null, undefined]) : pick(values));

function limitsOf() {
    if (chance(0.4)) return undefined;
    const limits = {};
    if (chance(0.2)) limits.fieldNameSize = near([0, 1, 3, 4, 10, 1000]);
    if (chance(0.3)) limits.fieldSize = near([0, 1, 2, 5, 9, 40, 1000]);
    if (chance(0.2)) limits.fields = near([0, 1, 2, 3, 10]);
    if (chance(0.3)) limits.fileSize = near([0, 1, 2, 5, 9, 40, 1000, 100000]);
    if (chance(0.2)) limits.files = near([0, 1, 2, 3, 10]);
    if (chance(0.2)) limits.parts = near([0, 1, 2, 3, 4, 10]);
    if (chance(0.05)) limits.headerPairs = near([1, 2]);
    if (chance(0.1)) limits.fieldNestingDepth = near([0, 1, 2]);
    if (chance(0.1)) limits.fieldArrayIndexLimit = near([0, 1, 6]);
    if (chance(0.01)) limits.fields = pick([1.5, -1, '3', NaN]);
    return limits;
}

/* When an application calls back: at once, or later */
const DELAYS = [(call) => call(), (call) => process.nextTick(call), (call) => setImmediate(call), (call) => Promise.resolve().then(call)];

/* An application that throws while the form is parsed fails it: since pipe() catches that, in Node 24. (Elsewhere, and where
 * the application has called back later, nobody does) */
const isCaught = /\btry\b/.test(String(Readable.prototype.pipe));

/* What an application does, as data: both implementations get the same */
function application() {
    const way = below(10);
    const limits = limitsOf();
    return {
        throwing: isCaught && chance(0.06) ? { in: pick(['filter', 'destination', 'filename', 'engine']), after: below(3) } : undefined,
        limits,
        limitsFunction: limits !== undefined && chance(0.1),
        preservePath: pick([undefined, undefined, true, false]),
        defParamCharset: chance(0.7) ? undefined : pick(['latin1', 'utf8', 'utf8', 'UTF-8', 'utf16le', 'base64', 'bogus']),
        defCharset: chance(0.9) ? undefined : pick(['latin1', 'utf8', 'UTF-16LE', 'bogus', '']),
        fileHwm: chance(0.9) ? undefined : pick([1, 10, 1000]),
        highWaterMark: chance(0.95) ? undefined : pick([1, 100]),
        storage: way < 4 ? 'memory' : way < 6 ? 'dest' : way < 8 ? 'disk' : 'engine',
        destinationDelay: pick(DELAYS),
        filenameDelay: pick(DELAYS),
        failingDestination: chance(0.02),
        missingFolder: chance(0.02),
        failingFilename: chance(0.02),
        failingEngine: chance(0.03),
        failingRemoval: chance(0.1),
        streamHandler: chance(0.06),
        destroyedAfter: chance(0.6) ? undefined : below(1000),
        filter: chance(0.5) ? undefined : { delay: pick(DELAYS), answers: Array.from({ length: 4 }, () => pick(['yes', 'yes', 'yes', 'no', 'error', 'string', 'no-yes', 'error-yes', 'yes-error'].slice(0, chance(0.8) ? 4 : 9))) },
        method: pick([
            (m) => m.any(), (m) => m.any(), (m) => m.any(), (m) => m.single('f'), (m) => m.single('a[b]'), (m) => m.array('f'), (m) => m.array('f', 1), (m) => m.array('a', 2), (m) => m.array('f', 0), (m) => m.none(),
            (m) => m.fields([{ name: 'f', maxCount: 1 }, { name: 'a' }, { name: 'g', maxCount: 3 }]),
            (m) => m.fields(NAMES.slice(0, 50).map((name) => ({ name }))),
            (m) => m.fields([{ name: '__proto__' }, { name: 'f', maxCount: 5 }, { name: 'f', maxCount: 2 }]),
        ]),
    };
}

/* ---- what an application sees ---- */

const shown = (text) => JSON.stringify(text).replace(/[0-9a-f]{32}/g, 'RANDOM').replaceAll(JSON.stringify(folder).slice(1, -1), 'FOLDER');

/* A value with everything two of them can differ in: the order of properties, prototypes, holes, undefined */
function show(value, depth = 0) {
    if (typeof value === 'string') return value.length > 400 ? `${shown(value.slice(0, 100))}...${value.length}` : shown(value);
    if (value === null || typeof value !== 'object') return String(value);
    if (Buffer.isBuffer(value)) return `Buffer(${value.length} ${value.length > 400 ? require('node:crypto').hash('md5', value) : value.toString('latin1')})`;
    if (depth > 12) return '...';
    const prototype = Object.getPrototypeOf(value);
    const kind = prototype === null ? 'null' : prototype === Array.prototype ? `array ${value.length}` : prototype === Object.prototype ? '' : prototype.constructor.name;
    return `${kind}{${Object.keys(value).map((key) => `${shown(key)}: ${show(value[key], depth + 1)}`).join(', ')}}`;
}

const namesOf = (files) => (files === undefined ? 'none' : shown([].concat(...Object.values(files)).map((file) => file.fieldname)));

/* An engine that reads file.stream, as multer-s3 does */
class Engine {
    constructor(app, calls, mayThrow) {
        this.app = app;
        this.calls = calls;
        this.mayThrow = mayThrow;
    }

    _handleFile(req, file, callback) {
        this.calls.push(`_handleFile ${show(file)} ${file.stream.truncated} ${show(req.body)}`);
        this.mayThrow();
        const pieces = [];
        const { stream } = file;
        stream.on('limit', () => this.calls.push(`limit ${stream.truncated}`));
        if (this.app.failingEngine) {
            /* (not in a tick: in which the first "data" comes differs between versions of Node) */
            stream.once('data', () => setImmediate(callback, new Error('engine')));
            return;
        }
        stream.on('data', (piece) => pieces.push(piece));
        stream.on('end', () => callback(null, { key: pieces.length > 0, data: Buffer.concat(pieces), truncated: stream.truncated }));
    }

    _removeFile(req, file, callback) {
        this.calls.push(`_removeFile ${show(file)}`);
        callback(this.app.failingRemoval ? new Error('removal') : null);
    }
}

let runs = 0;

/* The middleware of one implementation for the application; calls gets what is called */
function middlewareOf(implementation, app, calls, directory) {
    const options = { preservePath: app.preservePath, defParamCharset: app.defParamCharset, defCharset: app.defCharset, fileHwm: app.fileHwm, highWaterMark: app.highWaterMark };
    if (app.limits !== undefined) options.limits = app.limitsFunction ? (req) => (calls.push(`limits ${req.url}`), app.limits) : app.limits;
    let throwsAfter = app.throwing?.after;
    const mayThrow = (where, ...delays) => {
        if (app.throwing?.in === where && delays.every((delay) => delay === undefined || delay === DELAYS[0]) && throwsAfter-- === 0) throw new Error(`${where} throws`);
    };
    if (app.filter !== undefined) {
        let asked = 0;
        options.fileFilter = (req, file, callback) => {
            calls.push(`fileFilter ${show(file)} ${show(req.body)} ${app.readsAhead ? namesOf(req.files) : show(req.files)}`);
            mayThrow('filter');
            const answer = app.filter.answers[asked++ % app.filter.answers.length];
            app.filter.delay(() => {
                for (const one of answer.split('-')) {
                    if (one === 'yes') callback(null, true);
                    else if (one === 'no') callback(null, false);
                    else callback(one === 'error' ? new Error('filter') : 'filter string');
                }
            });
        };
    }
    if (app.streamHandler) {
        options.streamHandler = (req, parser) => {
            /* (as pipeline() does it when something in between fails) */
            let left = app.destroyedAfter;
            if (left !== undefined) req.on('data', (piece) => (left -= piece.length) < 0 && parser.destroy(new Error('handler')));
            req.pipe(parser);
        };
    }
    if (app.storage === 'dest') {
        options.dest = directory;
    } else if (app.storage === 'disk') {
        let stored = 0;
        options.storage = implementation.diskStorage({
            destination(req, file, callback) {
                calls.push(`destination ${show(file)} ${show(req.body)} ${this === options.storage}`);
                mayThrow('destination', app.filter?.delay);
                app.destinationDelay(() => (app.failingDestination ? callback(new Error('destination')) : callback(null, app.missingFolder ? path.join(directory, 'missing') : directory)));
            },
            filename(req, file, callback) {
                calls.push(`filename ${show(file)} ${show(req.body)}`);
                mayThrow('filename', app.filter?.delay, app.destinationDelay);
                const name = `file-${stored++}`;
                app.filenameDelay(() => (app.failingFilename ? callback(new Error('filename')) : callback(null, name)));
            },
        });
    } else if (app.storage === 'engine') {
        options.storage = new Engine(app, calls, () => mayThrow('engine', app.filter?.delay));
    }
    return app.method(implementation(options));
}

class Request extends Readable {
    constructor(contentType, pieces, isWhole, isBurst, usesDisk) {
        super();
        this.isBurst = isBurst;
        this.usesDisk = usesDisk;
        this.headers = { 'content-type': contentType, 'content-length': String(pieces.reduce((sum, piece) => sum + piece.length, 0)) };
        this.url = '/upload';
        this.pieces = pieces;
        this.next = 0;
        if (isWhole) {
            /* as the uWS layer hands over a body that came whole (src/express/http.js) */
            this._takeBody = (length, deliver, a, b) => {
                setImmediate(() => deliver(this.pieces[0], a, b));
                Object.defineProperty(this, 'readable', { value: false });
                return true;
            };
        }
    }

    /* A piece comes after everything that the one before caused: it depends on the disk otherwise, and what is read after
     * an error depends on it */
    _read() {
        if (this.isBurst) {
            setImmediate(() => {
                for (const piece of this.pieces) this.push(piece);
                this.push(null);
            });
            return;
        }
        settled(this.usesDisk, () => {
            this.push(this.next < this.pieces.length ? this.pieces[this.next++] : null);
            /* a body that comes whole ends at once */
            if (this.pieces.length === 1 && this.next === 1) this.push(null);
        });
    }
}

/* The same over a socket: the pieces are sent as Request hands them out, over one connection as long as each request was
 * read to its end. All at once they are the chunks of a body, in one packet with the head. Calls back in the handler */
let server = null;
let client = null;
let onRequest = null;

async function sendRequest(contentType, pieces, isBurst, usesDisk, isChunked, callback) {
    if (server === null) {
        const app = require('../../dist/index.js')();
        app.post('/upload', (req, res) => onRequest(req, res));
        server = await new Promise((resolve) => {
            const listening = app.listen(0, () => resolve(listening));
        });
    }
    if (client === null) {
        client = net.connect(server.address().port, '127.0.0.1').setNoDelay(true).resume();
        client.on('error', () => {});
        await once(client, 'connect');
    }
    const length = pieces.reduce((sum, piece) => sum + piece.length, 0);
    const head = `POST /upload HTTP/1.1\r\nHost: x\r\nContent-Type: ${contentType}\r\n`;
    const chunks = pieces.flatMap((piece) => [Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]);
    const [req, res] = await new Promise((resolve) => {
        onRequest = (req, res) => {
            req.usesDisk = usesDisk;
            callback(req);
            resolve([req, res]);
        };
        if (isBurst) client.write(Buffer.concat([Buffer.from(`${head}Transfer-Encoding: chunked\r\n\r\n`, 'latin1'), ...chunks, Buffer.from('0\r\n\r\n')]));
        else if (isChunked) client.write(`${head}Transfer-Encoding: chunked\r\n\r\n${pieces.length === 0 ? '0\r\n\r\n' : ''}`, 'latin1');
        else client.write(`${head}Content-Length: ${length}\r\n\r\n`, 'latin1');
    });
    /* (each piece a chunk, the end with the last; one without bytes would be the end) */
    const sends = !isChunked ? pieces : pieces.map((piece, i) => Buffer.concat([
        ...(piece.length === 0 ? [] : [Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]),
        ...(i === pieces.length - 1 ? [Buffer.from('0\r\n\r\n')] : []),
    ]));
    const connection = client;
    const { socket } = req;
    let sent = socket.bytesRead;
    const sendNext = (next) => {
        if (next === sends.length) return;
        settled(usesDisk, () => {
            if (connection.destroyed) return;
            connection.write(sends[next]);
            sent += sends[next].length;
            const arrived = () => {
                if (socket.bytesRead >= sent) sendNext(next + 1);
                else if (!socket.destroyed) setImmediate(arrived);
            };
            arrived();
        });
    };
    if (!isBurst) sendNext(0);
    req.done = async () => {
        if (!req.readableEnded) {
            client.destroy();
            client = null;
        } else {
            res.end('x');
            await once(client, 'data');
        }
    };
    return req;
}

/* Calls back when nothing is going on: no work for the disk, nothing that was put off, and no job of the addon, which has
 * the one thread in common with node:fs */
/* (Bun does not tell what is going on) */
const TURNS = process.versions.bun ? 25 : 4;
let waiting = 0;
function settled(usesDisk, callback) {
    let turns = TURNS;
    waiting++;
    const turn = () => {
        /* (each of those who wait here has one of them, this one has not at the moment) */
        const others = process.getActiveResourcesInfo().filter((name) => name === 'Immediate' || name.startsWith('FSReq')).length - (waiting - 1);
        if (others > 0) turns = TURNS;
        if (turns-- === 0) {
            waiting--;
            callback();
        } else if (usesDisk) {
            fs.access(folder, () => setImmediate(turn));
        } else {
            setImmediate(turn);
        }
    };
    setImmediate(turn);
}

const storage = new AsyncLocalStorage();

/* Runs the application on the form with one implementation and returns what it saw, or null when it was never answered */
async function run(implementation, app, contentType, pieces, isBurst, { isWhole, isSocket, isChunked }) {
    const usesDisk = app.storage === 'dest' || app.storage === 'disk';
    if (!isSocket) return answerOf(implementation, app, new Request(contentType, pieces, isWhole, isBurst, usesDisk), isWhole);
    let answer;
    const req = await sendRequest(contentType, pieces, isBurst, usesDisk, isChunked, (req) => {
        answer = answerOf(implementation, app, req, isWhole);
    });
    const result = await answer;
    await req.done();
    return result;
}

function answerOf(implementation, app, req, isWhole) {
    return new Promise((resolve) => {
        const directory = path.join(folder, 'up');
        fs.mkdirSync(directory);
        runs++;
        const calls = [];
        let timer;
        let isFinished = false;
        const finish = (result) => {
            /* (one that was given up may be answered when its connection is closed) */
            if (isFinished) return;
            isFinished = true;
            clearTimeout(timer);
            const left = fs.readdirSync(directory).sort();
            if (result !== null) {
                for (const file of [].concat(req.file ?? [], ...Object.values(req.files ?? {}))) {
                    if (result.startsWith('undefined') && file.path) result += ` ${shown(file.path)} ${show(fs.readFileSync(file.path))}`;
                }
                /* (multer leaves the beginning of a file whose body was cut, when another one is being stored then) */
                if (result.startsWith('undefined') || implementation !== multer) result += ` left: ${left.length}`;
                else result += ' left: 0';
            }
            fs.rmSync(directory, { recursive: true });
            resolve(result);
        };
        let middleware;
        try {
            middleware = middlewareOf(implementation, app, calls, directory);
        } catch (error) {
            return finish(`${show(error)} ${error.message}`);
        }
        let answers = 0;
        storage.run(runs, () => {
            const id = runs;
            middleware(req, {}, (...args) => {
                if (answers++ > 0) return;
                const [error] = args;
                const isError = error !== null && typeof error === 'object';
                /* (multer removes a file that it could not open, at times: that fails) */
                if (app.missingFolder && error?.storageErrors) error.storageErrors = [];
                const result = `${error === undefined ? 'undefined' : show(error)} ${isError ? `${error.constructor.name} ${error instanceof Error} ${shown(error.message)} ${error instanceof implementation.MulterError} ` : ''}`
                    + `args ${args.length} context ${storage.getStore() === id}`;
                const forms = () => ` body ${show(req.body)} file ${show(req.file)} files ${show(req.files)}`;
                const seen = forms();
                clearTimeout(timer);
                /* What goes on after the answer, and a second one. (With files on disk it depends on the disk whether those
                 * that failed are still in multer's req.files when it answers an error) */
                settled(req.usesDisk, () => finish(`${result}${error && req.usesDisk ? forms() : seen} calls ${calls.join('; ')} answers ${answers}`));
            });
        });
        /* (the request of a form that is never answered has been read long before. Or it is held back for good, where the
         * engine does not call back, having waited for the first bytes of a file without any. On a busy machine the time may
         * be over before anything was done) */
        const wait = (left) => {
            timer = setTimeout(() => {
                if (!req.readableEnded && !isWhole && left > 0) return wait(left - 1);
                settled(true, () => answers === 0 && finish(null));
            }, 500);
        };
        wait(20);
    });
}

/* ---- the comparison ---- */

/* The pieces for a socket: what is larger, the kernel may hand over in several, and not each time in the same */
const MAX_READ = 32 * 1024;
const MAX_AWAITED = require('node:stream').getDefaultHighWaterMark(false);
const forSocket = (pieces) => pieces.flatMap((piece) => Array.from({ length: Math.ceil(piece.length / MAX_READ) }, (_, i) => piece.subarray(i * MAX_READ, (i + 1) * MAX_READ)));

/* The forms of which multer never finds the end, see multipart-parser.js: it never answers them, unless something else is
 * wrong. They are to fail here */
const isEndless = (expected, actual) => (expected === null ? actual !== null && !actual.startsWith('undefined') : /"Unexpected end of file"/.test(actual));

/* When the pieces come at once, how far the form has been read by the time an error is answered is a matter of ticks. All else
 * is the same then, and what was called is the beginning of what the other called */
function isReadFurther(expected, actual) {
    const [a, b] = [expected, actual].map((result) => /^((?:Multer)?Error\{.*?) body .*? calls (.*) (answers \d+ left: \d+)$/s.exec(result ?? ''));
    return a !== null && b !== null && a[1] === b[1] && a[3] === b[3] && (a[2].startsWith(b[2]) || b[2].startsWith(a[2]));
}

const readers = {};
readers.js = { implementation: require('../../src/express/lib/multipart.js') };
readers['js-whole'] = { implementation: readers.js.implementation, isWhole: true };
if (!process.versions.bun) {
    const built = require('../../dist/index.js');
    if (built[Symbol.for('uWS.forms')] !== undefined) {
        readers.native = { implementation: built.multipart };
        readers['native-whole'] = { implementation: built.multipart, isWhole: true };
        readers.socket = { implementation: built.multipart, isSocket: true };
        readers['socket-chunked'] = { implementation: built.multipart, isSocket: true, isChunked: true };
    }
}

/* The ways a body is cut into pieces */
function cutsOf(body, app) {
    if (cutsAll) return body.length > 450 ? [] : Array.from(body.subarray(1), (_, i) => [body.subarray(0, i + 1), body.subarray(i + 1)]);
    const pieces = split(body);
    return [pieces.length > 12 && app.storage.startsWith('d') ? [...pieces.slice(0, 11), Buffer.concat(pieces.slice(11))] : pieces];
}

let comparisons = 0;

async function compare(seed, names) {
    setSeed(seed);
    const boundary = pick(BOUNDARIES);
    const anyContentType = contentTypeOf(boundary);
    const body = form(boundary);
    const app = application();
    /* (what comes after a file that holds the body back depends on the disk. A socket has no more than that in one read) */
    const isBurst = chance(0.5) && (app.storage.startsWith('d') ? body.length < 60000 && app.fileHwm === undefined : true);
    /* (multer holds the body back by each file that is full, also by one that goes to memory: that one is stored before more
     * is read then, also of what is there at once) */
    app.readsAhead = isBurst && (app.fileHwm !== undefined || body.length >= 60000);
    /* an application that answers twice gets from multer's disk storage what came by the second time */
    if (app.filter !== undefined && app.storage.startsWith('d')) app.filter.answers = app.filter.answers.map((answer) => answer.split('-')[0]);
    let endless = false;
    let further = false;
    for (const pieces of cutsOf(body, app)) for (const name of names) {
        const reader = readers[name];
        const { implementation, isWhole, isSocket, isChunked } = reader;
        if (isWhole && (app.streamHandler || body.length === 0)) continue;
        /* (a server does not let these through, or trims them) */
        if (isSocket && /[\x00-\x08]/.test(anyContentType)) continue;
        const contentType = isSocket ? anyContentType.trim() : anyContentType;
        const parts = isWhole ? [body] : isSocket ? forSocket(pieces) : pieces;
        const isAtOnce = isBurst && !isWhole && !(isSocket && body.length > MAX_READ);
        /* (a short form whose length the head tells is waited for, and read as one that came whole) */
        const isAwaited = isSocket && !isChunked && !isAtOnce && !app.streamHandler && body.length !== 0 && body.length <= (app.highWaterMark ?? MAX_AWAITED);
        const expected = isAwaited ? await run(multer, app, contentType, [body], false, {}) : await run(multer, app, contentType, parts, isAtOnce, { isSocket, isChunked });
        const actual = await run(implementation, app, contentType, parts, isAtOnce, reader);
        comparisons++;
        if (isEndless(expected, actual)) {
            endless = true;
            continue;
        }
        if (isAtOnce && expected !== actual && isReadFurther(expected, actual)) {
            further = true;
            continue;
        }
        if (expected !== actual) {
            console.error(`seed ${seed}, reader ${name}, in ${parts.length} pieces${isAtOnce ? ' at once' : ''} of ${contentType}\n${JSON.stringify(body.toString('latin1').slice(0, 3000))}`);
            console.error(`pieces: ${parts.map((piece) => piece.length).join(' ').slice(0, 300)}\n${JSON.stringify(app, (key, value) => (typeof value === 'function' ? String(value) : value))}\n`);
            console.error(`multer:   ${expected?.slice(0, 5000)}\n\nexpress:  ${actual?.slice(0, 5000)}\n`);
            return { failed: true, endless, further };
        }
    }
    return { failed: false, endless, further };
}

/* ---- names that are made to cost much ---- */

const readFields = (implementation, limits, names) => new Promise((resolve) => {
    const body = `${names.map((name) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\nx\r\n`).join('')}--b--\r\n`;
    const req = new Request('multipart/form-data; boundary=b', [Buffer.from(body)], false, true, false);
    implementation({ limits }).none()(req, {}, (error) => resolve({ error, body: req.body }));
});

/* The kinds and lengths of what is nested in an object with one key each, and the keys */
function shapeOf(value) {
    const shape = [];
    for (; value !== null && typeof value === 'object'; value = value[Object.keys(value)[0]]) {
        assert.strictEqual(Object.keys(value).length, 1);
        shape.push(Array.isArray(value) ? value.length : Object.getPrototypeOf(value) === null ? 'object' : 'other', Object.keys(value)[0]);
    }
    return shape.join(' ');
}

const heapUsed = () => {
    if (process.versions.bun) Bun.gc(true);
    else gc();
    return process.memoryUsage().heapUsed;
};

async function compareNested(name) {
    const { implementation } = readers[name];
    const noLimit = { fieldNestingDepth: Infinity };
    for (const [step, steps] of [['[b]', 900], ['[1000]', 900], ['[4294967290]', 900], ['[b]', 5000], ['[1000]', 2600]]) {
        const names = [`a${step.repeat(steps)}`];
        const expected = await readFields(multer, undefined, names);
        assert.strictEqual(expected.error, undefined);
        const shape = shapeOf(expected.body);
        const { error, body } = await readFields(implementation, undefined, names);
        if (steps > 1000) {
            assert.strictEqual(error?.code, 'LIMIT_FIELD_NESTING', `${name}: a name of ${steps} steps`);
            assert(error instanceof implementation.MulterError && error.field === names[0]);
        } else {
            assert(error === undefined && shapeOf(body) === shape, `${name}: ${steps} times ${step}`);
        }
        const unlimited = await readFields(implementation, noLimit, names);
        assert(unlimited.error === undefined && shapeOf(unlimited.body) === shape, `${name}: ${steps} times ${step} without a limit`);
    }
    /* more than a thousand objects, and no more than four for each field */
    const names = Array.from({ length: 2000 }, (_, i) => `a${i}[b][${i}][c][d]`);
    const [expected, actual] = [await readFields(multer, undefined, names), await readFields(implementation, undefined, names)];
    assert.strictEqual(show(actual), show(expected), `${name}: many names that nest`);

    const before = heapUsed();
    const { body } = await readFields(implementation, noLimit, Array.from({ length: 8 }, (_, i) => `a${i}${'[1000]'.repeat(2600)}`));
    const more = (heapUsed() - before) / 1e6;
    assert(Object.keys(body).length === 8 && more < 40, `${name}: ${more.toFixed(0)} MB for a form of 125 kB`);
}

/* ---- forms that end early, while a file is being stored ---- */

async function compareEarlyEnds(name) {
    const later = (call) => setImmediate(call);
    const part = (disposition) => `--b\r\nContent-Disposition: form-data; ${disposition}\r\n\r\nx\r\n`;
    const file = part('name=f; filename=x');
    /* With a malformed part header: what follows in the same piece counts, and what comes in other pieces does not, which
     * are there at once. (A part ends with the boundary of the next) */
    const cases = [[[file, `--b\r\nno header\r\n\r\n\r\n${part('name=same')}${part('name=next')}`, part('name=other'), '--b--\r\n'], {}, /Malformed part header.* body null\{"same": "x"\}/]];
    /* With the parser destroyed, in a file and behind the last */
    const streamHandler = (req, parser) => req.on('end', () => setImmediate(() => parser.destroy())).pipe(parser, { end: false });
    if (!readers[name].isSocket) cases.push([[file, file.slice(0, -2)], { streamHandler }, /Unexpected end of file/], [[file, '--b--\r\n'], { streamHandler }, /^undefined/]);
    for (const [pieces, options, outcome] of cases) {
        const app = { storage: 'disk', destinationDelay: later, filenameDelay: later, method: (m) => m.any() };
        const run1 = (implementation, reader) => run(implementation, app, 'multipart/form-data; boundary=b', pieces.map((piece) => Buffer.from(piece)), true, reader);
        const configured = (implementation) => Object.assign((given) => implementation({ ...given, ...options }), implementation, { diskStorage: implementation.diskStorage, MulterError: implementation.MulterError });
        const expected = await run1(configured(multer), { isSocket: readers[name].isSocket, isChunked: readers[name].isChunked });
        assert(outcome.test(expected), expected);
        assert.strictEqual(await run1(configured(readers[name].implementation), readers[name]), expected, name);
    }
}

(async () => {
    const names = chosen.length > 0 ? chosen : Object.keys(readers);
    for (const name of names) assert(readers[name], `there is no reader "${name}" here`);
    if (!process.versions.bun) {
        require('node:v8').setFlagsFromString('--expose-gc');
        globalThis.gc = require('node:vm').runInNewContext('gc');
    }
    for (const name of names) if (name === 'js' || name === 'native') await compareNested(name);
    for (const name of names) if (!readers[name].isWhole) await compareEarlyEnds(name);
    let failures = 0;
    let endless = 0;
    let further = 0;
    for (let seed = firstSeed; seed < firstSeed + count && failures < 5; seed++) {
        const result = await compare(seed, names);
        failures += result.failed;
        endless += result.endless;
        further += result.further;
    }
    console.log(`${count} forms, ${comparisons} comparisons, readers ${names.join(', ')}: ${failures} differ from multer (not counted: ${endless} of which multer never finds the end, and ${further} read on a little further, or less, when an error was answered)`);
    process.exit(failures > 0 ? 1 : 0);
})();
