'use strict';

/* express.compression(options), which Express does not have: the middleware of the npm package compression 1.8, with its
 * options, its filter and res.flush(). It compresses the responses that one compresses, with the same encoding. The
 * package makes a stream of node:zlib for each of them, which costs many times what it takes to compress a few kB. Here a
 * body that end() gets whole, as res.send() and res.json() give it, is compressed in one call; one written in parts, piped
 * or flushed goes through such a stream, as with the package */

const { getDefaultHighWaterMark } = require('stream');
const bytes = require('./bytes');
const vary = require('./vary');
const { ownOnBun } = require('./cached');
const { ServerResponse, requestField, plain } = require('../http');

/* compress(body, done, codec, ...parameters) of the addon, see src/Compressor.h. Not there on Bun, nor without an addon */
const { [Symbol.for('uWS.compress')]: compress, etag } = require('../../index.js');
const DEFLATE = 0;
const BROTLI = 1;
const ZSTD = 2;

/* ---- which responses ---- */

/* The types that mime-db 1.54.0 has as compressible and TEXTUAL does not tell */
const COMPRESSIBLE = new Set(('application/dart application/ecmascript application/javascript application/json application/octet-stream '
    + 'application/postscript application/raml+yaml application/rtf application/tar application/toml application/vnd.dart '
    + 'application/vnd.ms-fontobject application/vnd.ms-opentype application/wasm application/x-httpd-php application/x-javascript '
    + 'application/x-ns-proxy-autoconfig application/x-sh application/x-tar application/x-virtualbox-hdd application/x-virtualbox-ova '
    + 'application/x-virtualbox-ovf application/x-virtualbox-vbox application/x-virtualbox-vdi application/x-virtualbox-vhd '
    + 'application/x-virtualbox-vmdk application/x-www-form-urlencoded application/xml application/xml-dtd font/otf font/ttf image/bmp '
    + 'image/vnd.adobe.photoshop image/vnd.microsoft.icon image/vnd.ms-dds image/x-icon image/x-ms-bmp message/rfc822 model/gltf-binary '
    + 'x-shader/x-fragment x-shader/x-vertex').split(' '));
const TEXTUAL = /^text\/|\+(?:json|text|xml)$/;
const NO_TRANSFORM = /(?:^|,)\s*?no-transform\s*?(?:,|$)/i;

/* fn(text), with the results kept: an application has few types, and most of its clients one of a few Accept-Encoding. An
 * array, as a Map hashes the string of each request, which takes longer than to compare it with those */
function remembering(fn) {
    const texts = [];
    const results = [];
    return (text) => {
        let index = texts.indexOf(text);
        if (index === -1) {
            if (texts.length === 32) texts.length = results.length = 0;
            index = texts.push(ownOnBun(text)) - 1;
            results.push(fn(text));
        }
        return results[index];
    };
}

const isCompressible = remembering((type) => {
    const name = /^\s*([^;\s]*)/.exec(type)[1].toLowerCase();
    return COMPRESSIBLE.has(name) || TEXTUAL.test(name);
});

function shouldCompress(req, res) {
    const type = res.getHeader('Content-Type');
    return typeof type === 'string' && isCompressible(type);
}

/* The weight among the parameters of an encoding, 1 without one */
function weightOf(parameters) {
    for (const parameter of parameters.split(';')) {
        const [name, value] = parameter.trim().split('=');
        if (name === 'q') return parseFloat(value);
    }
    return 1;
}

/* The encoding for an Accept-Encoding, '' for none: the one of encodings that has the highest weight there, the first
 * of those that share it; of deflate and identity the one that the client has first. As the package has it from
 * negotiator 0.6: an encoding that is named twice has its higher weight, and identity, where neither it nor * is
 * named, the lowest weight that is */
