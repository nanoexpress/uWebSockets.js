/* Random forms (multipart/form-data) for the tests of the parsers: what browsers and clients send, what nobody should, and
 * what comes of both when bytes of them are changed. The same forms for a seed everywhere */
'use strict';

/* mulberry32 */
let state = 0;
const setSeed = (seed) => {
    state = seed;
};

function random() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const below = (n) => Math.floor(random() * n);
const chance = (p) => random() < p;
const pick = (list) => list[below(list.length)];

const BOUNDARIES = ['b', 'b', 'b', '----WebKitFormBoundary7MA4YWxkTrZu0gW', '--------------------------415832947582934', 'x-y', '-', '--', '',
    'a b', "0'()+_,-./:=?", 'x'.repeat(70), 'y'.repeat(300), '\xe9', 'bb'];
const NAMES = ['a', 'a', 'b', 'c', 'title', 'f', 'f', 'g', 'a[b]', 'a[b]', 'a[b][c]', 'a[0]', 'a[1]', 'a[7]', 'a[]', 'a[]', 'b[0][x]', 'b[0][y]', 'b[][x]', 'a[b][]',
    'a[b', 'a]b', '[a]', '[]', 'a[][]', 'd[4294967294]', 'd[]', 'a[4294967295]', 'a[99999999999999999999999]', 'a[0]x', 'a[b]c[d]', '__proto__', 'a[__proto__]',
    '__proto__[x]', 'constructor', 'a[constructor][prototype]', 'toString', 'a[length]', 'a[push]', 'a[-1]', 'a[1.5]', 'a[ ]', 'a b', '0', '1', '7', '0[x]', 'a[01]',
    '\xe9', 'caf\xc3\xa9', '\xff\xfe', '\u0000', '%22', 'a%0d%0Ab', '50%', '%2', 'a%5Bb%5D', 'q"q', 'back\\slash', 'x\\', "it's", 'a;b', 'a=b', ' lead', 'trail ', 'n'.repeat(40),
    'a[16]', 'a[40]', 'a[1000]', 'a[1000]', 'a[1000][30][x]', 'b[500][x]', 'a[b][300][]', 'n'.repeat(300), `a${'[b]'.repeat(100)}`, `a${'[77]'.repeat(100)}`];
const FILENAMES = ['x.txt', 'x.txt', 'photo.jpg', 'C:\\Users\\me\\photo.jpg', '/etc/passwd', '../../up.txt', '..', '.', 'a/', 'a\\', '', '', 'q"uote.txt', '%22q%22.txt', 'r\xe9sum\xe9.pdf',
    'caf\xc3\xa9.txt', '\xf0\x9f\x98\x80.png', '50%.pdf', 'a;b=c.txt', 'x'.repeat(300)];
const CHARSETS = ['utf-8', 'UTF-8', 'utf8', 'iso-8859-1', 'ISO-8859-1', 'windows-1252', 'us-ascii', 'utf-16le', 'ucs2', 'base64', 'iso-8859-2', 'bogus', ''];
const TYPES = ['text/plain', 'image/png', 'application/octet-stream', 'Application/Octet-Stream', 'text/plain; charset=utf-8', 'text/plain; charset="utf-8"', 'TEXT/HTML;Charset=latin1',
    'text', 'text/', '/plain', 'text/plain;', 'text/plain; charset', 'text/plain; charset=', ' text/plain', 'text/plain ; a=b ;c="d\\"e\\x"', 'text/plain;a=b;charset=utf-8;charset=latin1', ''];

