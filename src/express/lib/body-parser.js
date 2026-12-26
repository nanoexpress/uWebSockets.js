/* express.json(), express.urlencoded(), express.raw() and express.text(): the parsers of body-parser 2.4 with the
 * reading of raw-body 3.0, the versions Express 5.3.0 resolves. Same options, same req.body, same errors (status,
 * type, message, expose and the other properties). A request is taken as a readable stream with `headers`, so the
 * parsers work on node:http as well as on this layer.
 *
 * Where they differ from body-parser: charsets are decoded by Buffer and TextDecoder instead of iconv-lite, and the
 * charsets of iconv-lite that those do not decode the same way are refused as unknown ones are (see CHARSETS); an
 * array `type` option is copied when the parser is made, where body-parser reads the array on every request; no
 * debug output. */
'use strict';

const { AsyncResource } = require('node:async_hooks');
const { declaredBody, draining, isNew, requestField } = require('../http');
const contentType = require('./content-type');
const onFinished = require('./on-finished');
const typeis = require('./type-is');
const { ownOnBun } = require('./cached');

/* There a field of a request is asked for alone, see hasBody() of type-is.js */
const isBun = process.versions.bun !== undefined;
const fieldOf = isBun ? requestField : (req, name) => req.headers[name];

/* What json.js has for the values of bodies. Under Bun it has no addon that makes them, and is not loaded for it, as to read
 * it is a tenth of a start: of this only keep() is set there, see validate.js */
const bodies = isBun ? { keep: null, number: 0, parseBody: () => undefined } : require('../../json.js').internal;

/* Loaded on first use, not with the module: http-errors and bytes when the first parser is made, qs when the first
 * urlencoded parser is, node:zlib with the first compressed body */
let createError;
let bytes;
let zlib;

/* Content-Type values and charset names remembered; past this many a map starts over, so that a client sending
 * ever new ones cannot grow it */
const KEPT = 64;
const noop = () => {};

const stripBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
const decodeUtf8 = (body) => stripBom(body.toString());

const HELD_LENGTH = 65536;

/* The collector keeps a whole body until it is parsed or decoded, without a Buffer for V8 to collect. */
class Held {
    constructor(collector, length, parser) {
        this.length = this.byteLength = length;
        this.collector = collector;
        this.parser = parser;
        this.value = undefined;
        this.text = undefined;
        this.body = null;
    }

    settle() {
        const { collector, parser } = this;
        if (collector === null) return;
        this.collector = null;
        try {
            if (parser.parseCollected !== null) this.value = parser.parseCollected(collector);
            if (this.value === undefined) {
                const text = collector._text(!parser.holdsAsciiOnly);
                if (text !== undefined) this.text = stripBom(text);
            }
        } catch {
            /* Fall back to parsing a Buffer. */
        }
        if (this.value === undefined && this.text === undefined) this.body = Buffer.from(collector.take());
    }
}

const decodeUtf16le = (body) => stripBom(body.toString('utf16le'));
const decodeUtf16be = (body) => stripBom(Buffer.from(body.subarray(0, body.length & ~1)).swap16().toString('utf16le'));

/* "utf-16" as iconv-lite reads it: the byte order of a BOM, else the order in which more of the first 100 characters
 * are ASCII, little-endian when that is even */
function decodeUtf16(body) {
    if (body[0] === 0xfe && body[1] === 0xff) return decodeUtf16be(body);
    if (body[0] === 0xff && body[1] === 0xfe) return decodeUtf16le(body);
    const end = Math.min(body.length >> 1, 100) * 2;
    let bigEndian = 0;
    let littleEndian = 0;
    for (let i = 0; i < end; i += 2) {
        if (body[i] === 0 && body[i + 1] !== 0) bigEndian++;
        else if (body[i] !== 0 && body[i + 1] === 0) littleEndian++;
    }
    return bigEndian > littleEndian ? decodeUtf16be(body) : decodeUtf16le(body);
}

/* UTF-32, which TextDecoder lacks, as iconv-lite decodes it: U+FFFD for a code point past U+10FFFF and for an
 * incomplete last one, surrogates kept */
function decodeUtf32(body, littleEndian) {
    const utf16 = Buffer.allocUnsafe(body.length + 2);
    const end = body.length & ~3;
    let length = 0;
    for (let i = 0; i < end; i += 4) {
        let code = littleEndian ? body.readUInt32LE(i) : body.readUInt32BE(i);
        if (code > 0x10ffff) code = 0xfffd;
        if (code >= 0x10000) {
            code -= 0x10000;
            length = utf16.writeUInt16LE(0xd800 | (code >> 10), length);
            code = 0xdc00 | (code & 0x3ff);
        }
        length = utf16.writeUInt16LE(code, length);
    }
    if (end < body.length) length = utf16.writeUInt16LE(0xfffd, length);
    return stripBom(utf16.toString('utf16le', 0, length));
}