function negotiate(accept, encodings) {
    const accepted = [];
    const items = accept.split(',');
    let lowest = 1;
    for (let place = 0; place < items.length; place++) {
        const match = /^([^\s;]+)\s*(?:;(.*))?$/.exec(items[place].trim());
        if (match === null) continue;
        const weight = weightOf(match[2] || '');
        accepted.push({ name: match[1].toLowerCase(), weight, place });
        lowest = Math.min(lowest, weight || 1);
    }
    if (!accepted.some(({ name }) => name === 'identity' || name === '*')) accepted.push({ name: 'identity', weight: lowest, place: items.length });

    let best = { name: '', weight: 0, named: 0, place: 0 };
    for (const name of [...encodings, 'deflate', 'identity']) {
        let spec = { name, weight: 0, named: 0, place: -1 };
        for (const { name: other, weight, place } of accepted) {
            if (other !== name && other !== '*') continue;
            const named = other === name ? 1 : 0;
            if ((spec.named - named || spec.weight - weight || spec.place - place) < 0) spec = { name, weight, named, place };
        }
        if (spec.weight > best.weight || (spec.weight === best.weight && best.name === 'deflate'
            && (spec.named - best.named || best.place - spec.place) > 0)) best = spec;
    }
    return best.name === 'identity' ? '' : best.name;
}

/* ---- how ---- */

/* A body from this length on goes through a stream: in one call it would keep a thread of libuv's pool for over 20 ms */
const WHOLE_MAX = 1024 * 1024;

/* NaN for what is no integer in the range */
function integer(value, min, max, byDefault) {
    if (value === undefined) return byDefault;
    return Number.isInteger(value) && value >= min && value <= max ? value : NaN;
}

/* Whether only these options are set, and the chunks of the stream, which a body in one piece has none of */
const hasOnly = (options, ...names) => Object.keys(options).every((name) => options[name] === undefined || names.includes(name)
    || (name === 'chunkSize' && options.chunkSize === integer(options.chunkSize, 64, 2 ** 31)));

/* A way to compress a body in one call, whole(body, done): here, returning the bytes, or with done on libuv's pool, which
 * gets them. undefined instead of them when it fails. null for options that the stream of node:zlib is to make sense of,
 * or to refuse. Without the addon, or a codec in it, node:zlib does it: sync(body, options), async(body, options, callback) */
function wholeWith(id, parameters, sync, async, options) {
    if (parameters === null || parameters.includes(NaN)) return null;
    if (compress !== undefined && compress('', undefined, id, ...parameters) !== undefined) {
        return (body, done) => compress(body, done, id, ...parameters);
    }
    return (body, done) => (done === undefined ? sync(body, options) : async(body, options, (err, result) => done(err ? undefined : result)));
}

/* The encodings of a middleware by name. stream() makes a stream of node:zlib, whole is of wholeWith(), and a body shorter
 * than now is compressed at once. That holds the loop for up to 100 µs, as long as the stream does for its part of the work.
 * For a longer body a thread takes hardly more CPU, and the loop is free (benchmark/optimizations/express-compression.md) */
function codecsOf(options) {
    /* not loaded with this module: under Bun it takes 2 ms, and index.mjs loads this module for every application that is imported */
    const zlib = require('zlib');
    const { BROTLI_PARAM_MODE, BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN, ZSTD_c_compressionLevel } = zlib.constants;
    const deflates = hasOnly(options, 'filter', 'threshold', 'enforceEncoding', 'brotli', 'zstd', 'level', 'windowBits', 'memLevel', 'strategy');
    const windowBits = integer(options.windowBits, 9, 15, 15);
    const tuning = [integer(options.level, -1, 9, -1), integer(options.memLevel, 1, 9, 8), integer(options.strategy, 0, 4, 0)];

    const brotli = { ...options.brotli, params: { [BROTLI_PARAM_QUALITY]: 4, ...options.brotli?.params } };
    const { [BROTLI_PARAM_QUALITY]: quality, [BROTLI_PARAM_LGWIN]: window, [BROTLI_PARAM_MODE]: mode, ...others } = brotli.params;
    const brotlis = hasOnly(brotli, 'params') && hasOnly(others);

    /* A stream takes the memory of its whole window at once, for Brotli some 8 MB: for a body of known length, unless the
     * application chose the window, one that reaches back over all of it is enough (a window reaches its size less 262 bytes
     * back, that of Brotli less 16) */
    const short = options.windowBits === undefined ? { ...options, windowBits: 13 } : options;
    const forLength = (length) => (length > 0 && length <= 7930 ? short : options);
    const shortBrotli = window === undefined ? { ...brotli, params: { ...brotli.params, [BROTLI_PARAM_LGWIN]: 16 } } : brotli;

    const codecs = {
        __proto__: null,
        gzip: {
            name: 'gzip',
            stream: (length) => zlib.createGzip(forLength(length)),
            /* (16 more for the format of gzip) */
            whole: wholeWith(DEFLATE, deflates ? [windowBits + 16, ...tuning] : null, zlib.gzipSync, zlib.gzip, options),
            now: 4096,
        },
        deflate: {
            name: 'deflate',
            stream: (length) => zlib.createDeflate(forLength(length)),
            whole: wholeWith(DEFLATE, deflates ? [windowBits, ...tuning] : null, zlib.deflateSync, zlib.deflate, options),
            now: 4096,
        },
        br: {
            name: 'br',
            stream: (length) => zlib.createBrotliCompress(length > 0 && length <= 65520 ? shortBrotli : brotli),
            whole: wholeWith(BROTLI, brotlis ? [integer(quality, 0, 11), integer(window, 10, 24, 22), integer(mode, 0, 2, 0)] : null,
                zlib.brotliCompressSync, zlib.brotliCompress, brotli),
            /* from 8 on it takes milliseconds, however short the body */
            now: quality < 8 ? 2048 : 0,
        },
    };

    if (options.zstd && zlib.createZstdCompress !== undefined) {
        const zstd = options.zstd === true ? {} : options.zstd;
        const { [ZSTD_c_compressionLevel]: level, ...rest } = zstd.params || {};
        codecs.zstd = {
            name: 'zstd',
            stream: () => zlib.createZstdCompress(zstd),
            whole: wholeWith(ZSTD, hasOnly(zstd, 'params') && hasOnly(rest) ? [integer(level, 1, 22, 3)] : null,
                zlib.zstdCompressSync, zlib.zstdCompress, zstd),
            now: level === undefined || level < 7 ? 4096 : 0,
        };
    }
    return codecs;
}

