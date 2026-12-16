/* A request body that comes after its head is put together for the body parsers without a stream, as long as nobody but the
 * parser reads the request (_awaitBody in src/express/http.js). Nobody may be able to tell. So each request here, drawn from
 * a seed, is served twice: as it is, and by a reference that makes it a stream at once. In both, the same is done to it at the
 * same moments: the body comes in random pieces, in a head that says more or less than it is, or is cut off; and in the
 * handler, in ticks, microtasks and immediates around it, between the pieces, when the parser is done and after the response,
 * listeners are put on and taken off, the request is piped, paused, iterated, destroyed, looked at, answered, timed or given
 * to a second parser. What every listener and callback got, in which order and AsyncLocalStorage, what the request and the state
 * of its stream looked like, and what the client got must be the same. And those that nobody looks at must have no stream.
 *
 * node body-after-head.js, after the build copied src to dist. SEED (default: a new one), CASES (4000), TLS=1. REFERENCE: the
 * dist/index.js of another build to compare with. ONLY: the number of a case, to see all of it. Takes bun too */
const { AsyncLocalStorage } = require('async_hooks');
const { fork } = require('child_process');
const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { Writable, finished, pipeline } = require('stream');
const tls = require('tls');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const CASES = Number(process.env.CASES ?? 4000);
const ONLY = process.env.ONLY === undefined ? -1 : Number(process.env.ONLY);
const SECURE = process.env.TLS === '1';
const AT_ONCE = 40;
/* Within one segment or TLS record: a longer part may come in two reads, and what is done at some moment before it or after */
const LARGEST_BODY = SECURE ? 12000 : 60000;
const host = '127.0.0.1';
const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');

/* Numbers from 0 to 1, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* ---- what is done ---- */

const EVENTS = ['data', 'end', 'close', 'error', 'aborted', 'readable', 'pause', 'resume', 'timeout'];
const WAYS = ['on', 'once', 'prependListener', 'prependOnceListener', 'addListener'];
/* The moments something is done at, in the order they come. Those before the parser starts make it a stream, mostly */
const BEFORE = ['before'];
const DURING = ['tick before', 'microtask before', 'handler', 'tick', 'microtask', 'immediate'];
const AFTER = ['parsed', 'parsed, tick', 'parsed, microtask', 'parsed, immediate', 'answered', 'over'];

const ACTIONS = {
    listen: (random) => ({ way: pick(random, WAYS), event: pick(random, EVENTS) }),
    watch: () => ({}),
    unlisten: (random) => ({ event: pick(random, [...EVENTS, undefined]) }),
    removeParser: (random) => ({ event: pick(random, ['data', 'end', 'close', 'error', 'aborted']) }),
    look: () => ({}),
    glance: () => ({}),
    state: () => ({}),
    pipe: () => ({}),
    unpipe: () => ({}),
    pause: () => ({}),
    resume: () => ({}),
    read: (random) => ({ size: pick(random, [undefined, 0, 1, 1000]) }),
    iterate: () => ({}),
    finished: () => ({}),
    pipeline: () => ({}),
    encode: () => ({}),
    destroy: (random) => ({ error: random() < 0.5 }),
    destroySocket: (random) => ({ error: random() < 0.5 }),
    emit: (random) => ({ event: pick(random, ['data', 'end', 'error', 'close', 'aborted', 'other']) }),
    patch: (random) => ({ method: pick(random, ['emit', 'on', 'push', 'read', 'resume', 'destroy', 'removeListener', '_read', '_destroy']) }),
    parseAgain: (random) => ({ kind: pick(random, ['json', 'raw', 'text']) }),
    answer: () => ({}),
    timeout: (random) => ({ of: pick(random, ['req', 'socket', 'res']) }),
    pauseSocket: () => ({}),
    resumeSocket: () => ({}),
};
/* More often: what programs do */
const COMMON = ['listen', 'listen', 'listen', 'watch', 'look', 'glance', 'pipe', 'destroy', 'iterate', 'finished', 'pause', 'resume', 'answer', 'state'];
/* Not while the body comes: a method replaced then is noticed at the end of it, as uWS collects it without a call for each part */
const FROM_THE_START = new Set(['patch']);