/* "utf-32" as iconv-lite reads it: the byte order of a BOM, else the one that gives more valid characters of the BMP
 * among the first 100, little-endian when even */
function decodeUtf32Unmarked(body) {
    if (body[0] === 0xff && body[1] === 0xfe && body[2] === 0 && body[3] === 0) return decodeUtf32(body, true);
    if (body[0] === 0 && body[1] === 0 && body[2] === 0xfe && body[3] === 0xff) return decodeUtf32(body, false);
    const end = Math.min(body.length >> 2, 100) * 4;
    let bigEndian = 0;
    let littleEndian = 0;
    for (let i = 0; i < end; i += 4) {
        const b0 = body[i], b1 = body[i + 1], b2 = body[i + 2], b3 = body[i + 3];
        if (b0 !== 0 || b1 > 0x10) bigEndian--;
        if (b3 !== 0 || b2 > 0x10) littleEndian--;
        if (b0 === 0 && b1 === 0 && (b2 !== 0 || b3 !== 0)) bigEndian++;
        if ((b0 !== 0 || b1 !== 0) && b2 === 0 && b3 === 0) littleEndian++;
    }
    return decodeUtf32(body, bigEndian <= littleEndian);
}

/* The charsets of iconv-lite (body-parser's decoder) that Buffer or TextDecoder decode the same way, with every name
 * iconv-lite takes for them as charsetKey() reduces it: [decoder, names] or [TextDecoder label, names, probes, hash].
 * Probes are the bytes on which a TextDecoder of some engine decodes otherwise than iconv-lite, "bytes:code point" in
 * hex (U+FFFD when left out); what this engine's decoder gives for them is corrected when the charset is first used.
 * The single-byte ones then have to decode all 256 bytes as iconv-lite does (`hash`, FNV-1a of iconv-lite's text),
 * else they are refused on this engine. The CJK ones decode malformed input otherwise than iconv-lite, and so GB18030's
 * reserved four-byte codes, which iconv-lite decodes to code points the standard does not assign. Not here, so
 * refused: Big5 and EUC-KR (Node's TextDecoder decodes thousands of their characters otherwise), UTF-7, CESU-8 and the
 * code pages TextDecoder lacks (DOS, ISO-8859-9 and -11, iconv-lite's KOI8-U, Mac other than Roman and Cyrillic...). */
/* GBK codes that iconv-lite maps to the Private Use Area, TextDecoder to the characters GB18030-2022 gave them */
const GBK_PUA = 'a6d9:e78d a6da:e78e a6db:e78f a6dc:e790 a6dd:e791 a6de:e792 a6df:e793 a6ec:e794 a6ed:e795 a6f3:e796 '
    + 'fe59:e81e fe61:e826 fe66:e82b fe67:e82c fe6d:e832 fe7e:e843 fe90:e854 fea0:e864';