/* ---- a response ---- */

/* What a stream of node:zlib takes before its write() returns false */
const HIGH_WATER_MARK = getDefaultHighWaterMark(false);

const asBuffer = (bytes) => (bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes);

const lengthOf = (chunk, encoding) => (!chunk ? 0 : Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding));
const toBuffer = (chunk, encoding) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
/* Whether body has fewer bytes than that. To count those of a string takes as long as all the rest here, and most strings
 * are as short, or not, in characters */
const isShorter = (body, than) => body.length < than && (typeof body !== 'string' || body.length * 3 < than || Buffer.byteLength(body) < than);
const isUtf8 = (chunk, encoding) => typeof chunk === 'string'
    && (typeof encoding !== 'string' || encoding === 'utf8' || encoding === 'utf-8' || encoding === '');

/* Sets the headers that writeHead() was given, as on-headers does for the package */
function setHeaders(res, headers) {
    if (!Array.isArray(headers)) {
        for (const name of Object.keys(headers)) if (name) res.setHeader(name, headers[name]);
    } else if (Array.isArray(headers[0])) {
        for (const [name, value] of headers) if (name) res.setHeader(name, value);
    } else {
        if (headers.length % 2 !== 0) throw new TypeError('headers array is malformed');
        for (let i = 0; i < headers.length; i += 2) res.removeHeader(headers[i]);
        for (let i = 0; i < headers.length; i += 2) if (headers[i]) res.appendHeader(headers[i], headers[i + 1]);
    }
}

/* What comes before writeHead(), write() and end() of a response. methods has those that were there */
class Encoder {
    constructor(settings, req, res, methods) {
        this.settings = settings;
        this.req = req;
        this.res = res;
        this.methods = methods;
        /* the listeners of 'drain' that are not of who writes behind the middleware */
        this.drains = res.listenerCount('drain');
        this.decided = false;
        /* of codecsOf(), once decided; null for a response that is not compressed */
        this.codec = null;
        /* whether the whole body is there and below the threshold, where no Content-Length says it; and what that says */
        this.short = false;
        this.declared = NaN;
        /* the first part of a body, see write() */
        this.held = null;
        this.stream = null;
        this.ended = false;
        /* of a response of node:http2, which has no destroyed */
        this.closed = false;
    }

    /* Whether nobody gets the response any more */
    get gone() {
        return this.closed || this.res.destroyed;
    }

