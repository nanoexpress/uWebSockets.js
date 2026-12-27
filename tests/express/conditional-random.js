/* Conditional requests to the Express layer next to the same ones to Express: random requests with If-None-Match,
 * If-Modified-Since, Cache-Control and other fields that begin with "if-", in several spellings, some twice, to
 * handlers that answer with res.json(), res.send() and res.sendStatus(), with a tag of their own, without one, with a
 * date, in a later tick, or that read the headers or ask req.fresh first. The status line, the fields (but Date and
 * Keep-Alive, and not their order: the layer writes those that uWS makes behind the others) and the body are compared.
 *
 * The layer finds the three fields that matter in one pass over the headers it keeps as a string, and only for a
 * request that has one beginning with "if-" (conditionsOf() and sendsTagged() in src/express/http.js). After the build
 * copied src to dist: node conditional-random.js. SEED (default: a new one), REQUESTS (4000) */
const crypto = require('crypto');
const net = require('net');

const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const REQUESTS = Number(process.env.REQUESTS ?? 4000);
const AT_ONCE = 8;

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

const BODY = { id: 1, name: 'Ada', tags: ['a', 'b'] };
const TEXT = 'Hello, world';
const MODIFIED = 'Thu, 01 Jan 2026 00:00:00 GMT';
const tagOf = (body, weak) => `${weak ? 'W/' : ''}"${Buffer.byteLength(body).toString(16)}-${crypto.createHash('sha1').update(body).digest('base64').slice(0, 27)}"`;
const JSON_TAG = tagOf(JSON.stringify(BODY), true), TEXT_TAG = tagOf(TEXT, true);
const TAGS = [JSON_TAG, TEXT_TAG, tagOf(JSON.stringify(BODY), false), tagOf(TEXT, false), 'W/"x"', '"y"', '*', '', ' ', 'garbage',
    `"a", ${TEXT_TAG}`, `${JSON_TAG} , "b"`, `${JSON_TAG.slice(2)}`, `"y","z"`];
const DATES = ['Fri, 01 Jan 2100 00:00:00 GMT', 'Mon, 01 Jan 1990 00:00:00 GMT', MODIFIED, 'nonsense', ''];
const CONTROLS = ['no-cache', 'max-age=0', 'no-store, no-cache', 'NO-CACHE', 'private', ''];
const PATHS = ['/json', '/text', '/bytes', '/status', '/dated', '/own', '/untagged', '/untagged/dated', '/read', '/fresh', '/later', '/created', '/missing', '/empty'];

function application(express) {
    const app = express();
    app.get('/json', (req, res) => res.json(BODY));
    app.get('/text', (req, res) => res.type('text').send(TEXT));
    app.get('/bytes', (req, res) => res.send(Buffer.from(TEXT)));
    app.get('/status', (req, res) => res.sendStatus(200));
    app.get('/dated', (req, res) => res.set('Last-Modified', MODIFIED).json(BODY));
    app.get('/own', (req, res) => res.set('ETag', '"y"').send(TEXT));
    app.get('/read', (req, res) => {
        const seen = req.headers['if-none-match'];
        res.json({ seen: seen === undefined ? null : seen, since: req.get('If-Modified-Since') ?? null, fresh: req.fresh });
    });
    app.get('/fresh', (req, res) => {
        res.set('ETag', TEXT_TAG);
        const fresh = req.fresh;
        res.json({ fresh, stale: req.stale });
    });
    app.get('/later', (req, res) => setImmediate(() => res.json(BODY)));
    app.get('/created', (req, res) => res.status(201).json(BODY));
    app.get('/missing', (req, res) => res.status(404).json(BODY));
    app.get('/empty', (req, res) => res.status(204).send(TEXT));
    app.post('/json', (req, res) => res.json(BODY));
    app.head('/json', (req, res) => res.json(BODY));
    const untagged = express();
    untagged.disable('etag');
    untagged.get('/', (req, res) => res.send(TEXT));
    untagged.get('/dated', (req, res) => res.set('Last-Modified', MODIFIED).send(TEXT));
    app.use('/untagged', untagged);
    return app;
}

function request() {
    const method = random(10) === 0 ? pick(['POST', 'HEAD']) : 'GET';
    const path = method === 'GET' ? pick(PATHS) : '/json';
    const fields = [];
    const times = () => (random(7) === 0 ? 2 : 1);
    if (random(10) < 7) for (let i = times(); i > 0; i--) fields.push(`${pick(['If-None-Match', 'if-none-match', 'IF-NONE-MATCH'])}: ${pick(TAGS)}`);
    if (random(10) < 4) for (let i = times(); i > 0; i--) fields.push(`${pick(['If-Modified-Since', 'if-modified-since'])}: ${pick(DATES)}`);
    if (random(10) < 3) for (let i = times(); i > 0; i--) fields.push(`${pick(['Cache-Control', 'cache-control'])}: ${pick(CONTROLS)}`);
    if (random(5) === 0) fields.push(`${pick(['If-Match', 'If-Unmodified-Since', 'If-Range', 'If', 'If-'])}: ${pick(TAGS.concat(DATES))}`);
    if (random(10) < 3) fields.push('Accept: text/html', 'User-Agent: test');
    for (let i = fields.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [fields[i], fields[j]] = [fields[j], fields[i]];
    }
    if (method === 'POST') fields.push('Content-Length: 0');
    return [`${method} ${path} HTTP/1.1`, 'Host: localhost', ...fields, 'Connection: close', '', ''].join('\r\n');
}

/* What a server answers, in a form that can be compared */
const answer = (port, text) => new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (part) => (data += part));
    socket.on('error', (err) => resolve(`error: ${err.code}`));
    socket.on('close', () => {
        const end = data.indexOf('\r\n\r\n');
        if (end === -1) return resolve(`no head: ${JSON.stringify(data)}`);
        const [status, ...fields] = data.slice(0, end).split('\r\n');
        resolve([status, ...fields.filter((field) => !/^(date|keep-alive):/i.test(field)).sort()].join('\n') + '\n\n' + data.slice(end + 4));
    });
    socket.end(text);
});

const listening = (app) => new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
});

(async () => {
    const [layer, reference] = await Promise.all([application(require('../../dist/index.js')), application(require('express'))].map(listening));
    let asked = 0, failures = 0;
    const statuses = {};
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (asked < REQUESTS) {
            asked++;
            const text = request();
            const [ours, theirs] = await Promise.all([layer, reference].map((server) => answer(server.address().port, text)));
            const status = ours.slice(9, 12);
            statuses[status] = (statuses[status] || 0) + 1;
            if (ours !== theirs && ++failures <= 5) console.log(`answered otherwise:\n${text.trimEnd()}\n-- the layer:\n${ours}\n-- Express:\n${theirs}\n`);
        }
    }));
    layer.close();
    reference.close();
    console.log(`conditional-random: ${failures ? 'FAIL' : 'PASS'}, ${REQUESTS} requests, ${failures} answered otherwise than by Express, statuses ${JSON.stringify(statuses)}, SEED=${SEED}, ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`}`);
    process.exitCode = failures ? 1 : 0;
})();