const CHARSETS = [
    [decodeUtf8, 'utf8 unicode11utf8'],
    [decodeUtf16le, 'utf16le ucs2'],
    [decodeUtf16be, 'utf16be'],
    [decodeUtf16, 'utf16'],
    [(body) => decodeUtf32(body, true), 'utf32le ucs4le'],
    [(body) => decodeUtf32(body, false), 'utf32be ucs4be'],
    [decodeUtf32Unmarked, 'utf32 ucs4'],
    [(body) => body.toString('latin1'), 'latin1 iso88591 l1 isoir100 csisolatin1 cp819 ibm819 cp28591 28591 binary'],
    [(body) => body.toString('latin1').replace(/[\x80-\xff]/g, '\ufffd'),
        'ascii us usascii ascii8bit ansix34 ansix341968 ansix341986 csascii cp367 ibm367 isoir6 iso646us iso646irv'],
    [(body) => body.toString('base64'), 'base64'],
    [(body) => body.toString('hex'), 'hex'],
    /* Node 22 swaps the control characters of IBM code pages, as ICU does */
    ['ibm866', 'ibm866 cp866 csibm866 866', '1a:1a 1c:1c 7f:7f', 0xc94f511d],
    ['iso-8859-2', 'iso88592 latin2 l2 isoir101 csisolatin2 cp28592 28592', '', 0x070d570e],
    ['iso-8859-3', 'iso88593 latin3 l3 isoir109 csisolatin3 cp28593 28593', '', 0xdaefe744],
    ['iso-8859-4', 'iso88594 latin4 l4 isoir110 csisolatin4 cp28594 28594', '', 0xa6feef21],
    ['iso-8859-5', 'iso88595 cyrillic isoir144 csisolatincyrillic cp28595 28595', '', 0x258d6261],
    ['iso-8859-6', 'iso88596 arabic arabic8 ecma114 asmo708 isoir127 csisolatinarabic cp28596 28596', '', 0x98e099f9],
    ['iso-8859-7', 'iso88597 greek greek8 ecma118 elot928 isoir126 csisolatingreek cp28597 28597', '', 0xa1869e7f],
    ['iso-8859-8', 'iso88598 iso88598i iso88598e hebrew hebrew8 isoir138 csisolatinhebrew cp28598 28598', '',
        0xf4599334],
    ['iso-8859-10', 'iso885910 latin6 l6 isoir157 csisolatin6 cp28600 28600', '', 0xab9bc02e],
    ['iso-8859-13', 'iso885913 latin7 l7 isoir179 cp28603 28603', '', 0xd20e6e4c],
    ['iso-8859-14', 'iso885914 latin8 l8 isoir199 celtic celtic8 isoceltic cp28604 28604', '', 0x4529d464],
    ['iso-8859-15', 'iso885915 latin9 l9 isoir203 cp28605 28605', '', 0x25cb4d27],
    ['iso-8859-16', 'iso885916 latin10 l10 isoir226 cp28606 28606', '', 0xd9e65a4b],
    ['koi8-r', 'koi8r cskoi8r ibm878 cp20866 20866', '', 0x415e04a9],
    /* TextDecoder's KOI8-U is iconv-lite's KOI8-RU, except on Node 22 */
    ['koi8-u', 'koi8ru', 'ae:45e be:40e', 0x6f861d47],
    /* the bytes a Windows code page leaves undefined: U+FFFD in iconv-lite, U+0080-U+009F or others in TextDecoder */
    ['windows-874', 'windows874 win874 cp874 874',
        '81 82 83 84 86 87 88 89 8a 8b 8c 8d 8e 8f 90 98 99 9a 9b 9c 9d 9e 9f db dc dd de fc fd fe ff', 0x04e71b9d],
    ['windows-1250', 'windows1250 win1250 cp1250 msee 1250', '81 83 88 90 98', 0xac2a27da],
    ['windows-1251', 'windows1251 win1251 cp1251 mscyrl 1251', '98', 0x4cfcafc8],
    ['windows-1252', 'windows1252 win1252 cp1252 msansi 1252', '81 8d 8f 90 9d', 0x894fd128],
    ['windows-1253', 'windows1253 win1253 cp1253 msgreek 1253', '81 88 8a 8c 8d 8e 8f 90 98 9a 9c 9d 9e 9f aa',
        0xf9eb140a],
    ['windows-1254', 'windows1254 win1254 cp1254 msturk 1254', '81 8d 8e 8f 90 9d 9e', 0xba77fc60],
    ['windows-1255', 'windows1255 win1255 cp1255 mshebr 1255', '81 8a 8c 8d 8e 8f 90 9a 9c 9d 9e 9f ca:5ba',
        0x61a2b2ee],
    ['windows-1256', 'windows1256 win1256 cp1256 msarab 1256', '', 0x84f9ea20],
    ['windows-1257', 'windows1257 win1257 cp1257 winbaltrim 1257', '81 83 88 8a 8c 90 98 9a 9c 9f', 0x4a636c9d],
    ['windows-1258', 'windows1258 win1258 cp1258 1258', '81 8a 8d 8e 8f 90 9a 9d 9e', 0x12d847a5],
    ['macintosh', 'macintosh mac csmacintosh macroman 10000', 'bd:2126 db:a4 f0', 0xdd1ac08f],
    ['x-mac-cyrillic', 'maccyrillic 10007', 'a2:a2 b6:2202 ff:a4', 0xfb2323e7],
    /* Node decodes Shift_JIS with ICU: control characters swapped, U+FFFD for 0x80 */
    ['shift_jis', 'shiftjis sjis csshiftjis mskanji windows31j ms31j xsjis windows932 ms932 cp932 932',
        '1a:1a 1c:1c 7f:7f 80:80'],
    ['euc-jp', 'eucjp', ''],
    ['gbk', 'gbk xgbk isoir58', GBK_PUA],
    /* iconv-lite's CP936 has none of the codes GBK added */
    ['gbk', 'gb2312 gb231280 gb23121980 csgb2312 csiso58gb231280 euccn windows936 ms936 cp936 936', ''],
    ['gb18030', 'gb18030 chinese', GBK_PUA],
];

/* How many bytes the character at `at` takes, as TextDecoder reads Shift_JIS and GBK (GB18030) */
function shiftJisLength(body, at) {
    const lead = body[at];
    if ((lead < 0x81 || lead > 0x9f) && (lead < 0xe0 || lead > 0xfc)) return 1;
    const trail = body[at + 1];
    return (trail >= 0x40 && trail <= 0x7e) || (trail >= 0x80 && trail <= 0xfc) ? 2 : 1;
}

function gbkLength(body, at) {
    const lead = body[at];
    if (lead < 0x81 || lead > 0xfe) return 1;
    const second = body[at + 1];
    if (second >= 0x30 && second <= 0x39) {
        const third = body[at + 2];
        const fourth = body[at + 3];
        return third >= 0x81 && third <= 0xfe && fourth >= 0x30 && fourth <= 0x39 ? 4 : 1;
    }
    return (second >= 0x40 && second <= 0x7e) || (second >= 0x80 && second <= 0xfe) ? 2 : 1;
}