const pick = (random, list) => list[Math.floor(random() * list.length)];

function bodyOf(random, kind) {
    const size = random() < 0.7 ? 1 + Math.floor(random() * 300) : 1 + Math.floor(random() ** 3 * LARGEST_BODY);
    if (kind === 'json') {
        if (random() < 0.1) return Buffer.from('{"not json'.padEnd(size, ' '));
        return Buffer.from(JSON.stringify({ text: 'é'.repeat(size >> 2), list: Array.from({ length: size >> 6 }, (unused, i) => i) }));
    }
    if (kind === 'urlencoded') return Buffer.from(Array.from({ length: 1 + (size >> 8) }, (unused, i) => `field${i}=${'v'.repeat(Math.min(size, 200))}`).join('&'));
    return Buffer.alloc(size, 'some bytes, ');
}

/* Everything about case number n */
function draw(n) {
    const random = generator(SEED + n);
    const kind = pick(random, ['json', 'json', 'urlencoded', 'text', 'raw']);
    const body = bodyOf(random, kind);
    const chunked = random() < 0.08;
    /* what is declared: mostly the length the body has */
    const declared = random() < 0.94 ? body.length : random() < 0.5 ? body.length + 1 + Math.floor(random() * 20) : Math.max(1, body.length - 1 - Math.floor(random() * 20));
    const pieces = random() < 0.4 ? 1 : random() < 0.8 ? 2 + Math.floor(random() * 3) : 5 + Math.floor(random() * 20);
    const cuts = Array.from({ length: pieces - 1 }, () => Math.floor(random() * (body.length + 1))).sort((a, b) => a - b);
    const parts = [...cuts, body.length].map((end, i) => body.subarray(i === 0 ? 0 : cuts[i - 1], end));
    /* the first part with the head, or not */
    if (random() < 0.6) parts.unshift(Buffer.alloc(0));
    const moments = [...DURING, ...parts.map((unused, i) => `part ${i}`), ...AFTER];
    const actions = [];
    const count = random() < 0.15 ? 0 : 1 + Math.floor(random() ** 2 * 5);
    for (let i = 0; i < count; i++) {
        const name = random() < 0.75 ? pick(random, COMMON) : pick(random, Object.keys(ACTIONS));
        const at = FROM_THE_START.has(name) ? pick(random, ['before', 'tick before', 'handler', ...AFTER]) : random() < 0.05 ? pick(random, BEFORE) : pick(random, moments);
        actions.push({ name, at, label: `${name} ${i}`, ...ACTIONS[name](random) });
    }
    return {
        n, kind, body, chunked, declared, parts, actions,
        method: random() < 0.7 ? 'POST' : pick(random, ['PUT', 'PATCH', 'DELETE', 'GET']),
        /* when the parser gets the request: later behind a middleware that waits for something */
        starts: random() < 0.75 ? 'handler' : pick(random, ['microtask', 'tick', 'immediate', 'two immediates']),
        options: {
            ...(random() < 0.1 && { limit: Math.max(1, declared - 2 + Math.floor(random() * 5)) }),
            ...(random() < 0.1 && { verifies: random() < 0.5 ? 'passes' : 'throws' }),
        },
        /* a header that a middleware changes */
        changedLength: random() < 0.04 ? Math.max(0, declared - 5 + Math.floor(random() * 10)) : -1,
        expects: random() < 0.15,
        trailers: chunked && random() < 0.5,
        ends: random() < 0.2 ? pick(random, ['reset', 'end', 'destroy']) : null,
        endsAfter: Math.floor(random() * (parts.length + 1)),
        answersLater: random() < 0.5,
        timer: random() < 0.1,
        nextRequest: random() < 0.3,
        /* the next request in one piece with the end of the body */
        pipelined: random() < 0.1,
    };
}

