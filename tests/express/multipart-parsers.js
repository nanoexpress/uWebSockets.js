/* The two parsers of multipart/form-data beside each other, the one in JavaScript (src/express/lib/multipart-parser.js) and
 * the one of the addon (src/MultipartParser.h, from dist/): on random and on broken bodies, whole and in pieces, both have to
 * call the same with the same.
 *
 *   node tests/express/multipart-parsers.js [bodies] [seed]
 *
 * Each body is parsed whole, and in pieces five times: six executions of each parser, and six more in which what is called
 * stops the parser at random, as a form with many files does (see FormReader in src/express/lib/multipart-reader.js). Built
 * with the sanitizers the addon is checked for what it reads, too: every piece is an allocation of its own, as long as the
 * piece. */
'use strict';

const { MultipartParser, boundaryOf } = require('../../src/express/lib/multipart-parser.js');
const { setSeed, below, chance, pick, BOUNDARIES, CHARSETS, form, split } = require('./multipart-forms');

if (require('../../dist/index.js')[Symbol.for('uWS.forms')] === undefined) {
    console.log('There is no addon here to compare');
    process.exit(0);
}
const { NativeParser } = require('../../dist/express/lib/multipart-native.js');

const count = Number(process.argv[2] ?? 20000);
const firstSeed = Number(process.argv[3] ?? 1);

/* Bytes changed, left out, doubled or put elsewhere */
function broken(body, boundary) {
    const bytes = [...body];
    for (let i = below(4); i >= 0 && bytes.length > 0; i--) {
        const at = below(bytes.length);
        const length = 1 + below(chance(0.5) ? 3 : 40);
        const way = below(5);
        if (way === 0) bytes[at] = pick([0x0d, 0x0a, 0x2d, 0x22, 0x3b, 0x5c, 0x3a, 0x25, 0x27, 0x00, below(256)]);
        else if (way === 1) bytes.splice(at, length);
        else if (way === 2) bytes.splice(below(bytes.length), 0, ...bytes.slice(at, at + length));
        else if (way === 3) bytes.splice(at, 0, ...Buffer.from(pick([`\r\n--${boundary}`, '\r\n', '\r\n\r\n', '--', '\r', '%', '"', "''"])));
        else bytes.length = at;
    }
    return Buffer.from(bytes);
}

function optionsOf() {
    const limit = (values) => (chance(0.8) ? Infinity : pick(values));
    return {
        limits: { fieldSize: limit([1, 2, 3, 6, 10, 41]), fileSize: limit([1, 2, 3, 6, 10, 41, 1001]), files: limit([0, 1, 2]), fields: limit([0, 1, 2]), parts: limit([1, 2, 3, 5]) },
        charset: chance(0.8) ? 'utf8' : pick(CHARSETS),
        parameterCharset: chance(0.8) ? 'latin1' : pick(CHARSETS),
        preservePath: chance(0.3),
    };
}

/* An allocation of its own: what is read behind it is not of the body */
function alone(piece) {
    const copy = Buffer.allocUnsafeSlow(piece.length);
    piece.copy(copy);
    return copy;
}

/* Everything that a parser calls, with what. stops: how often a call stops it, which then goes on when the call is over */
function callsOf(Parser, boundary, options, pieces, isWhole, isStopped, stops) {
    const calls = [];
    const parser = new Parser(boundary, options);
    const goOn = () => {
        while (parser.hasRest) {
            parser.isStopped = false;
            parser.resume();
        }
        parser.isStopped = false;
    };
    let files = 0;
    parser.handler = {
        field(name, value, truncated) {
            calls.push('field', name, value, truncated);
            parser.isStopped = chance(stops);
        },
        open() {
            parser.isStopped = chance(stops);
            const id = files++;
            let content = '';
            return {
                taker: null,
                write(bytes, isCut) {
                    content += bytes.toString('latin1');
                    if (isCut) calls.push('cut', id);
                    parser.isStopped = chance(stops);
                },
                limit: () => calls.push('limit', id, content),
                end: () => calls.push('end', id, content),
                fail: (error) => calls.push('fail', id, content, error.message),
            };
        },
        file: (content, ...args) => calls.push('file', ...args),
        limit: (code) => calls.push(code),
        error: (error) => calls.push('error', error.message),
    };
    for (const piece of pieces) {
        parser.write(piece, isWhole);
        goOn();
    }
    if (isStopped) parser.destroy(new Error('stopped'));
    else calls.push(parser.end()?.message);
    return JSON.stringify(calls, (key, value) => (value === undefined ? { undefined: true } : value));
}

let executions = 0;
for (let seed = firstSeed; seed < firstSeed + count; seed++) {
    setSeed(seed);
    let boundary = pick(BOUNDARIES);
    let body = form(boundary);
    if (chance(0.5)) body = broken(body, boundary);
    if (chance(0.01)) boundary = boundaryOf('multipart/form-data; boundary="\\"\\x"');
    const options = optionsOf();
    for (let round = 0; round < 6; round++) {
        const pieces = round === 0 ? [body] : split(body);
        const isStopped = round === 5 && chance(0.1);
        const expected = callsOf(MultipartParser, boundary, options, pieces, false, isStopped, 0);
        const others = {
            addon: callsOf(NativeParser, boundary, options, pieces.map(alone), round === 0, isStopped, 0),
            'JavaScript, stopped in between': callsOf(MultipartParser, boundary, options, pieces, false, isStopped, 0.3),
            'addon, stopped in between': callsOf(NativeParser, boundary, options, pieces.map(alone), round === 0, isStopped, 0.3),
        };
        executions++;
        for (const [which, actual] of Object.entries(others)) {
            if (actual === expected) continue;
            console.error(`seed ${seed}, round ${round}, boundary ${JSON.stringify(boundary)}\n${JSON.stringify(body.toString('latin1'))}\npieces: ${pieces.map((piece) => piece.length).join(' ')}\n`
                + `${JSON.stringify(options)}\n\nJavaScript: ${expected}\n\n${which}: ${actual}`);
            process.exit(1);
        }
    }
}
console.log(`${executions} executions on ${count} bodies: the parsers agree`);

/* A client chooses the boundary: the search for a long one takes no longer than for a short one, in content that is made to
 * look like it. (A megabyte takes a few milliseconds. One time of three has to be short: the machine may be busy) */
const options = { limits: { fieldSize: 1, fileSize: Infinity, files: Infinity, fields: Infinity, parts: Infinity }, charset: 'utf8', parameterCharset: 'latin1', preservePath: false };
for (const length of [70, 1000, 8000]) {
    const piece = Buffer.alloc(65536, 'a').fill('\r', 0, Math.min(40000, 2 * length + 64));
    for (const [which, Parser] of [['JavaScript', MultipartParser], ['addon', NativeParser]]) {
        let time = Infinity;
        for (let i = 0; i < 3 && time > 500; i++) {
            const start = performance.now();
            callsOf(Parser, 'a'.repeat(length), options, Array(16).fill(piece), false, false, 0);
            time = performance.now() - start;
        }
        if (time > 500) {
            console.error(`${which}: ${time.toFixed(0)} ms for a megabyte with a boundary of ${length} characters`);
            process.exit(1);
        }
    }
}
console.log('no boundary takes long');