/* FNV-1a of a text's UTF-16 code units */
function textHash(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return hash;
}

/* A decoder for a charset of CHARSETS that TextDecoder decodes, as iconv-lite decodes it on this engine, or null */
function textDecoderFor(label, probes, hash) {
    let textDecoder;
    try {
        textDecoder = new TextDecoder(label);
    } catch {
        /* a Node built without full ICU lacks the legacy encodings, Node 22 lacks ISO-8859-16 */
        return null;
    }
    /* [bytes, iconv-lite's text] for the probes this engine decodes otherwise */
    const wrong = [];
    for (const probe of probes ? probes.split(' ') : []) {
        const [bytes, codePoint = 'fffd'] = probe.split(':');
        const body = Buffer.from(bytes, 'hex');
        const text = String.fromCodePoint(parseInt(codePoint, 16));
        if (textDecoder.decode(body) !== text) wrong.push([body, text]);
    }
    if (hash === undefined) {
        /* CJK: the wrong characters are taken from the probes where they occur */
        if (wrong.length === 0) return (body) => textDecoder.decode(body);
        if (wrong.some(([body]) => body.length > 2)) return null;
        const characterLength = label === 'shift_jis' ? shiftJisLength : gbkLength;
        const key = (body) => (body.length === 1 ? body[0] : body.readUInt16BE(0));
        const replaced = new Map(wrong.map(([body, text]) => [key(body), text]));
        return (body) => decodeReplacing(body, textDecoder, wrong, characterLength, replaced);
    }
    /* single-byte: each wrong character stands for one byte */
    const corrected = new Map(wrong.map(([body, text]) => [textDecoder.decode(body), text]));
    const escaped = [...corrected.keys()].map((char) => `\\u{${char.codePointAt(0).toString(16)}}`);
    const pattern = corrected.size === 0 ? null : new RegExp(`[${escaped.join('')}]`, 'gu');
    const decode = pattern === null
        ? (body) => textDecoder.decode(body)
        : (body) => textDecoder.decode(body).replace(pattern, (char) => corrected.get(char));
    const all = Buffer.allocUnsafe(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    return corrected.size === wrong.length && textHash(decode(all)) === hash ? decode : null;
}

/* A CJK text decoded by TextDecoder, but the characters of `replaced` (by their bytes) as iconv-lite decodes them */
function decodeReplacing(body, textDecoder, wrong, characterLength, replaced) {
    let found = false;
    for (let i = 0; i < wrong.length && !found; i++) found = body.indexOf(wrong[i][0]) !== -1;
    if (!found) return textDecoder.decode(body);
    let text = '';
    let from = 0;
    for (let at = 0; at < body.length;) {
        const size = characterLength(body, at);
        const replacement = size > 2 ? undefined : replaced.get(size === 1 ? body[at] : (body[at] << 8) | body[at + 1]);
        if (replacement !== undefined) {
            text += textDecoder.decode(body.subarray(from, at)) + replacement;
            from = at + size;
        }
        at += size;
    }
    return text + textDecoder.decode(body.subarray(from));
}

/* A charset name the way iconv-lite looks it up: lowercase, without a trailing ":YYYY" and anything but letters and
 * digits */
const charsetKey = (name) => String(name).toLowerCase().replace(/:\d{4}$|[^0-9a-z]/g, '');

let charsetsByKey = null;
const textDecoders = new Map();
const decoders = new Map();

/* The decoder for a charset as a request or the defaultCharset option names it, null when it has none */
function decoderFor(charset) {
    if (charset === 'utf-8') return decodeUtf8;
    let decode = decoders.get(charset);
    if (decode === undefined) {
        decode = charsetDecoder(charsetKey(charset));
        if (decoders.size === KEPT) decoders.clear();
        decoders.set(ownOnBun(charset), decode);
    }
    return decode;
}

function charsetDecoder(key) {
    if (charsetsByKey === null) {
        charsetsByKey = new Map();
        for (const charset of CHARSETS) for (const name of charset[1].split(' ')) charsetsByKey.set(name, charset);
    }
    const charset = charsetsByKey.get(key);
    if (charset === undefined) return null;
    if (typeof charset[0] === 'function') return charset[0];
    let decode = textDecoders.get(charset);
    if (decode === undefined) {
        decode = textDecoderFor(charset[0], charset[2], charset[3]);
        textDecoders.set(charset, decode);
    }
    return decode;
}

const unsupportedCharset = (charset) => createError(415, `unsupported charset "${charset.toUpperCase()}"`, {
    charset: charset.toLowerCase(),
    type: 'charset.unsupported',
});

function createInflater(contentEncoding) {
    zlib ??= require('node:zlib');
    switch (contentEncoding) {
        case 'deflate': return zlib.createInflate();
        case 'gzip': return zlib.createGunzip();
        case 'br': return zlib.createBrotliDecompress();
        case 'zstd': if ('createZstdDecompress' in zlib) return zlib.createZstdDecompress();
    }
    throw createError(415, `unsupported content encoding "${contentEncoding}"`, {
        encoding: contentEncoding,
        type: 'encoding.unsupported',
    });
}

/* The bytes of a request body, read as raw-body reads them for body-parser: the request, or what `inflater` makes of
 * it, to its end; `limit` checked against the declared length before reading and against what arrives; the declared
 * length checked at the end; an abort reported. `failure` is an error to report instead of reading, after the checks
 * that come first. Calls `callback` once, in the async context of the call: (null, Buffer), or (error) once the
 * request has finished. The one place that takes bytes from the request. */
function readBody(req, inflater, declaredLength, limit, failure, reading) {
    const scope = new AsyncResource('bodyParser');
    const length = declaredLength != null && !isNaN(declaredLength) ? parseInt(declaredLength, 10) : null;
    /* A request of the uWS layer hands over a body that came whole with its head without being a stream
     * (_takeWhole in ../http.js): what reading it would come to, in the same order of events */
    const takes = inflater === null && failure === null && (length === null || length <= limit) && !req._decoder && typeof req._takeWhole === 'function';
    if (takes && length !== null) {
        const body = req._takeWhole(length);
        if (body !== undefined) {
            reading.scope = scope;
            reading.body = body;
            req._giveTo(reading);
            return;
        }
    }
    const holder = !isBun && length >= HELD_LENGTH && reading.decode === decodeUtf8 && !reading.parser.verify ? reading.parser : null;
    readStream(req, inflater, length, limit, failure, doneOf(reading), scope, takes, holder);
}

/* Not made in readBody(), which would then make a context for it on each call */
const doneOf = (reading) => (error, body) => reading.done(error, body);

/* Keep the stream listener closures and chunk state out of the context of a
 * request whose complete body was available with its headers. */
function readStream(req, inflater, length, limit, failure, callback, scope, takes, holder = null) {
    const stream = inflater === null ? req : inflater;
    if (inflater !== null) req.pipe(inflater);
    let first = null;
    let chunks = null;
    let small = 0;
    let received = 0;
    let complete = false;

    /* A request of the layer that only looks like a stream (_awaitBody in ../http.js) is made one by this, and gives what came
     * before: the listeners do so first, for an event that the application emits itself */
    const look = () => stream._readableState;
    const deliver = (error, body) => {
        if (error === null) {
            if (inflater !== null) {
                /* the inflater may have ended before the request: drop it, read off the rest */
                req.unpipe(inflater);
                inflater.on('error', noop);
                inflater.destroy();
                req.resume();
            }
            if (body instanceof Held) callback(body);
            else callback(null, body);
            return;
        }
        const failed = createError(400, error);
        if (inflater !== null) {
            req.unpipe();
            inflater.destroy();
        }
        if (onFinished.isFinished(req)) {
            callback(failed);
        } else {
            onFinished(req, () => callback(failed));
            req.resume();
        }
    };
    const stopListening = () => {
        look();
        first = chunks = null;
        stream.removeListener('aborted', onAborted);
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onEnd);
        stream.removeListener('close', stopListening);
    };
    const finish = (error, body) => {
        stopListening();
        if (error !== null) {
            if (typeof stream.unpipe === 'function') stream.unpipe();
            if (typeof stream.pause === 'function') stream.pause();
        }
        scope.runInAsyncScope(deliver, null, error, body);
    };
    const onAborted = () => {
        if (complete) return;
        look();
        complete = true;
        finish(createError(400, 'request aborted', {
            code: 'ECONNABORTED',
            expected: length,
            length,
            received,
            type: 'request.aborted',
        }));
    };
    const add = (chunk, size = chunk.length) => {
        /* A sole reader gets just the size of a part already known to exceed the limit. */
        received += size;
        if (received > limit) {
            draining.add(req);
            complete = true;
            finish(createError(413, 'request entity too large', { limit, received, type: 'entity.too.large' }));
        } else {
            /* (somebody called setEncoding() meanwhile) */
            if (typeof chunk === 'string') chunk = Buffer.from(chunk);
            if (chunk === null) return;
            if (first === null) {
                first = chunk;
                small = chunk.length < 1024 ? 1 : 0;
                return;
            }
            if (chunks === null) chunks = [first];
            chunks.push(chunk);
            /* a Buffer weighs a hundred times a chunk of one byte: small ones in a row become one */
            small = chunk.length < 1024 ? small + 1 : 0;
            if (small === 128) {
                chunks.push(Buffer.concat(chunks.splice(-128)));
                /* The original first chunk may now be all that keeps its Buffer pool alive. */
                first = chunks[0];
                small = 0;
            }
        }
    };
    const whole = () => chunks === null ? (first ?? Buffer.alloc(0)) :
        (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
    const onData = (chunk) => {
        if (complete) return;
        look();
        add(chunk);
    };
    const onEnd = (error) => {
        if (complete) return;
        look();
        complete = true;
        if (error) {
            finish(error);
        } else if (length !== null && received !== length) {
            finish(createError(400, 'request size did not match content length', {
                expected: length,
                length,
                received,
                type: 'request.size.invalid',
            }));
        } else {
            finish(null, whole());
        }
    };
    /* As onEnd, for a request that was made no stream by then: with no listeners left, and the length checked */
    const onWhole = () => {
        complete = true;
        const body = whole();
        if (body instanceof Held) scope.runInAsyncScope(callback, null, body);
        else scope.runInAsyncScope(callback, null, null, body);
    };
    if (takes && req._awaitBody(length, scope, add, onWhole, onData, onEnd, onAborted, stopListening, limit)) {
        /* express.validate() keeps the bytes of bodies for the addon. */
        if (holder !== null && bodies.keep === null) req._awaited.holder = holder;
        return;
    }

    const state = stream._readableState;
    let early = failure;
    if (length !== null && length > limit) {
        draining.add(req);
        early = createError(413, 'request entity too large', {
            expected: length,
            length,
            limit,
            type: 'entity.too.large',
        });
    } else if (stream._decoder || (state && (state.encoding || state.decoder))) {
        early = createError(500, 'stream encoding should not be set', { type: 'stream.encoding.set' });
    } else if (stream.readable !== undefined && !stream.readable) {
        early = createError(500, 'stream is not readable', { type: 'stream.not.readable' });
    }
    if (early !== null) {
        complete = true;
        process.nextTick(finish, early);
        return;
    }
    stream.on('aborted', onAborted);
    stream.on('close', stopListening);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onEnd);
}

