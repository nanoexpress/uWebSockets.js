/* Checks src/express/lib/body-parser.js against body-parser as express@5.3.0 resolves it.
 *   express       the tests of Express v5.3.0 for express.json/urlencoded/raw/text, unedited, on the real
 *                 express@5.3.0 over node:http with only those four replaced by the in-house ones
 *   body-parser   the test suite of body-parser at the tag of the resolved version, unedited, its require('..')
 *                 resolved to the in-house module
 *   differential  the same seeded random requests to the reference and to the in-house parsers, over node:http and
 *                 as in-process streams (whose chunks are the same on both sides): same req.body, same errors
 *   charsets      every charset name of iconv-lite: decoded the same, or refused (a charset TextDecoder lacks), all
 *                 names of one charset alike; other names (unknown, spelt otherwise) the same as the reference
 * The suites are cloned with git at their tags into a scratch folder of the OS temp dir. Prints one summary line and
 * exits 1 on any difference.
 *   node tests/express/lib/body-parser.js [express] [body-parser] [differential] [charsets]
 *   BODY_PARSER_CASES   requests over node:http (default 300; ten times as many in-process)
 *   BODY_PARSER_SEED    seed of the random cases (default 1)
 *   BODY_PARSER_VERBOSE list every difference and the refused charset names
 *   BODY_PARSER_MODULE  the module to check instead: that of a build, dist/express/lib/body-parser.js, has the addon
 *                       make the values of express.json() */
'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { isDeepStrictEqual } = require('node:util');
const zlib = require('node:zlib');

const testsDir = path.join(__dirname, '..');
const expressFile = require.resolve('express', { paths: [testsDir] });
const near = (name, file) => require.resolve(name, { paths: [file] });
const referenceFile = near('body-parser', expressFile);
const reference = require(referenceFile);
const mine = require(path.resolve(process.env.BODY_PARSER_MODULE || path.join(__dirname, '../../../src/express/lib/body-parser.js')));
const iconv = require(near('iconv-lite', referenceFile));
const SCRATCH = path.join(os.tmpdir(), 'uws-express-suites');
const VERBOSE = Boolean(process.env.BODY_PARSER_VERBOSE);
const engine = typeof Bun === 'undefined' ? `node ${process.version}` : `bun ${Bun.version}`;

/* ---- the suites ---- */

function fetchSuite(repository, tag) {
    const dir = path.join(SCRATCH, `${repository.replace('/', '_')}@${tag}`);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(SCRATCH, { recursive: true });
        const partial = `${dir}.${process.pid}`;
        execFileSync('git', ['-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--branch', tag,
            `https://github.com/${repository}.git`, partial], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 120000 });
        fs.renameSync(partial, dir);
    }
    return dir;
}

/* requests made by the files under a folder, resolved to other files */
const redirects = [];
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    const from = parent && parent.filename;
    if (from) {
        for (const [dir, table] of redirects) {
            if (from.startsWith(dir) && Object.hasOwn(table, request)) return table[request];
        }
    }
    return resolveFilename.call(this, request, parent, ...rest);
};

/* a module that is not on disk */
function virtualModule(name, exports) {
    const filename = path.join(SCRATCH, `virtual-${name}.js`);
    const module = new Module(filename);
    module.filename = filename;
    module.loaded = true;
    module.exports = exports;
    require.cache[filename] = module;
    return filename;
}

function runMocha(files, explained) {
    const Mocha = require(near('mocha', testsDir));
    const mocha = new Mocha({ reporter: function Quiet() {}, checkLeaks: true });
    for (const file of files) mocha.addFile(file);
    const result = { passed: 0, pending: 0, explained: [], failed: [] };
    return new Promise((resolve) => {
        const runner = mocha.run(() => resolve(result));
        runner.on('pass', () => result.passed++);
        runner.on('pending', () => result.pending++);
        runner.on('fail', (test, error) => {
            const title = test.fullTitle();
            if (Object.hasOwn(explained, title)) result.explained.push(`${title}: ${explained[title]}`);
            else result.failed.push(`${title}: ${error && error.message}`);
        });
    });
}

async function expressSuite() {
    const dir = fetchSuite('expressjs/express', 'v5.3.0');
    const express = require(expressFile);
    Object.assign(express, { json: mine.json, urlencoded: mine.urlencoded, raw: mine.raw, text: mine.text });
    redirects.push([path.join(dir, 'test') + path.sep, { '..': expressFile, supertest: near('supertest', testsDir) }]);
    require(path.join(dir, 'test/support/env.js'));
    return runMocha(['json', 'urlencoded', 'raw', 'text'].map((name) => path.join(dir, `test/express.${name}.js`)), {});
}