/* Whether nobody but the parser has to do with it, which gets the body as it was declared, and starts before any of it has
 * come. (Bun gives none of a GET, and disconnects a client that sends its next request behind a long one) */
const isUnwatched = ({ actions, method, chunked, declared, body, changedLength, ends, options, starts, pipelined }) => actions.length === 0 && !chunked &&
    declared === body.length && changedLength === -1 && ends === null && Object.keys(options).length === 0 && !starts.includes('immediate') &&
    (process.versions.bun === undefined || (method !== 'GET' && !pipelined));

/* ---- doing it ---- */

const turn = () => new Promise((resolve) => setImmediate(resolve));
async function turns(count) {
    for (let i = 0; i < count; i++) await turn();
}

const TURNS = SECURE ? 6 : 4;

const STARTS = {
    handler: (parse) => parse(),
    microtask: queueMicrotask,
    tick: process.nextTick,
    immediate: setImmediate,
    'two immediates': (parse) => setImmediate(setImmediate, parse),
};

const bitsOf = (state) => Object.getOwnPropertySymbols(state).filter((key) => key.description === 'kState').map((key) => state[key].toString(2)).join();

function describe(value) {
    if (value instanceof Error) {
        const { name, message, status, type, expected, length, limit, received, code, expose } = value;
        return { name, message, status, type, expected, length, limit, received, code, expose };
    }
    if (Buffer.isBuffer(value)) return `Buffer of ${value.length}, ${crypto.createHash('md5').update(value).digest('hex')}`;
    if (typeof value === 'string') return `string of ${value.length}, ${crypto.createHash('md5').update(value).digest('hex')}`;
    if (typeof value === 'object' && value !== null) return describe(JSON.stringify(value));
    return value;
}

/* What can be seen of a request without a look at its stream */
const glance = (req) => ({
    complete: req.complete, aborted: req.aborted, count: req._eventsCount,
    listeners: EVENTS.map((event) => req.listenerCount(event)).join(), names: req._events === undefined ? '' : req.eventNames().map(String).join(),
});

const look = (req) => ({
    readable: req.readable, flowing: req.readableFlowing, ended: req.readableEnded, length: req.readableLength, didRead: req.readableDidRead,
    readableAborted: req.readableAborted, destroyed: req.destroyed, closed: req.closed, errored: describe(req.errored), encoding: req.readableEncoding, paused: req.isPaused(),
    ...glance(req),
});