/* What a parser goes on with once it has the body of a request, and the reader of one that was taken whole, see _giveTo() in
 * ../http.js: an object, not functions, which would keep all of this in a context of their own */
class Reading {
    constructor(parser, req, res, next, encoding, decode) {
        this.parser = parser;
        this.req = req;
        this.res = res;
        this.next = next;
        this.encoding = encoding;
        this.decode = decode;
        this.scope = null;
        this.body = null;
    }

    done(error, body) {
        if (error === null) this.parser.parseBody(this.req, this.res, this.next, body, this.encoding, this.decode);
        else if (error instanceof Held) this.parser.parseHeld(this.req, this.next, error, this.encoding);
        else this.next.call(undefined, error);
    }

    deliver(body) {
        this.scope.runInAsyncScope(this.done, this, null, body);
    }

    /* The same body from the stream, where somebody else reads the request too, whose AsyncLocalStorage is not the one of this */
    read(req, length) {
        this.scope.runInAsyncScope(readStream, null, req, null, length, length, null, doneOf(this), this.scope, false);
    }
}

/* One parser: the options all four share, checked and defaulted as body-parser does, and the reading of a request */
class BodyParser {
    /* validCharset: null for a body without a charset (raw), else whether a charset is taken; parse(text, charset) */
    constructor(options, defaultType, validCharset, parse) {
        createError ??= require('./http-errors');
        const limit = options?.limit == null ? 102400 : (bytes ??= require('./bytes')).parse(options.limit);
        const type = options?.type || defaultType;
        const verify = options?.verify || false;
        if (limit === null) throw new TypeError(`option limit "${String(options.limit)}" is invalid`);
        if (verify !== false && typeof verify !== 'function') throw new TypeError('option verify must be function');
        this.inflate = options?.inflate !== false;
        this.limit = limit;
        this.verify = verify;
        this.defaultCharset = options?.defaultCharset || 'utf-8';
        /* a function type is asked on every request, the others are matched once per Content-Type value */
        this.typeMatches = typeof type === 'function' ? type : null;
        this.types = Array.isArray(type) ? type.slice() : type;
        this.contentTypes = new Map();
        this.validCharset = validCharset;
        this.parse = parse;
        /* what json() has to make the value of bytes of UTF-8 without a string of them: undefined for what it takes the
         * string for, an error above all */
        this.parseBytes = null;
        this.parseCollected = null;
    }