async function bodyParserSuite() {
    const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(referenceFile), 'package.json'), 'utf8'));
    const dir = fetchSuite('expressjs/body-parser', `v${version}`);
    redirects.push([path.join(dir, 'test') + path.sep, {
        '..': virtualModule('body-parser', mine),
        'body-parser/json': virtualModule('body-parser-json', mine.json),
        mocha: near('mocha', testsDir),
        supertest: near('supertest-7', testsDir),
        'on-finished': near('on-finished', expressFile),
    }]);
    /* test/utils.js tests normalizeOptions() of body-parser's private lib/utils.js, which has no counterpart */
    const files = ['body-parser', 'json', 'raw', 'text', 'urlencoded'].map((name) => path.join(dir, `test/${name}.js`));
    return runMocha(files, {
        'bodyParser() should throw an error': 'the module exports { json, urlencoded, raw, text }, without the removed bodyParser() generic',
    });
}

/* ---- the random cases ---- */

function random(seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (n) => Math.floor(next() * n);
    return { int, chance: (p) => next() < p, pick: (list) => list[int(list.length)] };
}

const DEFAULT_TYPES = {
    json: 'application/json',
    urlencoded: 'application/x-www-form-urlencoded',
    raw: 'application/octet-stream',
    text: 'text/plain',
};
const TYPE_OPTIONS = [undefined, 'json', 'text', 'urlencoded', 'application/*', 'text/*', '*/*', '+json',
    'application/vnd.api+json', 'Application/JSON', 'html', 'bogus', 'application/', '', [],
    ['application/json', 'text/plain'], ['urlencoded', 'application/x-pairs'], (req) => Boolean(req.headers['x-parse']),
    () => true];
const CONTENT_TYPES = ['application/json', 'application/vnd.api+json', 'application/ld+json', 'text/plain', 'text/html',
    'application/x-www-form-urlencoded', 'application/x-pairs', 'application/octet-stream', 'image/png', 'APPLICATION/JSON',
    ' application/json ', 'application/json;', 'application/', 'json', 'text/plain;;', ''];
/* charsets both decode the same way (the CJK ones on well-formed input) or both refuse */
const CHARSETS = ['utf-8', 'UTF-8', 'utf8', 'utf-16', 'utf-16le', 'utf-16be', 'ucs-2', 'utf-32', 'utf-32be', 'ucs-4le',
    'iso-8859-1', 'latin1', 'us-ascii', 'binary', 'base64', 'hex', 'windows-1252', 'cp1251', 'win1250', 'iso-8859-2',
    'iso-8859-15', 'koi8-r', 'ibm866', 'macintosh', 'maccyrillic', 'iso_8859-1:1987', 'Windows_1252', 'shift_jis',
    'euc-jp', 'gbk', 'gb2312', 'gb18030', 'x-bogus', 'utf-9', 'utf-', ''];
const ENCODINGS = ['identity', 'IDENTITY', 'gzip', 'GZip', 'deflate', 'br', 'zstd', 'gzip, deflate', 'x-compress', ''];
const LIMITS = [undefined, null, 0, 1, 10, 100, 1000, 4096, 20000, '1kb', '2kb', '0.5kb', '10b', '100', ' 2kb', '1 KB',
    'abc', '', NaN, true, -1, Infinity];
const SETUPS = ['consumed', 'late', 'preset', 'setEncoding', 'rewriteLength', 'deleteLength', 'twice'];
const WRONG_LENGTHS = ['0', '1', '20', 'abc', '', ' 5 ', '1e2', '-1', '0x10', '99999999'];
const TEXT_RANGES = [[0x20, 0x7e], [0x20, 0x7e], [0xa0, 0xff], [0x391, 0x3c9], [0x410, 0x44f], [0x3041, 0x30ff],
    [0x4e00, 0x9fa5], [0xac00, 0xd7a3], [0xff01, 0xff5e], [0x1f600, 0x1f64f]];
const zstdCompress = zlib.zstdCompressSync;

const verifiers = [
    () => {},
    (req, res, buf) => { if (buf.includes(0x78)) throw new Error('no x'); },
    (req, res, buf) => { if (buf.length > 20) { const error = new Error('too long'); error.status = 400; throw error; } },
    (req, res, buf) => { if (buf.length % 2) { const error = new Error('odd'); error.type = 'foo.bar'; throw error; } },
    (req, res, buf) => { if (buf.length > 30) throw 'a string'; },
    'not a function',
];

function randomText(r, length) {
    let text = '';
    for (let i = 0; i < length; i++) {
        const [low, high] = r.pick(TEXT_RANGES);
        text += String.fromCodePoint(low + r.int(high - low + 1));
    }
    return text;
}

function randomJson(r, depth) {
    switch (r.int(depth > 2 ? 4 : 7)) {
        case 0: return null;
        case 1: return r.chance(0.5);
        case 2: return r.chance(0.5) ? r.int(2000) - 1000 : (r.int(1e6) - 5e5) / 1000;
        case 3: return randomText(r, r.int(12));
        case 4: return Array.from({ length: r.int(5) }, () => randomJson(r, depth + 1));
        default: {
            const object = {};
            for (let i = r.int(5); i > 0; i--) {
                const key = r.chance(0.1) ? r.pick(['__proto__', 'constructor', '']) : randomText(r, 1 + r.int(6));
                object[key] = randomJson(r, depth + 1);
            }
            return object;
        }
    }
}

