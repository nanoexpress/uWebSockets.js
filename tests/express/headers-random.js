/* The header fields of a response of the Express layer next to those of one of node:http. Both are put through the same
 * random calls: after each of them they have the same fields, names and order, and it returned or threw the same; in the
 * end the client gets the lines that node:http writes (not on Bun, which has its own way to write them).
 *
 * The layer shares between responses what they have in common (class Fields in src/express/http.js). So a few programs run
 * again and again, several at a time, with other values for some of the fields each time: no response may get what is
 * another one's. After the build copied src to dist: node headers-random.js, bun headers-random.js. SEED (default: a new
 * one), RESPONSES (20000) */
const crypto = require('crypto');
const http = require('http');
const express = require('../../dist/index.js');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const RESPONSES = Number(process.env.RESPONSES ?? 20000);
const PROGRAMS = 1000;
const AT_ONCE = 8;

const NAMES = ['X-A', 'x-a', 'X-B', 'X-Request-Id', 'Content-Type', 'Cache-Control', 'Vary', 'Set-Cookie',
    'ETag', 'Link', '12', '7', '007', '__proto__', 'constructor', 'X-Powered-By', `X-${'n'.repeat(60)}`];
const VALUES = ['a', 'b', '', 'a value, with a comma', 'José', 'v'.repeat(300), 0, 42, true, null, ['a', 'b'], ['one'], []];
const NOT_NAMES = ['', 'a b', 'ü', undefined, 1];
const NOT_VALUES = [undefined, 'a\nb', '☃', ['a', '\0']];
const METHODS = ['setHeader', 'setHeader', 'setHeader', 'setHeader', 'appendHeader', 'removeHeader', 'getHeader', 'hasHeader', 'push'];

/* Numbers below a limit, the same ones for the same seed (mulberry32) */
function generator(seed) {
    return (limit) => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % limit;
    };
}

const random = generator(SEED);
const pick = (list) => list[random(list.length)];
const listOf = (length, make) => Array.from({ length }, make);

/* A program has a few names, which come again and again. A value that varies is another one each time it runs, and the
 * other responses go on where it waits. A derived call is one on an object made of the response, and such an object may have
 * the first field of all where the program does not begin with one. No writeHead() then: node:http does not keep its fields
 * if they are the first, the layer does */
function makeProgram() {
    const names = listOf(2 + random(6), () => pick(NAMES));
    const makeField = () => ({
        name: random(40) === 0 ? pick(NOT_NAMES) : pick(names),
        value: random(30) === 0 ? pick(NOT_VALUES) : pick(VALUES),
        varies: random(5) === 0
    });
    const first = random(5) === 0 ? [] : [{ method: 'setHeader', name: 'X-Powered-By', value: 'Express' }];
    return [
        ...first,
        ...listOf(random(20), () => ({ method: pick(METHODS), ...makeField(), waits: random(4) === 0, derived: random(8) === 0 })),
        ...listOf(random(3) === 0 ? first.length : 0, () => ({ method: 'writeHead', asArray: random(2) === 0, fields: listOf(random(5), makeField) })),
        { method: 'end', body: pick(['ok', Buffer.from('ok')]) }
    ];
}

function run(res, step, salt) {
    const given = ({ value, varies }) => (varies ? salt : Array.isArray(value) ? [...value] : value);
    try {
        switch (step.method) {
            case 'setHeader':
            case 'appendHeader':
                return res[step.method](step.name, given(step)) === res;
            case 'writeHead': {
                const fields = step.fields.map((field) => [field.name, given(field)]);
                return res.writeHead(200, step.asArray ? fields.flat() : Object.fromEntries(fields)) === res;
            }
            case 'end':
                return res.end(step.body) === res;
            case 'push': {
                /* into the list that a response was given and has */
                const list = res.getHeader(step.name);
                return Array.isArray(list) && list.push(salt);
            }
            default:
                return res[step.method](step.name);
        }
    } catch (err) {
        return err.code;
    }
}

const fieldsOf = (res) => [Object.entries(res.getHeaders()), res.getHeaderNames(), res.getRawHeaderNames()];

const programs = listOf(PROGRAMS, makeProgram);
const heads = [];
let calls = 0;
let failures = 0;

function compare(what, program, ours, theirs) {
    const [got, expected] = [ours, theirs].map((value) => JSON.stringify(value));
    if (got === expected) return;
    if (failures++ < 5) console.error(`Test failed: ${what} of ${JSON.stringify(program)}\n  node:http ${expected}\n  the layer ${got}`);
}

const app = express();
/* a program sets it, or not */
app.disable('x-powered-by');

app.get('/:program/:response', async (req, res) => {
    const program = programs[req.params.program];
    const reference = new http.ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1 });
    reference._keepAliveTimeout = server.keepAliveTimeout;
    const derived = [Object.create(res), Object.create(reference)];
    for (let i = 0; i < program.length; i++) {
        if (program[i].waits) await new Promise(setImmediate);
        const salt = `${req.params.response}-${i}`;
        const [ours, theirs] = program[i].derived ? derived : [res, reference];
        calls++;
        compare(`call ${i}`, program, run(ours, program[i], salt), run(theirs, program[i], salt));
        compare(`the fields after call ${i}`, program, fieldsOf(res), fieldsOf(reference));
        compare(`the fields of the derived object after call ${i}`, program, ...derived.map(fieldsOf));
    }
    /* node:http writes the head along with a body that is text, unless in chunks, and in its encoding */
    const withText = typeof program.at(-1).body === 'string' && !reference.chunkedEncoding;
    heads[req.params.response] = Buffer.from(reference._header, withText ? 'utf8' : 'latin1').toString('latin1');
});

/* the lines that depend on the fields of the program: not the time, and not how the body is framed */
const comparable = (lines) => lines.filter((line) => !/^(?:Date|Content-Length|Transfer-Encoding):/.test(line));

const server = app.listen(0, '127.0.0.1', async () => {
    const agent = new http.Agent({ keepAlive: true });
    const { port } = server.address();
    const get = (path) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, agent }, (response) => response.resume().on('end', () => resolve(response))).on('error', reject);
    });
    let sent = 0;
    let program = 0;
    await Promise.all(listOf(AT_ONCE, async () => {
        while (sent < RESPONSES) {
            const response = sent++;
            /* mostly the one that ran last: what is shared is used, and not only made */
            if (random(20) === 0) program = random(PROGRAMS);
            const ran = programs[program];
            const { rawHeaders } = await get(`/${program}/${response}`);
            const lines = listOf(rawHeaders.length / 2, (unused, i) => `${rawHeaders[2 * i]}: ${rawHeaders[2 * i + 1]}`);
            if (!process.versions.bun) compare('the lines on the wire', ran, comparable(lines), comparable(heads[response].split('\r\n').slice(1, -2)));
            delete heads[response];
        }
    }));
    agent.destroy();
    server.close();
    console.log(`headers-random: ${failures ? 'FAIL' : 'PASS'}, ${calls} calls on ${RESPONSES} responses, ${failures} with another result than on node:http, SEED=${SEED}, ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`}`);
    process.exitCode = failures ? 1 : 0;
});