const quoted = (text) => '"' + text.replace(/["\\]/g, (char) => (chance(0.7) ? '\\' + char : char)) + '"';
const blank = () => pick(['', '', '', ' ', '\t', '  ']);

function parameterValue(text) {
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(text) && chance(0.3)) return text;
    return quoted(text);
}

function extendedValue(text) {
    const charset = chance(0.7) ? 'UTF-8' : pick(CHARSETS);
    const value = [...Buffer.from(text, 'latin1')].map((byte) => (chance(0.5) && /[A-Za-z0-9.]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte)
        : '%' + byte.toString(16).padStart(2, '0')[chance(0.5) ? 'toUpperCase' : 'toLowerCase']())).join('');
    return `${charset}'${pick(['', '', 'en'])}'${chance(0.05) ? value + pick(['%', '%4', '%zz', "'", '(']) : value}`;
}

function disposition(isFile) {
    let value = pick(['form-data', 'form-data', 'form-data', 'form-data', 'form-data', 'form-data', 'Form-Data', 'attachment', 'form-data ', '']);
    if (chance(0.97)) value = 'form-data';
    const parameters = [];
    if (chance(0.98)) parameters.push(`name=${parameterValue(pick(NAMES))}`);
    if (isFile) {
        if (chance(0.95)) parameters.push(`${chance(0.05) ? 'FileName' : 'filename'}=${parameterValue(pick(FILENAMES))}`);
        if (chance(0.1)) parameters.push(`filename*=${extendedValue(pick(FILENAMES))}`);
    }
    if (chance(0.03)) parameters.push(pick(['name=again', 'name*=utf-8\'\'ext', 'x=y', 'x', 'x=', '=y', 'x="', 'filename*=', "filename*=utf-8''", 'filename=', 'x=\xe9', 'x="\xe9"', '*=a\'\'b', 'x="\u0001"']));
    if (chance(0.1)) parameters.reverse();
    for (const parameter of parameters) value += `${blank()};${chance(0.9) ? ' ' : blank()}${parameter}`;
    return chance(0.02) ? value + pick([' ', '\t', ';', '; ', '\x7f', ' x']) : value;
}

function cased(name) {
    const way = below(10);
    return way === 0 ? name.toLowerCase() : way === 1 ? name.toUpperCase() : name;
}

function fold(value) {
    return chance(0.03) ? value.replace(/; ?/, () => ';\r\n' + pick([' ', '\t', '  '])) : value;
}

function partHeader(isFile) {
    const lines = [];
    if (chance(0.985)) lines.push(`${cased('Content-Disposition')}:${chance(0.9) ? ' ' : blank()}${fold(disposition(isFile))}`);
    if (chance(isFile ? 0.8 : 0.1)) lines.push(`${cased('Content-Type')}:${chance(0.9) ? ' ' : blank()}${chance(0.2) ? `text/plain; charset=${pick(CHARSETS)}` : pick(TYPES)}`);
    if (chance(0.08)) lines.push(`${cased('Content-Transfer-Encoding')}: ${pick(['binary', 'BASE64', '8bit', ''])}`);
    if (chance(0.05)) lines.push(`X-Other: ${'v'.repeat(below(200))}`);
    if (chance(0.02)) lines.push(lines[below(lines.length)] ?? 'a: b');
    if (chance(0.01)) lines.push(pick(['no colon', ': no name', 'sp ace: x', 'x: \u0001', 'x:', 'x: \x7f', '\tx: y']));
    /* at the limit of 16 kB for all of the header, and of 2000 lines */
    if (chance(0.004)) lines.push(`X-Long: ${'l'.repeat(16200 + below(260))}`);
    if (chance(0.002)) lines.splice(below(2), 0, ...Array(1985 + below(30)).fill('a:'));
    if (chance(0.1)) lines.reverse();
    return lines.map((line) => line + '\r\n').join('');
}

function content(boundary) {
    const way = below(20);
    if (way < 9) return pick(['', '1', 'value', 'two words', 'caf\xc3\xa9', '\xe9\xff', '\r', '\n', '\r\n', '-', '--', '\u0000', '\r\n--', '"', 'x'.repeat(below(40))]);
    if (way < 14) {
        /* what looks like a boundary and its beginnings */
        const delimiter = `\r\n--${boundary}`;
        let text = '';
        for (let i = below(6); i >= 0; i--) {
            text += pick([delimiter.slice(0, below(delimiter.length)), `--${boundary}`, `\n--${boundary}`, '\r', '\r\r\n', delimiter.slice(0, -1) + 'x', 'abc', '-', '\r\n-']);
        }
        return text;
    }
    if (way < 19) return Buffer.from(Array.from({ length: below(120) }, () => below(256))).toString('latin1');
    return 'z'.repeat(below(chance(0.05) ? 200000 : 3000));
}