function jsonBody(r) {
    let text = JSON.stringify(randomJson(r, 0));
    if (r.chance(0.3)) text = JSON.stringify(randomJson(r, 3));
    switch (r.int(14)) {
        case 0: return '';
        case 1: return r.pick([' ', ' \n', '\t\r\n ', '   ']);
        case 2: return text.slice(0, r.int(text.length + 1));
        case 3: return text + r.pick([',', '}', ' x', '#']);
        case 4: return r.pick(['true', 'false', 'null', '1', '"x"', '  true', '#rue', 'undefined', '   undefined', '{:']);
        case 5: return '\ufeff' + text;
        case 6: return r.pick([' ', '\n']).repeat(r.int(4)) + text;
        case 7: return `{"a":"${'z'.repeat(r.int(400))}"`;
        case 8: return r.pick(["{'a':1}", '[1,]', '{"a":1,}', '{"a" 1}', '[01]', '{"\\u12"}', '"\\x"', 'tru']);
        default: return text;
    }
}

function formKey(r, depth) {
    switch (r.int(8)) {
        case 0: return 'a' + '[x]'.repeat(Math.max(0, depth + r.int(3) - 1));
        case 1: return r.pick(['a[]', 'a[0]', 'a[1]', 'a[100]', 'a[101]', 'a[b]', 'a[b][c]', 'a.b', 'a.b.c', '[', ']', 'a]', '[a', 'a[b']);
        case 2: return r.pick(['__proto__', '__proto__[x]', 'constructor[prototype][x]', 'hasOwnProperty', 'toString', 'utf8']);
        case 3: return r.pick(['%5Ba%5D', 'a%5Bb%5D', 'x+y', 'x%20y', '%zz', '%e2%9c%93', '%C3%A9', '']);
        default: return r.pick(['a', 'b', 'c', 'user', 'name']);
    }
}

function formValue(r) {
    switch (r.int(6)) {
        case 0: return encodeURIComponent(randomText(r, r.int(6)));
        case 1: return r.pick(['%zz', '%e2%82', '%', '+', '%2B', 'a+b', '&#9786;', '%26%2310003%3B', '%E2%9C%93', '%FF', '%e9']);
        case 2: return randomText(r, r.int(4)).replace(/[&=]/g, '');
        default: return r.pick(['1', 'tobi', 'x', '', 'true']);
    }
}

function formBody(r, parameterLimit, depth) {
    const around = typeof parameterLimit === 'number' && parameterLimit < 50 ? parameterLimit : 6;
    const count = r.chance(0.1) ? 0 : Math.max(1, around + r.int(5) - 2);
    const parts = [];
    if (r.chance(0.1)) parts.push(r.pick(['utf8=%E2%9C%93', 'utf8=%26%2310003%3B', 'utf8=x']));
    for (let i = 0; i < count; i++) {
        const key = formKey(r, typeof depth === 'number' && depth < 40 ? depth : 2);
        parts.push(r.chance(0.1) ? key : `${key}=${formValue(r)}`);
    }
    let body = parts.join('&');
    if (r.chance(0.05)) body = r.pick(['&', '&&', '=', '&a=1', 'a=1&']) + body;
    return body;
}

function caseOptions(r, kind) {
    const options = {};
    if (r.chance(0.1)) return r.pick([undefined, null, 'x', 5]);
    if (r.chance(0.25)) options.limit = r.pick(LIMITS);
    if (r.chance(0.2)) options.inflate = r.pick([true, false, undefined]);
    if (r.chance(0.2)) options.type = r.pick(TYPE_OPTIONS);
    if (r.chance(0.15)) options.verify = r.pick(verifiers);
    if (kind === 'json') {
        if (r.chance(0.3)) options.strict = r.pick([true, false, undefined]);
        if (r.chance(0.1)) options.reviver = r.pick([(key, value) => (typeof value === 'number' ? value * 2 : value), 'x']);
        if (r.chance(0.1)) options.defaultCharset = r.pick(['utf-16', 'UTF-8', 'latin1', 'x-bogus']);
    } else if (kind === 'urlencoded') {
        if (r.chance(0.5)) options.extended = r.pick([true, false, undefined, 1, '']);
        if (r.chance(0.3)) options.parameterLimit = r.pick([1, 2, 5, 10, 1000, 1.5, '10', 0, -1, 'abc', Infinity, NaN, 2 ** 31]);
        if (r.chance(0.3)) options.depth = r.pick([0, 1, 2, 5, 32, -1, 'abc', Infinity, 1.5, null, '3']);
        if (r.chance(0.2)) options.charsetSentinel = r.pick([true, false]);
        if (r.chance(0.2)) options.interpretNumericEntities = r.pick([true, false]);
        if (r.chance(0.1)) options.defaultCharset = r.pick(['utf-8', 'iso-8859-1', 'latin1', 'UTF-8']);
    } else if (kind === 'text') {
        if (r.chance(0.3)) options.defaultCharset = r.pick(CHARSETS) || undefined;
    }
    return options;
}