    /* The charset parameter of the request's Content-Type in lowercase ('' when it has none, and for raw bodies),
     * or null when this parser does not take the type */
    charsetOf(req, declared) {
        const header = declared === null ? fieldOf(req, 'content-type') : declared.type;
        if (this.typeMatches !== null) {
            const matches = this.typeMatches;
            if (!matches(req)) return null;
            /* Express reads Content-Type before calling type, then looks up the charset on the possibly changed headers. */
            if (this.validCharset === null) return '';
            const current = fieldOf(req, 'content-type');
            return typeof current === 'string' && !current.includes(';') ? '' : this.charsetParameter(current);
        }
        let charset = this.contentTypes.get(header);
        if (charset === undefined) {
            charset = typeis.is(header, this.types) ? this.charsetParameter(header) : null;
            if (this.contentTypes.size === KEPT) this.contentTypes.clear();
            this.contentTypes.set(header, charset);
        }
        return charset;
    }

    charsetParameter(header) {
        if (this.validCharset === null || !header) return '';
        return contentType.parse(header).parameters.charset?.toLowerCase() ?? '';
    }

    read(req, res, next) {
        if (!isNew(req) && onFinished.isFinished(req)) {
            next();
            return;
        }
        if (!('body' in req)) req.body = undefined;
        /* (a function type may change the headers) */
        const declared = this.typeMatches === null ? declaredBody(req) : null;
        if (declared === null && !typeis.hasBody(req)) {
            next();
            return;
        }
        const charset = this.charsetOf(req, declared);
        if (charset === null) {
            next();
            return;
        }
        let encoding = null;
        let decode = null;
        if (this.validCharset !== null) {
            encoding = charset || this.defaultCharset;
            if (!this.validCharset(encoding)) {
                next(createError(415, `unsupported charset "${encoding.toUpperCase()}"`, {
                    charset: encoding,
                    type: 'charset.unsupported',
                }));
                return;
            }
            decode = decoderFor(encoding);
            /* with verify the charset is refused before reading, without it once reading starts */
            if (this.verify && decode === null) {
                next(unsupportedCharset(encoding));
                return;
            }
        }
        let inflater = null;
        let length;
        try {
            const encodingHeader = declared === null ? fieldOf(req, 'content-encoding') : undefined;
            const contentEncoding = encodingHeader ? encodingHeader.toLowerCase() : 'identity';
            if (!this.inflate && contentEncoding !== 'identity') {
                throw createError(415, 'content encoding unsupported', {
                    encoding: contentEncoding,
                    type: 'encoding.unsupported',
                });
            }
            if (contentEncoding === 'identity') length = declared === null ? fieldOf(req, 'content-length') : declared.length;
            else inflater = createInflater(contentEncoding);
        } catch (error) {
            next(error);
            return;
        }
        const failure = encoding !== null && decode === null ? unsupportedCharset(encoding) : null;
        readBody(req, inflater, length, this.limit, failure, new Reading(this, req, res, next, encoding, decode));
    }

