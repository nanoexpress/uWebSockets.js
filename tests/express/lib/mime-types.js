/* src/express/lib/mime-types.js against mime-types as Express 5.3.0 resolves it: the documented examples,
 * the cases of its test suite, every type and every extension of mime-db, the exported maps, edge
 * cases and a seeded random set. Also: the common types answer without loading mime-db.js, and
 * mime-db.js is what generate-mime-db.js writes. CHECK_SEED and CHECK_SCALE change the random part. */
const path = require('path');
const mimeTypes = require('../../../src/express/lib/mime-types.js');
const { FILE, generate } = require('./generate-mime-db.js');
const reference = require(require.resolve('mime-types', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const outcome = (fn) => {
    try {
        return JSON.stringify(fn());
    } catch (error) {
        return `throws ${error.name}: ${error.message}`;
    }
};

let cases = 0;
let failures = 0;
const fail = (message) => {
    if (++failures <= 10) console.error(message);
};
const check = (what, method, input) => {
    cases++;
    const actual = outcome(() => mimeTypes[method](input));
    const expected = outcome(() => reference[method](input));
    if (actual !== expected) fail(`differs: ${what} ${method}(${outcome(() => input)})\n  expected ${expected}\n  actual   ${actual}`);
};
const checkAll = (what, input) => {
    for (const method of ['lookup', 'contentType', 'charset', 'extension']) check(what, method, input);
};

/* the types most responses use, first, so that nothing else has loaded the table yet: extensions and
 * paths as res.type(), res.sendFile() and req.accepts() look them up, types as res.set() completes them */
const COMMON_PATHS = ['index.html', '/static/app.js', 'img/logo.png', '/a/b/c.json'];
const COMMON_EXTENSIONS = ['html', 'htm', '.html', '.js', 'js', 'mjs', 'css', 'json', '.json', 'txt', 'text', 'md', 'csv',
    'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'pdf', 'zip', 'gz', 'wasm', 'woff', 'woff2', 'ttf', 'otf', 'mp3',
    'mp4', 'webm', 'ogg', 'wav', 'bin'];
const COMMON_TYPES = ['text/html', 'text/html; charset=utf-8', 'application/json', 'application/json; charset=utf-8', 'text/plain', 'TEXT/HTML',
    'application/octet-stream', 'text/javascript', 'application/javascript', 'image/png', 'video/mp4', 'application/x-www-form-urlencoded',
    'multipart/form-data'];
for (const input of COMMON_PATHS) check('common', 'lookup', input);
for (const input of COMMON_EXTENSIONS) for (const method of ['lookup', 'contentType']) check('common', method, input);
for (const input of COMMON_TYPES) for (const method of ['lookup', 'contentType', 'charset']) check('common', method, input);
const table = require.resolve('../../../src/express/lib/mime-db.js');
if (require.cache[table]) fail('the common types loaded mime-db.js');

cases++;
if (generate() !== require('fs').readFileSync(FILE, 'utf8')) fail('src/express/lib/mime-db.js is not what generate-mime-db.js writes: run it');

/* the documented examples of mime-types 3.0.2 */
const DOCUMENTED = [
    ['lookup', 'json', 'application/json'], ['lookup', '.md', 'text/markdown'], ['lookup', 'file.html', 'text/html'],
    ['lookup', 'folder/file.js', 'text/javascript'], ['lookup', 'folder/.htaccess', false], ['lookup', 'cats', false],
    ['contentType', 'markdown', 'text/markdown; charset=utf-8'], ['contentType', 'file.json', 'application/json; charset=utf-8'],
    ['contentType', 'text/html', 'text/html; charset=utf-8'], ['contentType', 'text/html; charset=iso-8859-1', 'text/html; charset=iso-8859-1'],
    ['contentType', path.extname('/path/to/file.json'), 'application/json; charset=utf-8'], ['extension', 'application/octet-stream', 'bin'],
    ['charset', 'text/markdown', 'UTF-8']
];
for (const [method, input, expected] of DOCUMENTED) {
    cases++;
    const actual = mimeTypes[method](input);
    if (actual !== expected) fail(`documented ${method}(${JSON.stringify(input)}) is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
}

/* the test suite of mime-types 3.0.2 */
const SUITE = [
    ['charset', ['application/javascript', 'application/JavaScript', 'application/json', 'application/json; foo=bar', 'application/octet-stream',
        'application/x-bogus', 'text/html', 'TEXT/HTML', 'text/x-bogus', {}, 42, null, true]],
    ['contentType', ['application/json', 'application/json; foo=bar', 'application/x-bogus', 'bogus', '.html', 'html', 'jade', 'json', 'text/html',
        'TEXT/HTML', 'text/html; charset=iso-8859-1', {}, 42, null, true]],
    ['extension', ['application/x-bogus', 'bogus', ' text/html', 'text/html ', 'text/html', 'text/html ; charset=UTF-8', 'text/html; charset=UTF-8 ',
        'text/html; charset=UTF-8', 'text/html;charset=UTF-8', 'text/HTML; charset=UTF-8', {}, 42, null, undefined]],
    ['lookup', ['.bogus', 'bogus', '.config.json', 'C:\\path\\to\\page.html', 'C:\\path\\to\\PAGE.HTML', '.html', 'html', 'HTML', '.js', '.json', '.mp4',
        'page.html', '/path/to/.config.json', '/path/to/file.bogus', '/path/to/.json', '/path/to/json', '/path/to/page.html', 'path/to/page.html',
        'path\\to\\page.html', '/path/to/PAGE.HTML', '.rtf', '.txt', '.xml', 'xml', '.Xml', {}, 42, null, undefined]]
];
for (const [method, inputs] of SUITE) for (const input of inputs) check('suite', method, input);

/* every type and every extension of mime-db */
const db = require(require.resolve('mime-db', { paths: [require.resolve('mime-types', { paths: [require.resolve('express')] })] }));
for (const type of Object.keys(db)) {
    for (const input of [type, type.toUpperCase(), ` ${type}; charset=x`, `${type};q=1`]) checkAll('mime-db type', input);
}
const allExtensions = new Set();
for (const type of Object.keys(db)) for (const name of db[type].extensions || []) allExtensions.add(name);
for (const name of allExtensions) {
    for (const input of [name, `.${name}`, `file.${name}`, `dir/file.${name.toUpperCase()}`, `C:\\dir\\file.${name}`, `/a/.${name}`]) {
        check('mime-db extension', 'lookup', input);
        check('mime-db extension', 'contentType', input);
    }
}

/* the exported maps, in their order */
const describeMap = (map) => Object.keys(map).map((key) => `${key}=${JSON.stringify(map[key])}`).join('\n');
for (const map of ['types', 'extensions']) {
    cases++;
    if (describeMap(mimeTypes[map]) !== describeMap(reference[map])) fail(`the map ${map} differs`);
    if (Object.getPrototypeOf(mimeTypes[map]) !== null) fail(`the map ${map} has a prototype`);
}
cases++;
if (mimeTypes.charsets.lookup('text/html') !== reference.charsets.lookup('text/html')) fail('charsets.lookup differs');

const EDGE = ['', ' ', '.', '..', '...', 'x.', 'x..', '.x.', '/', '//', 'a/', 'html/', 'html\\', 'a/b/', 'dir/.', 'dir/..', '/.html', './.html', 'a.HTML',
    'a.Html', 'a.html.', '.html.', 'a.json/', 'a\\b.json', 'a/b\\c.json', 'a/b.json\\', 'C:', 'C:.json', 'C:\\.json', 'json ', ' json', 'js\n', '\tjson',
    'a b.html', 'html; x', 'a.html?x=1', 'a.html#f', 'é.html', 'file.ÉXE', 'file.K', 'x.İ', '\u{1f600}.png', 'constructor', '__proto__', 'toString',
    'hasOwnProperty', 'text/', 'text/x', 'TeXt/x', 'text', 'TEXT/', 'text /x', ' text/plain', '\ttext/plain', '\u00a0text/plain', '\u2028text/plain',
    '\ufefftext/plain', '\u3000text/plain', 'text/plain\u00a0;x', 'text/plain\u200b', '\u180etext/plain', 'text/plain;charset=x', 'text/plain charset',
    'application/json;CHARSET=x', 'application/jsonx', 'application/JSON', 'image/PNG', 'audio/mpeg ', 'text/html\n', 'a/b;c', ';', ' ; ', 'te\u212At/x',
    'text/marKdown', 'application/news-checkgroups', 'application/prs.cyn; x', 'application/vnd.fdsn.stationxml+xml', 'text/vtt', 'TEXT/VTT'];
for (const input of EDGE) checkAll('edge', input);
for (const input of [undefined, null, 0, 1, true, false, {}, [], ['html'], NaN, Symbol('x'), new String('html')]) checkAll('non-string', input);

const PIECES = ['html', 'json', 'js', 'png', 'txt', 'mp4', 'xml', 'bogus', 'HTML', 'Json', '.', '.', '/', '\\', ' ', '\t', '\u00a0', '\u2003', ';',
    'charset', '=utf-8', 'text/', 'application/', 'image/', 'x-', '+xml', 'a', 'K', 'é', '..', 'C:'];
const ROUNDS = 50000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    let input = '';
    for (let n = 1 + Math.floor(random() * 6); n > 0; n--) input += pick(PIECES);
    checkAll('random', input);
}

/* the maps are the data: a change shows in what the functions return */
for (const module of [mimeTypes, reference]) {
    module.types.html = 'text/x-changed';
    module.types.zzz = 'application/x-zzz';
    module.extensions['text/html'] = ['page'];
}
for (const input of ['html', 'a.html', 'zzz', 'text/html']) checkAll('changed map', input);

console.log(`mime-types: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