function makeCase(r, id) {
    const kind = r.pick(['json', 'json', 'urlencoded', 'urlencoded', 'raw', 'text']);
    const options = caseOptions(r, kind);
    const headers = [];
    let contentType = r.chance(0.7) ? DEFAULT_TYPES[kind] : r.pick(CONTENT_TYPES);
    const charset = r.pick(CHARSETS);
    let headerCharset = '';
    if (r.chance(0.35)) {
        const parameter = r.pick([`; charset=${charset}`, `; charset="${charset}"`, `;Charset=${charset}`, `; foo=bar; charset=${charset}`,
            `; charset=${charset}; charset=x-bogus`, '; charset=', `; charset = ${charset}`]);
        contentType += parameter;
        headerCharset = parameter === '; charset=' ? '' : charset;
    }
    if (r.chance(0.95)) headers.push(['Content-Type', contentType]);
    if (r.chance(0.1)) headers.push(['X-Parse', '1']);

    /* the body in the charset the parser decodes it with; malformed only where both decode malformed input alike */
    const effectiveCharset = headerCharset || (options && typeof options.defaultCharset === 'string' && options.defaultCharset) || 'utf-8';
    const known = iconv.encodingExists(effectiveCharset);
    const wellFormedOnly = known && iconv.getCodec(effectiveCharset).constructor.name === 'DBCSCodec';
    let text;
    if (kind === 'json') text = jsonBody(r);
    else if (kind === 'urlencoded') text = formBody(r, options && options.parameterLimit, options && options.depth);
    else text = randomText(r, r.chance(0.8) ? r.int(60) : r.int(3000));
    if (r.chance(0.04)) text = text.repeat(1 + r.int(r.chance(0.3) ? 4000 : 200));
    if (r.chance(0.05)) text = '\ufeff' + text;
    let body = iconv.encode(text, known ? effectiveCharset : 'utf-8');
    if (kind === 'raw' || (r.chance(0.1) && !wellFormedOnly)) {
        body = Buffer.from(body);
        for (let i = r.int(4); i > 0 && body.length; i--) body[r.int(body.length)] = r.int(256);
        if (kind === 'raw' && r.chance(0.5)) body = Buffer.from(Array.from({ length: r.int(300) }, () => r.int(256)));
    }

    let wire = body;
    if (r.chance(0.3)) {
        const encoding = r.pick(ENCODINGS);
        headers.push(['Content-Encoding', encoding]);
        const name = encoding.toLowerCase();
        if (name === 'gzip') wire = zlib.gzipSync(body);
        else if (name === 'deflate') wire = zlib.deflateSync(body);
        else if (name === 'br') wire = zlib.brotliCompressSync(body);
        else if (name === 'zstd' && zstdCompress) wire = zstdCompress(body);
        if (wire !== body) {
            switch (r.int(10)) {
                case 0: wire = wire.subarray(0, r.int(wire.length)); break;
                /* Brotli and Zstandard have no checksum: a flipped byte inflates to malformed text */
                case 1: if (!wellFormedOnly) { wire = Buffer.from(wire); wire[r.int(wire.length)] ^= 1 + r.int(255); } break;
                case 2: wire = Buffer.concat([wire, Buffer.from(r.pick(['\0', 'garbage', '\0'.repeat(1024)]))]); break;
                case 3: wire = body; break;
            }
        }
    }

    const framing = r.chance(0.05) ? 'none' : r.chance(0.6) ? 'length' : 'chunked';
    if (framing === 'none') wire = Buffer.alloc(0);
    /* The reference decodes chunk by chunk where the in-house parsers decode the whole body, which differs in two
     * places, so those bodies are not split there: iconv-lite's GB18030 decoder loses the byte after a four-byte
     * sequence split across chunks (CJK bodies come in one piece), and it guesses the byte order of UTF-16 and UTF-32
     * without a BOM from the first chunks that reach 16 or 32 bytes, the in-house parsers from the first 100
     * characters (no split in the first 400 bytes) */
    const guessed = known && /^utf(16|32)$|^ucs4$/.test(iconv._canonicalizeEncoding(effectiveCharset));
    const splits = [];
    for (let at = wellFormedOnly ? wire.length : guessed ? Math.min(400, wire.length) - 1 : 0; at < wire.length;) {
        at += 1 + (r.chance(0.5) ? r.int(64) : r.int(wire.length));
        if (at < wire.length) splits.push(at);
    }
    const abortAt = r.chance(0.05) && framing !== 'none' ? r.int(wire.length + 1) : -1;
    const setup = r.chance(0.2) && abortAt === -1 ? r.pick(SETUPS) : 'none';
    return {
        id,
        kind,
        options,
        method: r.chance(0.9) ? 'POST' : r.pick(['PUT', 'PATCH', 'DELETE', 'GET']),
        headers,
        wire,
        framing,
        splits,
        abortAt,
        setup,
        wrongLength: r.pick(WRONG_LENGTHS),
    };
}