    /* The original decoder is faster for non-ASCII text where we cannot parse the bytes directly. */
    get holdsAsciiOnly() {
        return this.parseCollected === null;
    }

    hold(collector, length) {
        return new Held(collector, length, this);
    }

    parseHeld(req, next, held, encoding) {
        held.settle();
        let { value } = held;
        let text = held.text ?? held.body;
        held.value = held.text = undefined;
        try {
            if (value === undefined) {
                if (typeof text !== 'string') text = decodeUtf8(text);
                value = this.parse(text, encoding);
            }
            req.body = value;
            if (bodies.keep !== null) bodies.keep(req, value, 0, held.length);
        } catch (error) {
            next(createError(400, error, { body: text, type: error.type || 'entity.parse.failed' }));
            return;
        }
        next();
    }

    parseBody(req, res, next, body, encoding, decode) {
        const verify = this.verify;
        if (verify) {
            try {
                verify(req, res, body, encoding);
            } catch (error) {
                next(createError(403, error, { body, type: error.type || 'entity.verify.failed' }));
                return;
            }
        }
        let text = body;
        try {
            let value = decode === decodeUtf8 && this.parseBytes !== null ? this.parseBytes(body) : undefined;
            const number = value === undefined ? 0 : bodies.number;
            if (value === undefined) {
                if (decode !== null) text = decode(body);
                value = this.parse(text, encoding);
            }
            req.body = value;
            if (bodies.keep !== null) bodies.keep(req, value, number, body.length);
        } catch (error) {
            next(createError(400, error, { body: text, type: error.type || 'entity.parse.failed' }));
            return;
        }
        next();
    }
}

const passThrough = (body) => body;
const anyCharset = () => true;

/* RFC 8259 8.1 (of RFC 7159 in body-parser): JSON is UTF */
const utfCharset = (charset) => charset.slice(0, 4) === 'utf-';
const formCharset = (charset) => charset === 'utf-8' || charset === 'iso-8859-1';

const errorText = Error.prototype.toString;

/* The SyntaxError of JSON.parse with nothing but its stack and message, `message` written into both. For that body-parser
 * reads the stack, and V8 makes the text of all its frames, which costs more than the rest of a refused body. So an accessor
 * stands in its place until it is read or set, and gives the same: with the first line as it is now. Not where the program
 * makes the text (Error.prepareStackTrace; Node has one there), or for a "$", which replace() takes for a pattern */
