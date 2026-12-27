'use strict';

/* The differences between the two sides that are accepted, and only these. Each belongs to the
 * transport or to the run, not to Express. Anything else that differs is reported. The children
 * also share one frozen clock, one seeded randomness and one process id (environment.js), so that
 * what an application makes of them is equal without a rule here */

const zlib = require('zlib');

const RULES = [
    {
        name: 'ports',
        reason: 'The ports the servers listen on and the client connects from are given by the system on each run. '
            + 'Each is written as its role and its number in the order the scenario opened them (<server-port:1>, <client-port:2>)',
    },
    {
        name: 'date',
        reason: 'The Date field is stamped by the server with the moment it answers: node:http from the system clock, uWS from '
            + 'its own timer. Its value is written <date> when it is a valid IMF-fixdate; whether it is there is still compared',
    },
    {
        name: 'keep-alive announcement under Bun',
        reason: 'An HTTP/1.1 connection persists unless a side says close (RFC 9112 9.3). node:http still announces it on every response '
            + 'to an HTTP/1.1 request, with its idle timeout (Connection: keep-alive, Keep-Alive: timeout=5), and so does the layer, '
            + 'but Bun.serve does not. With the target under Bun these two fields are dropped on such responses; Connection: close is '
            + 'compared, and so is whether a connection stays usable',
    },
    {
        name: 'position and spelling of the fields of the transport',
        reason: 'Date, Connection, Keep-Alive, Content-Length and Transfer-Encoding are written by the server itself: node:http puts '
            + 'Content-Length where the application set it, spelled as it was set, and its own fields after those of the application; '
            + 'uWS writes all of them after those of the application, in its own spelling. They are compared by lower-case name and '
            + 'value, after the other fields, whose order and spelling are compared',
    },
    {
        name: 'order and spelling of the fields under Bun',
        reason: 'Bun writes a response from a Headers object, which puts the fields it knows (Content-Type, ETag, ...) ahead of the '
            + 'others and spells their names its own way (Cache-Control, set-cookie), whatever the application set; the order of fields '
            + 'with different names carries no meaning (RFC 9110 5.3), nor does the case of a name (RFC 9110 5.1). With the target under '
            + 'Bun, the fields of both sides are compared by lower-case name, sorted; the order of the values of one name still counts',
    },
    {
        name: 'chunked by the reference, sized by the target',
        reason: 'When the head goes out before the body is known (writeHead, flushHeaders, a first write) and the application declared '
            + 'no length, node:http frames the body chunked; uWS, given the whole body at end(), may send it with Content-Length '
            + 'instead. Accepted in that direction only, when the bodies are equal (decoded, if compressed) and the length is theirs: a '
            + 'length on the reference side, or chunks on the target side, is still a difference',
    },
    {
        name: 'compressed bodies',
        reason: 'A body with Content-Encoding gzip, deflate or br is compared decoded, as every client reads it: the compressed bytes '
            + 'depend on the zlib and brotli of the engine (Bun has its own) and on how the writes were split into flushes. A '
            + 'Content-Length that counted the compressed bytes is written <compressed length>',
    },
    {
        name: 'stack frames',
        reason: 'A stack, as finalhandler and errorhandler send it in development or an application logs it, lists the functions and '
            + 'files of the implementation that runs. Its "at ..." lines are removed (the first line, with the message, stays); a '
            + 'Content-Length that counted them is written <length without the frames>',
    },
];