/* ---- running a case on one side ---- */

const als = new AsyncLocalStorage();

function errorSummary(error) {
    if (error === undefined || error === null) return null;
    if (typeof error !== 'object') return { primitive: error };
    const own = {};
    for (const key of Object.keys(error)) own[key] = error[key];
    return {
        ctor: error.constructor && error.constructor.name,
        name: error.name,
        message: error.message,
        status: error.status,
        statusCode: error.statusCode,
        expose: error.expose,
        type: error.type,
        firstLine: String(error.stack).split('\n')[0],
        own,
    };
}

function middlewareOf(module, kase) {
    if (!Object.hasOwn(kase, module === reference ? 'refMiddleware' : 'mineMiddleware')) {
        let middleware;
        try {
            middleware = module[kase.kind](kase.options);
        } catch (error) {
            middleware = { constructionError: errorSummary(error) };
        }
        kase[module === reference ? 'refMiddleware' : 'mineMiddleware'] = middleware;
    }
    return kase[module === reference ? 'refMiddleware' : 'mineMiddleware'];
}

/* Runs the parser of `module` on `req` the way the case says, and calls done(record) once it called next or threw */
function serve(module, kase, req, res, done) {
    const record = { sync: null, calls: 0, thrown: null, error: null, hasBody: null, body: undefined, store: null, events: [] };
    const emit = req.emit;
    req.emit = function (event, ...args) {
        if (record.calls === 0 && (event === 'data' || event === 'end' || event === 'aborted' || event === 'error')) {
            record.events.push(event === 'data' ? args[0].length : event);
        }
        return emit.call(this, event, ...args);
    };
    const middleware = middlewareOf(module, kase);
    const store = {};
    let returned = false;
    const finish = (error) => {
        if (record.calls++ > 0) return;
        record.sync = !returned;
        record.store = als.getStore() === store;
        record.error = errorSummary(error);
        record.hasBody = 'body' in req;
        record.body = req.body;
        done(record);
        if (res) res.end();
    };
    const call = () => als.run(store, () => {
        returned = false;
        try {
            if (kase.setup === 'twice') middleware(req, res, (error) => (error ? finish(error) : middleware(req, res, finish)));
            else middleware(req, res, finish);
        } catch (error) {
            record.thrown = errorSummary(error);
            record.calls++;
            done(record);
            if (res) res.end();
        }
        returned = true;
    });
    switch (kase.setup) {
        case 'consumed': req.on('end', call); req.resume(); return;
        case 'late': setTimeout(call, 5); return;
        case 'preset': req.body = 'preset'; break;
        case 'setEncoding': req.setEncoding('utf8'); break;
        case 'rewriteLength': req.headers['content-length'] = kase.wrongLength; break;
        case 'deleteLength': delete req.headers['content-length']; break;
    }
    call();
}

function headerBlock(kase, path) {
    let head = `${kase.method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n`;
    for (const [name, value] of kase.headers) head += `${name}: ${value}\r\n`;
    if (kase.framing === 'length') head += `Content-Length: ${kase.wire.length}\r\n`;
    if (kase.framing === 'chunked') head += 'Transfer-Encoding: chunked\r\n';
    return head + '\r\n';
}

function framedBody(kase, end) {
    const wire = kase.wire.subarray(0, end);
    if (kase.framing !== 'chunked') return wire;
    const parts = [];
    let from = 0;
    for (const at of [...kase.splits.filter((split) => split < end), wire.length]) {
        if (at > from) parts.push(Buffer.from(`${(at - from).toString(16)}\r\n`), wire.subarray(from, at), Buffer.from('\r\n'));
        from = at;
    }
    if (end === kase.wire.length) parts.push(Buffer.from('0\r\n\r\n'));
    return Buffer.concat(parts);
}

/* one side of a case over node:http: a raw request on its own connection */
function overHttp(server, attempts, module, kase, attempt) {
    /* paths of one length, so that both requests reach their servers in the same chunks */
    const key = `/${module === reference ? 'ref' : 'own'}/${kase.id}/${attempt}`;
    return new Promise((resolve) => {
        let record = null;
        let socketDone = false;
        let timer = null;
        const settle = () => {
            if (record !== null || socketDone) {
                clearTimeout(timer);
                attempts.delete(key);
                resolve(record || { hung: true });
            }
        };
        const entry = {
            module,
            kase,
            received: 0,
            onReceive: null,
            done: (value) => { record = value; if (socketDone) settle(); },
        };
        attempts.set(key, entry);
        const socket = net.connect(server.address().port, '127.0.0.1');
        socket.on('error', () => {});
        socket.resume();
        socket.on('close', () => {
            socketDone = true;
            /* a parser that is still reading gets a grace period after the connection is gone */
            if (record !== null) settle();
            else timer = setTimeout(() => { record = record || { hung: true }; settle(); }, 300);
        });
        const head = headerBlock(kase, key);
        if (kase.abortAt === -1) {
            socket.end(Buffer.concat([Buffer.from(head), framedBody(kase, kase.wire.length)]));
            /* a parser that never calls next leaves the response open */
            setTimeout(() => socket.destroy(), 2000).unref();
            return;
        }
        socket.write(Buffer.concat([Buffer.from(head), framedBody(kase, kase.abortAt)]));
        let waited = 0;
        const abortWhenReceived = () => {
            if ((entry.received >= kase.abortAt && entry.seen) || waited++ > 40) socket.destroy();
            else setTimeout(abortWhenReceived, 5);
        };
        abortWhenReceived();
    });
}