function jsonSyntaxError(error, message) {
    for (const key of Object.getOwnPropertyNames(error)) if (key !== 'stack' && key !== 'message') delete error[key];
    const own = Object.getOwnPropertyDescriptor(error, 'stack');
    if (own?.get === undefined || Error.prepareStackTrace?.name !== 'ErrorPrepareStackTrace' || message.includes('$')) {
        error.stack = error.stack.replace(error.message, message);
        error.message = message;
        return error;
    }
    error.message = message;
    const first = errorText.call(error);
    const set = (stack) => Reflect.defineProperty(error, 'stack', own) && own.set.call(error, stack);
    const get = () => {
        const stack = own.get.call(error).replace(errorText.call(error), () => first);
        set(stack);
        return stack;
    };
    return Object.defineProperty(error, 'stack', { get, set });
}

/* The error JSON.parse gives for a text that does not start with an object or array, from `at` on: the engine's own
 * message, got by parsing the text with that part masked, then unmasked */
function strictViolation(text, at) {
    try {
        JSON.parse(at === text.length ? '' : text.slice(0, at) + '#'.repeat(text.length - at));
    } catch (error) {
        const message = error.message.replace(/#+/g, (mask) => text.substring(at, at + mask.length));
        return jsonSyntaxError(error, message);
    }
}

function json(options) {
    const reviver = options?.reviver;
    const strict = options?.strict !== false;
    const parse = (text) => {
        if (text.length === 0) return {};
        let first = text.charCodeAt(0);
        if (strict && first !== 0x7b && first !== 0x5b) {
            /* JSON whitespace: space, tab, line feed, carriage return */
            let at = 0;
            while (first === 0x20 || first === 0x09 || first === 0x0a || first === 0x0d) first = text.charCodeAt(++at);
            if (first !== 0x7b && first !== 0x5b) throw strictViolation(text, at);
        }
        try {
            return JSON.parse(text, reviver);
        } catch (error) {
            throw jsonSyntaxError(error, error.message);
        }
    };
    const parser = new BodyParser(options, 'application/json', utfCharset, parse);
    if (typeof reviver !== 'function') {
        parser.parseBytes = (body) => {
            const value = bodies.parseBody(body);
            return strict && (typeof value !== 'object' || value === null) ? undefined : value;
        };
        if (!isBun) parser.parseCollected = (collector) => {
            const value = bodies.parseCollected(collector);
            return strict && (typeof value !== 'object' || value === null) ? undefined : value;
        };
    }
    return function jsonParser(req, res, next) {
        parser.read(req, res, next);
    };
}

/* How many parameters a form has (one more than its "&"), undefined past `limit` */
function parameterCount(text, limit) {
    let count = 0;
    let at = -1;
    do {
        if (++count > limit) return undefined;
        at = text.indexOf('&', at + 1);
    } while (at !== -1);
    return count;
}

function urlencoded(options) {
    const qs = require('./qs');
    const extended = Boolean(options?.extended);
    let parameterLimit = options?.parameterLimit !== undefined ? options.parameterLimit : 1000;
    const depth = extended ? (options?.depth !== undefined ? options.depth : 32) : 0;
    const charsetSentinel = options?.charsetSentinel;
    const interpretNumericEntities = options?.interpretNumericEntities;
    let parseForm;
    const parse = (text, charset) => {
        if (!text.length) return {};
        const count = parameterCount(text, parameterLimit);
        if (count === undefined) throw createError(413, 'too many parameters', { type: 'parameters.too.many' });
        try {
            return parseForm(text, charset, extended ? Math.max(100, count) : count);
        } catch (error) {
            if (error instanceof RangeError) {
                throw createError(400, 'The input exceeded the depth', { type: 'querystring.parse.rangeError' });
            }
            throw error;
        }
    };
    const parser = new BodyParser(options, 'application/x-www-form-urlencoded', formCharset, parse);
    if (parser.defaultCharset !== 'utf-8' && parser.defaultCharset !== 'iso-8859-1') {
        throw new TypeError('option defaultCharset must be either utf-8 or iso-8859-1');
    }
    if (isNaN(parameterLimit) || parameterLimit < 1) {
        throw new TypeError('option parameterLimit must be a positive number');
    }
    if (isNaN(depth) || depth < 0) throw new TypeError('option depth must be a zero or a positive number');
    if (isFinite(parameterLimit)) parameterLimit |= 0;
    parseForm = qs.parse.prepare({
        allowPrototypes: true,
        depth,
        charsetSentinel,
        interpretNumericEntities,
        parameterLimit,
        strictDepth: true,
    });
    return function urlencodedParser(req, res, next) {
        parser.read(req, res, next);
    };
}

function raw(options) {
    const parser = new BodyParser(options, 'application/octet-stream', null, passThrough);
    return function rawParser(req, res, next) {
        parser.read(req, res, next);
    };
}

function text(options) {
    const parser = new BodyParser(options, 'text/plain', anyCharset, passThrough);
    return function textParser(req, res, next) {
        parser.read(req, res, next);
    };
}

module.exports = { json, urlencoded, raw, text, bodies };