function form(boundary) {
    let body = chance(0.05) ? pick(['\r\n', 'preamble\r\n', 'preamble', '--', '\r\n\r\n', 'a: b\r\n\r\n']) : '';
    const parts = chance(0.03) ? 0 : 1 + below(chance(0.1) ? 14 : 5);
    for (let i = 0; i < parts; i++) {
        const isFile = chance(0.4);
        body += `--${boundary}${chance(0.98) ? '\r\n' : pick(['\n', '', ' \r\n', '-\r\n', '\r', '-', '\r\r\n', '--\r\n'])}`;
        body += partHeader(isFile);
        if (chance(0.98)) body += '\r\n';
        body += content(boundary);
        if (chance(0.985)) body += '\r\n';
    }
    body += chance(0.96) ? `--${boundary}--` : pick(['', `--${boundary}`, `--${boundary}-`, `--${boundary}-\r\n--${boundary}--`, '--']);
    if (chance(0.7)) body += '\r\n';
    if (chance(0.03)) body += pick(['epilogue', `\r\n--${boundary}\r\n`, `--${boundary}\r\n${partHeader(false)}\r\nlate\r\n--${boundary}--`, '\r\n\r\n']);
    const bytes = Buffer.from(body, 'latin1');
    if (chance(0.06)) return bytes.subarray(0, below(bytes.length + 1));
    if (chance(0.04)) for (let i = below(3); i >= 0 && bytes.length > 0; i--) bytes[below(bytes.length)] = pick([0x0d, 0x0a, 0x2d, 0x22, 0x3b, 0x5c, 0x00, 0xff, below(256)]);
    return bytes;
}

function contentTypeOf(boundary) {
    if (chance(0.01)) {
        return pick(['multipart/form-data', 'multipart/mixed; boundary=b', 'multipart/form-data; boundary', 'multipart/form-data; boundary=', 'multipart/form-data; boundary="b', 'text/plain',
            'multipart/form-data; boundary = b', 'multipart/form-data;;boundary=b', 'multipart/form-data; x="\\\u0007"; boundary=b', 'Multipart/Form-Data; BOUNDARY=b', 'multipart/form-data; boundary=b ',
            'multipart/form-data;boundary=b;boundary=c', 'multipart/form-data; boundary=b; charset=utf-8', 'multipart/form-data; boundary="b\\"c"', 'multipart/form-data; ', 'multipart/form-data ;boundary=b']);
    }
    if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(boundary) && chance(0.9)) return `multipart/form-data; boundary=${boundary}`;
    return `multipart/form-data; boundary="${boundary}"`;
}

/* The pieces a body comes in */
function split(body) {
    const way = below(10);
    if (way < 3 || body.length < 2) return [body];
    const pieces = [];
    if (way === 3 && body.length < 1500) {
        for (let i = 0; i < body.length; i++) pieces.push(body.subarray(i, i + 1));
        return pieces;
    }
    if (way < 6) {
        const at = below(body.length + 1);
        return [body.subarray(0, at), body.subarray(at)].filter((piece) => piece.length > 0);
    }
    for (let from = 0; from < body.length;) {
        const to = Math.min(body.length, from + 1 + below(way === 6 ? 30 : way === 7 ? 300 : Math.ceil(body.length / 2)));
        pieces.push(body.subarray(from, to));
        from = to;
    }
    return pieces;
}

module.exports = { setSeed, below, chance, pick, BOUNDARIES, NAMES, CHARSETS, form, contentTypeOf, split };