function startServer(attempts) {
    const server = http.createServer((req, res) => {
        const entry = attempts.get(req.url);
        if (!entry) {
            res.end();
            return;
        }
        entry.seen = true;
        const emit = req.emit;
        req.emit = function (event, ...args) {
            if (event === 'data') entry.received += args[0].length;
            return emit.call(this, event, ...args);
        };
        serve(entry.module, entry.kase, req, res, entry.done);
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* one side of a case as an in-process stream: the request is a Readable with headers, fed the same chunks */
function inProcess(module, kase) {
    return new Promise((resolve) => {
        const req = new Readable({ read() {} });
        req.method = kase.method;
        req.url = '/';
        req.headers = {};
        for (const [name, value] of kase.headers) req.headers[name.toLowerCase()] = value;
        if (kase.framing === 'length') req.headers['content-length'] = String(kase.wire.length);
        if (kase.framing === 'chunked') req.headers['transfer-encoding'] = 'chunked';
        let record = null;
        const timer = setTimeout(() => resolve(record || { hung: true }), 1000);
        serve(module, kase, req, null, (value) => {
            record = value;
            clearTimeout(timer);
            resolve(record);
        });
        const end = kase.abortAt === -1 ? kase.wire.length : kase.abortAt;
        const chunks = [];
        let from = 0;
        for (const at of [...kase.splits.filter((split) => split < end), end]) {
            if (at > from) chunks.push(kase.wire.subarray(from, at));
            from = at;
        }
        const feed = () => {
            if (chunks.length) {
                req.push(chunks.shift());
                setImmediate(feed);
            } else if (kase.abortAt === -1) {
                req.push(null);
            } else {
                req.emit('aborted');
                req.destroy();
            }
        };
        setImmediate(feed);
    });
}

const comparable = (record) => (record.hung ? record : { ...record, events: undefined });

async function differential(count, seed) {
    const r = random(seed);
    const attempts = new Map();
    const server = await startServer(attempts);
    const stats = { http: 0, stream: 0, constructionErrors: 0, retried: 0, inconclusive: 0, differences: [] };
    const report = (where, kase, ref, own) => {
        stats.differences.push({ where, kase, ref, own });
        if (VERBOSE || stats.differences.length <= 5) {
            const { kind, options, headers, framing, setup, abortAt } = kase;
            const wire = kase.wire.length <= 200 ? kase.wire.toString('hex') : kase.wire.length;
            console.error(`DIFFERENCE (${where}) case ${kase.id}: ${JSON.stringify({ kind, options, headers, framing, setup, abortAt, wire })}`);
            console.error('  reference:', JSON.stringify(comparable(ref)).slice(0, 2000));
            console.error('  in-house: ', JSON.stringify(comparable(own)).slice(0, 2000));
        }
    };
    const runHttp = async (kase) => {
        for (let attempt = 0; ; attempt++) {
            const [ref, own] = await Promise.all([overHttp(server, attempts, reference, kase, attempt), overHttp(server, attempts, mine, kase, attempt)]);
            if (isDeepStrictEqual(comparable(ref), comparable(own))) return;
            /* different chunks reached the two servers: the same case again */
            if (!isDeepStrictEqual(ref.events, own.events)) {
                if (attempt < 5) {
                    stats.retried++;
                    continue;
                }
                stats.inconclusive++;
                if (VERBOSE) {
                    const { kind, framing, setup, abortAt } = kase;
                    console.error(`inconclusive case ${kase.id}: ${JSON.stringify({ kind, framing, setup, abortAt, length: kase.wire.length })}`
                        + ` chunks ${JSON.stringify(ref.events)} / ${JSON.stringify(own.events)}`);
                }
                return;
            }
            report('node:http', kase, ref, own);
            return;
        }
    };
    const runStream = async (kase) => {
        const [ref, own] = await Promise.all([inProcess(reference, kase), inProcess(mine, kase)]);
        if (!isDeepStrictEqual(comparable(ref), comparable(own))) report('stream', kase, ref, own);
    };
    const total = count * 11;
    let next = 0;
    const worker = async () => {
        while (next < total) {
            const id = next++;
            const kase = makeCase(r, id);
            const refMiddleware = middlewareOf(reference, kase);
            const mineMiddleware = middlewareOf(mine, kase);
            if (refMiddleware.constructionError || mineMiddleware.constructionError) {
                stats.constructionErrors++;
                if (!isDeepStrictEqual(refMiddleware.constructionError, mineMiddleware.constructionError)) {
                    report('options', kase, { constructionError: refMiddleware.constructionError }, { constructionError: mineMiddleware.constructionError });
                }
                continue;
            }
            if (id % 11 === 0) {
                stats.http++;
                await runHttp(kase);
            } else {
                stats.stream++;
                await runStream(kase);
            }
        }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    server.close();
    return stats;
}

/* ---- charsets ---- */

/* names iconv-lite does not have as they are written: unknown ones, other spellings, ones it lacks */
const OTHER_NAMES = ['x-bogus', 'utf-9', 'utf-', 'iso-2022-jp', 'x-user-defined', 'unicode-1-1-utf-8', 'ISO_8859-1:1987',
    'UTF8', 'utf_8', 'Windows-1252', 'latin-1', 'csUTF8', 'Shift-JIS', 'koi8-u', 'big5', 'euc-kr', 'UTF-32', 'UTF-16',
    'ucs-4', 'iso-8859-9', 'ibm437', 'utf-7', 'cesu-8', 'x-mac-greek', '"utf-8"', 'utf-8 ', ''];

/* Every character of a CJK charset in one body, each as bytes iconv-lite decodes to that character alone: all single
 * bytes and pairs, EUC-JP's three-byte codes, GB18030's four-byte ones (those past the BMP sampled). Left out: GB18030's
 * reserved four-byte codes 0x8431A530-0x8F39FE39, which iconv-lite decodes to code points past U+FFFF (TextDecoder,
 * as the standard says, to U+FFFD) */
function cjkCharacters(name) {
    const parts = [];
    const add = (bytes) => {
        const body = Buffer.from(bytes);
        const text = iconv.decode(body, name);
        if (!text.includes('\ufffd') && [...text].length === 1) parts.push(body);
    };
    for (let a = 0; a < 256; a++) add([a]);
    for (let a = 0x80; a < 256; a++) for (let b = 0x30; b < 256; b++) add([a, b]);
    const codec = iconv._canonicalizeEncoding(name);
    if (codec === 'eucjp') for (let b = 0xa1; b < 0xff; b++) for (let c = 0xa1; c < 0xff; c++) add([0x8f, b, c]);
    if (iconv.getCodec(name).gb18030) {
        for (let pointer = 0; pointer < 1237576; pointer = pointer === 39419 ? 189000 : pointer + (pointer < 39420 ? 1 : 97)) {
            const [first, second, third] = [Math.floor(pointer / 12600), Math.floor(pointer / 1260) % 10, Math.floor(pointer / 10) % 126];
            add([0x81 + first, 0x30 + second, 0x81 + third, 0x30 + pointer % 10]);
        }
    }
    return Buffer.concat(parts);
}

function streamRequest(headers, body) {
    const req = new Readable({ read() {} });
    req.headers = headers;
    req.push(body);
    req.push(null);
    return req;
}

/* Every name iconv-lite knows, through the text parser: decoded as iconv-lite decodes it, or refused with 415, all names
 * of one charset alike. Then other names through both text parsers: the same outcome, or refused where the reference
 * decodes. */
async function charsets(seed) {
    const r = random(seed);
    iconv.getCodec('utf8');
    const names = Object.keys(iconv.encodings).filter((name) => !name.startsWith('_') && iconv.encodingExists(name));
    const options = { type: () => true, limit: '10mb' };
    const parsers = new Map([[mine, mine.text(options)], [reference, reference.text(options)]]);
    const decode = (name, body, module = mine) => new Promise((resolve) => {
        const req = streamRequest({ 'content-type': `text/plain; charset=${name}`, 'content-length': String(body.length) }, body);
        parsers.get(module)(req, null, (error) => resolve(error ? { error: errorSummary(error) } : { body: req.body }));
    });
    const result = { same: 0, malformedDiffers: 0, refused: [], differences: [], others: 0, othersRefused: [] };
    const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const byCodec = new Map();
    for (const name of names) {
        const codec = iconv.getCodec(name);
        const { error } = await decode(name, Buffer.from('A'));
        if (!byCodec.has(codec)) byCodec.set(codec, []);
        byCodec.get(codec).push(`${name}=${error ? 'refused' : 'decoded'}`);
        if (error) {
            if (error.type !== 'charset.unsupported') result.differences.push(`${name}: ${JSON.stringify(error)}`);
            result.refused.push(name);
            continue;
        }
        const multiByte = codec.constructor.name === 'DBCSCodec';
        const inputs = [];
        for (let i = 0; i < 8; i++) inputs.push([iconv.encode(randomText(r, 1 + r.int(40)), name), true]);
        inputs.push([allBytes, !multiByte]);
        for (let i = 0; i < 8; i++) inputs.push([Buffer.from(Array.from({ length: 1 + r.int(64) }, () => r.int(256))), !multiByte]);
        let malformed = false;
        for (const [input, mustMatch] of inputs) {
            const expected = iconv.decode(input, name);
            const { body } = await decode(name, input);
            if (body === expected) continue;
            const shown = `${name} ${input.toString('hex').slice(0, 80)}: ${JSON.stringify(expected).slice(0, 60)} != ${JSON.stringify(body).slice(0, 60)}`;
            if (mustMatch) result.differences.push(shown);
            else malformed = true;
        }
        if (malformed) result.malformedDiffers++;
        else result.same++;
    }
    for (const list of byCodec.values()) {
        if (new Set(list.map((entry) => entry.split('=')[1])).size > 1) result.differences.push(`names of one charset treated unlike: ${list.join(' ')}`);
    }
    /* the CJK ones decoded: every character */
    result.cjk = [];
    for (const list of byCodec.values()) {
        const [name, verdict] = list[0].split('=');
        if (verdict !== 'decoded' || iconv.getCodec(name).constructor.name !== 'DBCSCodec') continue;
        const body = cjkCharacters(name);
        const expected = iconv.decode(body, name);
        const { body: own, error } = await decode(name, body);
        if (own === expected) {
            result.cjk.push(`${name} ${[...expected].length}`);
            continue;
        }
        let at = 0;
        while (own !== undefined && at < expected.length && own[at] === expected[at]) at++;
        const shown = error ? JSON.stringify(error) : `from ${at}: ${JSON.stringify(expected.slice(at, at + 8))} != ${JSON.stringify(own.slice(at, at + 8))}`;
        result.differences.push(`${name}: all characters: ${shown}`);
    }
    result.codecs = byCodec.size;
    result.refusedCodecs = [...byCodec.values()].filter((list) => list[0].endsWith('=refused')).length;
    for (const name of OTHER_NAMES) {
        result.others++;
        const known = iconv.encodingExists(name);
        const multiByte = known && iconv.getCodec(name).constructor.name === 'DBCSCodec';
        const inputs = [Buffer.from('A'), Buffer.from('hello, world'), iconv.encode(randomText(r, 30), known ? name : 'utf-8')];
        if (!multiByte) inputs.push(allBytes);
        let refused = false;
        for (const input of inputs) {
            const [expected, own] = [await decode(name, input, reference), await decode(name, input)];
            if (isDeepStrictEqual(expected, own)) continue;
            if (own.error && own.error.type === 'charset.unsupported' && !expected.error) refused = true;
            else result.differences.push(`"${name}" ${input.toString('hex').slice(0, 80)}: ${JSON.stringify(expected).slice(0, 200)} != ${JSON.stringify(own).slice(0, 200)}`);
        }
        if (refused) result.othersRefused.push(name);
    }
    return result;
}

async function main() {
    const parts = process.argv.slice(2);
    const want = (part) => parts.length === 0 || parts.includes(part);
    const count = Number(process.env.BODY_PARSER_CASES || 300);
    const seed = Number(process.env.BODY_PARSER_SEED || 1);
    const summary = [];
    let failed = false;
    const suite = (name, result) => {
        for (const line of result.failed) console.error(`FAIL ${name}: ${line}`);
        if (VERBOSE) for (const line of result.explained) console.error(`explained ${name}: ${line}`);
        failed ||= result.failed.length > 0;
        summary.push(`${name} ${result.passed} passed, ${result.failed.length} failed` +
            (result.explained.length ? `, ${result.explained.length} explained` : '') + (result.pending ? `, ${result.pending} pending` : ''));
    };
    if (want('express')) suite('express v5.3.0', await expressSuite());
    if (want('body-parser')) suite(`body-parser v${require(path.join(path.dirname(referenceFile), 'package.json')).version}`, await bodyParserSuite());
    if (want('differential')) {
        const stats = await differential(count, seed);
        failed ||= stats.differences.length > 0;
        summary.push(`differential (seed ${seed}) ${stats.http} node:http + ${stats.stream} stream cases + ${stats.constructionErrors} option errors, ` +
            `${stats.differences.length} differences` + (stats.retried ? `, ${stats.retried} retried` : '') + (stats.inconclusive ? `, ${stats.inconclusive} inconclusive` : ''));
    }
    if (want('charsets')) {
        const result = await charsets(seed);
        for (const line of result.differences) console.error(`CHARSET DIFFERENCE ${line}`);
        if (VERBOSE) console.error(`refused: ${result.refused.join(' ')}\nother names refused: ${result.othersRefused.join(' ')}`);
        failed ||= result.differences.length > 0;
        summary.push(`charsets: of ${result.same + result.malformedDiffers + result.refused.length} iconv-lite names (${result.codecs} charsets) ` +
            `${result.same + result.malformedDiffers} decoded the same (${result.malformedDiffers} CJK not on malformed input), ` +
            `${result.refused.length} refused (${result.refusedCodecs} charsets); every character of ${result.cjk.join(', ')} the same; of ${result.others} other names ` +
            `${result.othersRefused.length} refused, the rest the same; ${result.differences.length} differences`);
    }
    console.log(`body-parser on ${engine}: ${summary.join('; ')}`);
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