    /* How to compress the response, null for not at all: the questions of the package, in its order. Then its Vary is set, and
     * ahead of that the ETag of a body that tags() was given and that will be compressed */
    choose(body, weak, fast) {
        const { settings, req, res } = this;
        if (!settings.filter(req, res)) return null;
        const cacheControl = res.getHeader('Cache-Control');
        if (cacheControl && NO_TRANSFORM.test(cacheControl)) return null;

        this.declared = Number(res.getHeader('Content-Length'));
        const stays = this.declared < settings.threshold || this.short
            || (res.getHeader('Content-Encoding') || 'identity') !== 'identity' || req.method === 'HEAD';
        const codec = stays ? null : this.accepted();

        /* (the fast tag is a weak one) */
        if (codec !== null && body !== undefined) res.setHeader('ETag', etag(body, weak || fast, fast));
        if (res.getHeader('Vary') === undefined) res.setHeader('Vary', 'Accept-Encoding');
        else vary(res, 'Accept-Encoding');
        return codec;
    }

    /* What the request accepts of it, null for nothing */
    accepted() {
        const { codecs, negotiate, enforced } = this.settings;
        const accept = requestField(this.req, 'accept-encoding');
        return codecs[accept ? negotiate(accept) : enforced] ?? null;
    }

    decide(body, weak, fast) {
        const { res } = this;
        this.decided = true;
        /* again, after a send() that threw before the head was sent: the encoding set for that one is not the application's */
        if (this.codec !== null && res.getHeader('Content-Encoding') === this.codec.name) res.removeHeader('Content-Encoding');
        this.codec = null;
        const codec = this.choose(body, weak, fast);
        if (codec === null || this.gone) {
            if (res._encoder === this) res._encoder = null;
            return;
        }
        if (codec.whole === null && this.stream === null) this.open(codec);
        this.codec = codec;
        res.setHeader('Content-Encoding', codec.name);
        res.removeHeader('Content-Length');
    }

    /* Whether a file will surely go as it is, for res.sendFile(): asked before the head, and what is asked changes nothing */
    passes() {
        return this.settings.early && (!shouldCompress(this.req, this.res) || this.accepted() === null);
    }

    /* Decides for a body of res.send(), which has not set its length and its ETag yet. Returns whether the ETag is set now:
     * where the body will be compressed, as it is that of the body before. A length that the application set does not count */
    tags(body, weak, fast) {
        this.short = isShorter(body, this.settings.threshold);
        this.res.removeHeader('Content-Length');
        this.decide(body, weak, fast);
        return this.codec !== null;
    }

    writeHead(statusCode, reason, headers) {
        const { res, methods } = this;
        res.statusCode = statusCode;
        if (typeof reason !== 'string') {
            headers ??= reason;
            reason = undefined;
        }
        if (headers) setHeaders(res, headers);
        if (this.codec !== null && res.getHeader('Content-Encoding') === this.codec.name) {
            /* (set again, where a send() before this one threw) */
            res.removeHeader('Content-Length');
        } else if (!this.decided || this.codec !== null) {
            this.decide();
            /* changed by the filter */
            if (res.statusCode !== statusCode) return methods.writeHead.call(res, res.statusCode);
        }
        return reason === undefined ? methods.writeHead.call(res, statusCode) : methods.writeHead.call(res, statusCode, reason);
    }

    /* (a callback is not called where the response is compressed, here and in end(), as with the package) */
    write(chunk, encoding, callback) {
        const { res } = this;
        if (this.ended) return false;
        if (!res.headersSent) res.writeHead(res.statusCode);
        if (this.codec === null) return this.methods.write.call(res, chunk, encoding, callback);
        const data = toBuffer(chunk, encoding);
        if (this.stream === null) {
            /* The first part of a short body waits for the next call, which may be end(): express-session sends a response
             * without its last byte, and that once the session is saved */
            if (this.held === null && data.length <= this.declared && this.declared < HIGH_WATER_MARK && !this.gone) {
                this.held = data;
                return true;
            }
            this.open(this.codec);
        }
        return this.stream.write(data);
    }

    end(chunk, encoding, callback) {
        const { res } = this;
        if (this.ended) return false;
        if (!res.headersSent) {
            if (!this.decided && !res.getHeader('Content-Length')) this.short = lengthOf(chunk, encoding) < this.settings.threshold;
            res.writeHead(res.statusCode);
        }
        const { codec, held } = this;
        if (codec === null) return this.methods.end.call(res, chunk, encoding, callback);
        this.ended = true;
        if (this.stream !== null) return chunk ? this.stream.end(toBuffer(chunk, encoding)) : this.stream.end();
        let body = !chunk ? '' : isUtf8(chunk, encoding) ? chunk : toBuffer(chunk, encoding);
        if (held !== null) {
            this.held = null;
            body = Buffer.concat([held, toBuffer(body)]);
        }
        if (isShorter(body, codec.now)) {
            const result = codec.whole(body);
            if (result !== undefined) return this.send(asBuffer(result));
        } else if (isShorter(body, WHOLE_MAX)) {
            codec.whole(body, (result) => {
                if (this.gone) return;
                if (result !== undefined) this.send(asBuffer(result));
                else this.open(codec).end(body);
            });
            return res;
        }
        return this.open(codec).end(body);
    }