const TRANSPORT_FIELDS = new Set(['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding']);
const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/* "at ..." lines of a stack: plain, inside a JSON string, as finalhandler and errorhandler render them in HTML */
const STACK_FRAMES = [
    /\n[ \t]+at [^\n]*/g,
    /\\n[ \t]+at (?:[^"\\]|\\[^n])*/g,
    /<br>(?: &nbsp;)+at [^<]*/g,
    /<li>(?: &nbsp;| )*at [^<]*<\/li>/g,
];

function mapStrings(value, fn) {
    if (typeof value === 'string') return fn(value);
    if (Array.isArray(value)) return value.map((each) => mapStrings(each, fn));
    if (value !== null && typeof value === 'object') {
        const result = {};
        for (const key of Object.keys(value)) result[key] = mapStrings(value[key], fn);
        return result;
    }
    return value;
}

function replacePorts(transcript) {
    const tokens = new Map();
    /* null: a server on a path, a client that never connected */
    transcript.ports.server.forEach((port, i) => port !== null && tokens.set(port, `<server-port:${i + 1}>`));
    transcript.ports.client.forEach((port, i) => port !== null && tokens.set(port, `<client-port:${i + 1}>`));
    if (tokens.size === 0) return (value) => value;
    const pattern = new RegExp(`(?<![0-9])(${[...tokens.keys()].join('|')})(?![0-9])`, 'g');
    const inString = (string) => string.replace(pattern, (port) => tokens.get(Number(port)));
    const walk = (value) => {
        if (typeof value === 'number') return tokens.get(value) ?? value;
        if (typeof value === 'string') return inString(value);
        if (Array.isArray(value)) return value.map(walk);
        if (value !== null && typeof value === 'object') {
            const result = {};
            for (const key of Object.keys(value)) result[key] = walk(value[key]);
            return result;
        }
        return value;
    };
    return walk;
}

function withoutFrames(string) {
    return STACK_FRAMES.reduce((result, pattern) => result.replace(pattern, ''), string);
}

function bodyBytes(body) {
    return body.text !== undefined ? Buffer.from(body.text, 'utf8') : Buffer.from(body.base64, 'base64');
}

function asBody(bytes) {
    const string = bytes.toString('utf8');
    return Buffer.from(string, 'utf8').equals(bytes) ? { text: string } : { base64: bytes.toString('base64') };
}

function setField(headers, name, value) {
    for (const pair of headers) if (pair[0].toLowerCase() === name) pair[1] = value;
}

function field(headers, name) {
    const pair = headers.find(([key]) => key.toLowerCase() === name);
    return pair === undefined ? undefined : pair[1];
}

function decode(coding, bytes) {
    switch (coding) {
        case 'gzip':
        case 'x-gzip':
            return zlib.gunzipSync(bytes);
        case 'deflate':
            try {
                return zlib.inflateSync(bytes);
            } catch {
                return zlib.inflateRawSync(bytes);
            }
        case 'br':
            return zlib.brotliDecompressSync(bytes);
    }
    return undefined;
}

const order = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

function response(entry, bun) {
    if (entry.headers === undefined) return entry;
    let headers = entry.headers.map((pair) => pair.slice());
    let body = entry.body;

    /* date */
    for (const pair of headers) if (pair[0].toLowerCase() === 'date' && IMF_FIXDATE.test(pair[1])) pair[1] = '<date>';

    /* keep-alive announcement under Bun */
    if (bun && / HTTP\/1\.1$/.test(entry.request || '')) {
        headers = headers.filter(([name, value]) => {
            const key = name.toLowerCase();
            return key !== 'keep-alive' && !(key === 'connection' && value.toLowerCase() === 'keep-alive');
        });
    }

    /* compressed bodies */
    const coding = (field(headers, 'content-encoding') || '').toLowerCase().trim();
    if (coding && body && !entry.incomplete) {
        const raw = bodyBytes(body);
        let decoded;
        try {
            decoded = decode(coding, raw);
        } catch (err) {
            decoded = undefined;
            body = { ...body, decodeError: err.code || err.message };
        }
        if (decoded !== undefined) {
            body = asBody(decoded);
            if (field(headers, 'content-length') === String(raw.length)) setField(headers, 'content-length', '<compressed length>');
        }
    }

    /* stack frames */
    if (body && body.text !== undefined) {
        const text = withoutFrames(body.text);
        if (text !== body.text) {
            if (field(headers, 'content-length') === String(Buffer.byteLength(body.text))) setField(headers, 'content-length', '<length without the frames>');
            body = { text };
        }
    }

    /* position and spelling of the fields of the transport */
    const own = headers.filter(([name]) => !TRANSPORT_FIELDS.has(name.toLowerCase()));
    const transport = headers.filter(([name]) => TRANSPORT_FIELDS.has(name.toLowerCase())).map(([name, value]) => [name.toLowerCase(), value]);
    transport.sort((a, b) => order(a[0], b[0]));

    /* order and spelling of the fields under Bun */
    const fields = bun ? own.map(([name, value]) => [name.toLowerCase(), value]).sort((a, b) => order(a[0], b[0])) : own;

    return { ...entry, headers: [...fields, ...transport], ...(body === undefined ? {} : { body }) };
}

/* chunked by the reference, sized by the target */
function framing(reference, target) {
    const field = (entry, name) => entry.headers.filter(([key]) => key === name);
    for (let i = 0; i < Math.min(reference.exchanges.length, target.exchanges.length); i++) {
        const a = reference.exchanges[i];
        const b = target.exchanges[i];
        if (a.headers === undefined || b.headers === undefined || JSON.stringify(a.body) !== JSON.stringify(b.body)) continue;
        const chunked = field(a, 'transfer-encoding');
        const sized = field(b, 'content-length');
        if (chunked.length !== 1 || chunked[0][1] !== 'chunked' || field(a, 'content-length').length !== 0) continue;
        const exact = sized.length === 1 && (sized[0][1] === String(bodyBytes(b.body).length) || sized[0][1] === '<compressed length>');
        if (!exact || field(b, 'transfer-encoding').length !== 0) continue;
        a.headers = a.headers.filter((pair) => pair !== chunked[0]);
        b.headers = b.headers.filter((pair) => pair !== sized[0]);
    }
}

/* The parts of a transcript that are compared, with the rules applied */
function normalizeOne(transcript, bun) {
    const ports = replacePorts(transcript);
    const result = {
        exchanges: transcript.exchanges.map((entry) => response(ports(entry), bun)),
        records: mapStrings(ports(transcript.records), withoutFrames),
    };
    if (transcript.error !== undefined) result.error = mapStrings(ports(transcript.error), withoutFrames);
    if (transcript.crashed !== undefined) result.crashed = transcript.crashed;
    return result;
}

/* Both sides of a scenario, normalized */
function normalize(reference, target) {
    const bun = /^bun/.test(target.engine);
    const a = normalizeOne(reference, bun);
    const b = normalizeOne(target, bun);
    framing(a, b);
    return [a, b];
}

module.exports = { RULES, normalize };