function serve(express, asStream) {
    const parsers = {};
    const parserFor = (kind, options, log) => {
        const { verifies, ...rest } = options;
        if (verifies === undefined && Object.keys(rest).length === 0) return parsers[kind] ??= express[kind]({ type: () => true });
        return express[kind]({
            type: () => true, ...rest,
            ...(verifies !== undefined && {
                verify(req, res, bytes, charset) {
                    log('verify', [describe(bytes), charset]);
                    if (verifies === 'throws') throw new Error('not verified');
                },
            }),
        });
    };
    const storage = new AsyncLocalStorage();
    const runs = new Map();

    const doing = {
        listen(run, { label, way, event }) {
            run.req[way](event, (value) => run.log(`${label}: ${event}`, describe(value === run.res.socket ? 'the socket' : value)));
        },
        watch(run, { label }) {
            for (const event of EVENTS) if (event !== 'readable') run.req.on(event, (value) => run.log(`${label}: ${event}`, [describe(value === run.res.socket ? 'the socket' : value), glance(run.req)]));
        },
        unlisten: (run, { event }) => (event === undefined ? run.req.removeAllListeners() : run.req.removeAllListeners(event)),
        removeParser(run, { event }) {
            const [listener] = run.req.listeners(event);
            if (listener !== undefined) run.req.removeListener(event, listener);
        },
        look: (run, { label }) => run.log(label, look(run.req)),
        glance: (run, { label }) => run.log(label, glance(run.req)),
        state: (run, { label }) => run.log(label, bitsOf(run.req._readableState)),
        pipe(run, { label }) {
            const to = run.to = new Writable({ write: (chunk, encoding, callback) => { run.log(`${label}: write`, describe(chunk)); callback(); } });
            for (const event of ['finish', 'close', 'unpipe']) to.on(event, () => run.log(`${label}: ${event}`));
            run.req.pipe(to);
        },
        unpipe: (run) => run.req.unpipe(run.to),
        pause: (run) => run.req.pause(),
        resume: (run) => run.req.resume(),
        read: (run, { label, size }) => run.log(label, describe(run.req.read(size))),
        async iterate(run, { label }) {
            try {
                for await (const chunk of run.req) run.log(label, describe(chunk));
                run.log(`${label} is over`);
            } catch (err) {
                run.log(`${label} throws`, describe(err));
            }
        },
        finished: (run, { label }) => finished(run.req, (err) => run.log(label, describe(err))),
        pipeline(run, { label }) {
            pipeline(run.req, new Writable({ write: (chunk, encoding, callback) => { run.log(`${label}: write`, describe(chunk)); callback(); } }), (err) => run.log(label, describe(err)));
        },
        encode: (run) => run.req.setEncoding('utf8'),
        destroy: (run, { label, error }) => run.req.destroy(error ? new Error(label) : undefined),
        destroySocket: (run, { label, error }) => run.req.socket.destroy(error ? new Error(label) : undefined),
        emit(run, { label, event }) {
            if (event === 'error' && run.req.listenerCount('error') === 0) return;
            run.req.emit(event, event === 'data' ? Buffer.from('more') : event === 'error' ? new Error(label) : undefined);
        },
        patch(run, { label, method }) {
            const original = run.req[method];
            run.req[method] = function (...args) {
                run.log(`${label}: ${method}`, method === 'emit' ? [args[0], describe(args[1])] : method === 'on' || method === 'removeListener' ? args[0] : args.map(describe));
                return original.apply(this, args);
            };
        },
        parseAgain(run, { label, kind }) {
            const before = run.req.body;
            run.req.body = undefined;
            parserFor(kind, {}, run.log)(run.req, run.res, (err) => {
                run.log(label, describe(err ?? run.req.body));
                if (run.req.body === undefined) run.req.body = before;
            });
        },
        answer(run) {
            if (!run.res.headersSent) run.res.send('early');
        },
        timeout: (run, { of }) => (of === 'socket' ? run.req.socket : run[of]).setTimeout(1e7),
        pauseSocket: (run) => run.req.socket.pause(),
        resumeSocket: (run) => run.req.socket.resume(),
    };

    const app = express();
    app.disable('x-powered-by');
    app.use((req, res) => {
        const run = runs.get(Number(req.headers['x-case']));
        if (run === undefined) {
            res.send('next');
            return;
        }
        const { script } = run;
        run.req = req;
        run.res = res;
        if (asStream) {
            /* a method of its own, which does what it did: the layer does without a stream for no such request */
            const { emit } = req;
            req.emit = function (...args) {
                return emit.apply(this, args);
            };
        }
        res.on('finish', () => run.log('finish'));
        res.on('close', () => run.log('close of the response'));
        if (script.timer) req.socket.setTimeout(1e7);
        if (script.changedLength >= 0) req.headers['content-length'] = String(script.changedLength);
        storage.run(`case ${script.n}`, () => {
            run.at('before');
            process.nextTick(() => run.at('tick before'));
            queueMicrotask(() => run.at('microtask before'));
            storage.run('parser', STARTS[script.starts], () => parserFor(script.kind, script.options, run.log)(req, res, (err) => {
                run.hadStream = Object.hasOwn(req, '_readableState');
                run.log('parsed', [describe(err ?? req.body), glance(req)]);
                run.at('parsed');
                process.nextTick(() => run.at('parsed, tick'));
                queueMicrotask(() => run.at('parsed, microtask'));
                const answer = () => {
                    run.at('parsed, immediate');
                    if (!res.headersSent) res.status(err === undefined ? 200 : err.status ?? 500).json({ answered: describe(err ?? req.body) });
                    run.at('answered');
                };
                if (script.answersLater) setImmediate(answer);
                else answer();
            }));
            run.at('handler');
            process.nextTick(() => run.at('tick'));
            queueMicrotask(() => run.at('microtask'));
            setImmediate(() => run.at('immediate'));
        });
    });
    const server = SECURE
        ? app.listen(express.SSLApp({ key_file_name: path.join(misc, 'key.pem'), cert_file_name: path.join(misc, 'cert.pem') }), 0, host)
        : app.listen(0, host);

    /* One case: the list of all that was seen of it, and whether it was a stream when the parser was done */
    const play = async (script, port) => {
        const seen = [];
        const run = {
            script, req: undefined, res: undefined, to: undefined, hadStream: false,
            log(what, value) {
                seen.push(`${what} (${storage.getStore()}) ${value === undefined ? '' : JSON.stringify(value)}`);
            },
            at(moment) {
                if (run.req === undefined) return;
                for (const action of script.actions) {
                    if (action.at !== moment) continue;
                    run.log(`- ${moment}: ${action.label}`);
                    try {
                        doing[action.name](run, action);
                    } catch (err) {
                        run.log(`${action.label} threw`, describe(err));
                    }
                }
            },
        };
        runs.set(script.n, run);
        const client = SECURE ? tls.connect({ port, host, rejectUnauthorized: false }) : net.connect(port, host);
        client.setNoDelay(true);
        let answer = '';
        let closed = false;
        client.on('data', (data) => { answer += data.toString('latin1'); });
        client.on('error', () => {});
        client.on('close', () => { closed = true; });
        await new Promise((resolve) => client.on(SECURE ? 'secureConnect' : 'connect', resolve));
        const write = (part) => {
            if (closed || part.length === 0) return;
            client.write(script.chunked ? Buffer.concat([Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n')]) : part);
        };
        const head = `${script.method} /${script.n} HTTP/1.1\r\nHost: x\r\nX-Case: ${script.n}\r\n${script.chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${script.declared}`}\r\n${script.expects ? 'Expect: 100-continue\r\n' : ''}\r\n`;
        const next = 'GET /next HTTP/1.1\r\nHost: x\r\n\r\n';
        client.cork();
        client.write(head);
        for (let i = 0; i < script.parts.length; i++) {
            if (script.ends !== null && script.endsAfter === i) break;
            if (script.pipelined && !script.chunked && i === script.parts.length - 1) write(Buffer.concat([script.parts[i], Buffer.from(next)]));
            else write(script.parts[i]);
            if (i === 0) client.uncork();
            await turns(TURNS);
            run.at(`part ${i}`);
            await turns(1);
        }
        if (script.ends === 'reset' && !SECURE) client.resetAndDestroy();
        else if (script.ends === 'end') client.end();
        else if (script.ends !== null) client.destroy();
        else if (script.chunked) client.write(script.trailers ? '0\r\nX-Trailer: one\r\n\r\n' : '0\r\n\r\n');
        client.uncork();
        await turns(TURNS * 2);
        if (script.nextRequest && script.ends === null && !closed) {
            client.write(next);
            await turns(TURNS);
        }
        run.at('over');
        await turns(TURNS);
        if (run.req !== undefined) {
            run.log('at the end', [glance(run.req), run.req.rawTrailers, run.req.body === undefined ? 'no body' : describe(run.req.body)]);
            run.log('at the end', [look(run.req), bitsOf(run.req._readableState)]);
        }
        client.destroy();
        await turns(TURNS);
        if (run.req !== undefined) run.log('when the client is gone', look(run.req));
        seen.push(`the client got ${answer.replace(/^Date: .*\r\n/gm, '')}${closed ? ', and was closed' : ''}`);
        runs.delete(script.n);
        return { seen, hadStream: run.hadStream };
    };
    return { server, play };
}

async function playAll() {
    const { server, play } = serve(require(process.env.MAIN), process.env.AS_STREAM === '1');
    const uncaught = [];
    process.on('uncaughtException', (err) => uncaught.push(String(err)));
    await new Promise((resolve) => server.on('listening', resolve));
    const { port } = server.address();
    const numbers = ONLY === -1 ? Array.from({ length: CASES }, (unused, i) => i) : [ONLY];
    let next = 0;
    const worker = async () => {
        while (next < numbers.length) {
            const n = numbers[next++];
            process.send({ n, ...await play(draw(n), port) });
        }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    process.send({ uncaught }, () => process.exit(0));
}

async function compare() {
    const reference = process.env.REFERENCE === undefined ? {} : { MAIN: path.resolve(process.env.REFERENCE) };
    const results = await Promise.all([{ AS_STREAM: '0' }, { AS_STREAM: process.env.REFERENCE === undefined ? '1' : '0', ...reference }].map((env) => new Promise((resolve, reject) => {
        const child = fork(__filename, { env: { MAIN: path.join(__dirname, '..', '..', 'dist', 'index.js'), ...process.env, SEED: String(SEED), PLAYS: '1', ...env } });
        const all = { cases: new Map(), streams: new Set(), uncaught: null };
        child.on('message', ({ n, seen, hadStream, uncaught }) => {
            if (uncaught !== undefined) {
                all.uncaught = uncaught;
                return;
            }
            all.cases.set(n, seen);
            if (hadStream) all.streams.add(n);
        });
        child.on('exit', (code, signal) => (all.uncaught === null ? reject(new Error(`A server ended with ${signal ?? code}`)) : resolve(all)));
    })));
    const [now, before] = results;
    let failures = 0;
    let unwatched = 0;
    for (const n of now.cases.keys()) {
        if (!isUnwatched(draw(n))) continue;
        unwatched++;
        if (!now.streams.has(n)) continue;
        failures++;
        console.log(`Case ${n} was made a stream for nobody`);
    }
    for (const [n, seen] of now.cases) {
        const expected = before.cases.get(n);
        if (seen.join('\n') === expected.join('\n') && ONLY === -1) continue;
        if (seen.join('\n') !== expected.join('\n')) failures++;
        if (failures > 3) continue;
        const { parts, body, ...script } = draw(n);
        console.log(`Case ${n}: ${JSON.stringify({ ...script, length: body.length, parts: parts.map((part) => part.length) })}`);
        const first = seen.findIndex((line, i) => line !== expected[i]);
        const from = ONLY === -1 ? Math.max(0, first - 3) : 0;
        const to = ONLY === -1 ? first + 4 : Infinity;
        for (const line of seen.slice(from, to)) console.log(`    now:    ${line.slice(0, 600)}`);
        for (const line of expected.slice(from, to)) console.log(`    before: ${line.slice(0, 600)}`);
    }
    for (const [name, all] of [['now', now], ['before', before]]) {
        if (all.uncaught.length !== 0) console.log(`${all.uncaught.length} uncaught exceptions ${name}, such as ${all.uncaught[0]}`);
    }
    if (now.uncaught.length !== before.uncaught.length) failures++;
    const lines = [...now.cases.values()].reduce((sum, seen) => sum + seen.length, 0);
    console.log(failures === 0
        ? `All ${now.cases.size} requests with a body after the head passed: ${lines} events and looks the same, ${unwatched} requests without a stream (SEED=${SEED})`
        : `${failures} of ${now.cases.size} requests with a body after the head failed (SEED=${SEED})`);
    process.exit(failures === 0 ? 0 : 1);
}

if (process.env.PLAYS === '1') playAll();
else compare();