    /* Sends the body that was compressed in one piece: in one call, with its length, where nobody is between, or in the
     * two of the package. (That is also for node:http2, whose end() gives a body to write(), the one set here) */
    send(compressed) {
        const { res, methods } = this;
        if (methods === plain || methods.end === end) return methods.end.call(res, compressed);
        methods.write.call(res, compressed);
        return methods.end.call(res);
    }

    flush() {
        if (this.codec === null || this.ended) return;
        (this.stream ?? this.open(this.codec)).flush();
    }

    /* The stream for a body in parts: what the package makes for every response, and does with it */
    open(codec) {
        const { res, methods } = this;
        const stream = this.stream = codec.stream(this.declared);
        /* who waits to write more waits for the stream, not for the client */
        for (const listener of res.rawListeners('drain').slice(this.drains)) {
            res.removeListener('drain', listener);
            stream.on('drain', listener);
        }
        stream.on('data', (chunk) => {
            if (methods.write.call(res, chunk) === false) stream.pause();
        });
        stream.on('end', () => {
            methods.end.call(res);
        });
        res.on('drain', () => {
            stream.resume();
        });
        res.on('close', () => {
            stream.destroy();
            /* its handle keeps it until a full collection, and with its listeners the request */
            stream.removeAllListeners();
        });
        if (this.gone) stream.destroy();
        const encoder = this;
        const { on: listen } = res;
        const on = function on(type, listener) {
            return type === 'drain' && encoder.codec !== null ? stream.on(type, listener) : listen.call(this, type, listener);
        };
        res.on = on;
        if (this.held !== null) stream.write(this.held);
        this.held = null;
        return stream;
    }
}

function flush() {
    if (this._encoder !== null) this._encoder.flush();
}

/* Puts an encoder on the response itself, as the package does: where middleware before it has wrapped a method, or the
 * response is one of node:http. The functions go through variables, as V8 makes those written straight into a property
 * in the old generation (benchmark/optimizations/express-young-generation.md) */
function wrap(res, settings, req) {
    const encoder = new Encoder(settings, req, res, { writeHead: res.writeHead, write: res.write, end: res.end });
    const writeHead = function writeHead(statusCode, reason, headers) {
        return encoder.writeHead(statusCode, reason, headers);
    };
    const write = function write(chunk, encoding, callback) {
        return encoder.write(chunk, encoding, callback);
    };
    const end = function end(chunk, encoding, callback) {
        return encoder.end(chunk, encoding, callback);
    };
    const flush = function flush() {
        encoder.flush();
    };
    res.writeHead = writeHead;
    res.write = write;
    res.end = end;
    res.flush = flush;
    if (res.destroyed === undefined) {
        res.on('close', () => {
            encoder.closed = true;
        });
    }
}

const { writeHead, write, end } = ServerResponse.prototype;

function compression(options) {
    options = options || {};
    const codecs = codecsOf(options);
    const preferred = codecs.zstd === undefined ? ['br', 'gzip'] : ['zstd', 'br', 'gzip'];
    const settings = {
        filter: options.filter || shouldCompress,
        threshold: bytes.parse(options.threshold) ?? 1024,
        /* for a request that does not say what it accepts */
        enforced: options.enforceEncoding,
        codecs,
        /* Whether it may be decided before the response has all its headers: not by a filter of the application, which may
         * look at them, nor with options that only a stream knows, which can make it fail */
        early: !options.filter && Object.values(codecs).every(({ whole }) => whole !== null),
        negotiate: remembering((accept) => negotiate(accept, preferred)),
    };

    return function compression(req, res, next) {
        if (res._encoder === null && res.writeHead === writeHead && res.write === write && res.end === end) {
            res._encoder = new Encoder(settings, req, res, plain);
            res.flush = flush;
        } else {
            wrap(res, settings, req);
        }
        next();
    };
}

module.exports = compression;
module.exports.filter = shouldCompress;
