'use strict';

/* The prototype of responses: what lib/response.js of Express defines, over http.js */

const path = require('path');
/* the global of this name is an accessor in Node: a call for each use */
const { Buffer } = require('buffer');
const encodeUrl = require('./lib/encodeurl');
const escapeHtml = require('./lib/escape-html');
const onFinished = require('./lib/on-finished');
const mime = require('./lib/mime-types');
const statuses = require('./lib/statuses');
const vary = require('./lib/vary');
const { ownString } = require('./lib/cached');
const etag = require('./lib/etag');
const { normalizeType, normalizeTypes, setCharset, etag: strongETag, wetag: weakETag } = require('./utils');
const { get: getSetting, set: setSetting } = require('./application');
const { ServerResponse, endTagged, sendsTagged, countLater, mayCount, endCounted, fieldsOf, isCopied, takeCopySpace, leaveCopySpace, hasPlainHeaders, typeBody, addValue, addValues, setValid } = require('./http');
const request = require('./request');
const { fastETag } = require('../index.js');

/* What few responses use is loaded on first use: send for files, the cookie modules, content-disposition and the
 * deprecations of res.redirect() here, http-errors where it is called */
let send;
let cookie;
let cookieSignature;
let contentDisposition;
let deprecate;

/* What the body goes to when nothing wrapped res.end(), which then cannot see whether it is a Buffer */
const plainEnd = ServerResponse.prototype.end;
/* the getter that a property of a request comes from, wherever it was defined */
const getterOf = Object.prototype.__lookupGetter__;
const plainFresh = getterOf.call(request, 'fresh');
/* Up to this many characters a body string goes to the addon as it is, which writes its UTF-8 once for the ETag and
 * the body. There is no limit under Bun, and on x64 from Node 24 on, where the addon writes any string in one pass of
 * its own: no Buffer is as cheap. Elsewhere V8 writes it, in two passes when it is longer than the addon's pool, and a
 * longer string is made a Buffer once, as Express does */
const isBun = process.versions.bun !== undefined;
const STRING_BODY_MAX = isBun || (process.arch === 'x64' && parseInt(process.versions.v8) >= 13)
    ? Infinity : 16384;
const WEAK = { weak: true };
const STRONG = { weak: false };

/* Content-Type values as res.set() makes them, and as res.send() gives them its charset: an application
 * sends the same few types, which then are neither looked up nor parsed again. Bounded, for one that
 * makes them up */
const TYPES_MAX = 64;
const CONTENT_TYPES = new Map();
const UTF8_TYPES = new Map();
const UTF8 = '; charset=utf-8';
/* lowercase as the parser would give it back */
const BARE_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
const NAMED_TYPES = new Map();

function contentTypeOf(value) {
    /* res.json always starts with this type. Keep middleware's set() call. */
    if (value === 'application/json') return 'application/json; charset=utf-8';
    let type = CONTENT_TYPES.get(value);
    if (type === undefined) {
        if (typeof value !== 'string' || CONTENT_TYPES.size === TYPES_MAX) return mime.contentType(value);
        const own = ownString(value);
        type = mime.contentType(own);
        CONTENT_TYPES.set(own, type);
    }
    return type;
}

function utf8Type(type) {
    let value = UTF8_TYPES.get(type);
    if (value === undefined) {
        /* a type with no parameter but the wanted charset, as most have, needs no parser: V8 would compile that one of
         * content-type at the first response */
        const own = UTF8_TYPES.size < TYPES_MAX ? ownString(type) : type;
        const bare = own.endsWith(UTF8) ? own.slice(0, -UTF8.length) : own;
        value = BARE_TYPE.test(bare) ? bare + UTF8 : setCharset(own, 'utf-8');
        if (UTF8_TYPES.size < TYPES_MAX) UTF8_TYPES.set(own, value);
    }
    return value;
}

/* What res.type() makes of "html" or ".png", or of a type as it is */
const namedType = (type) => (type.indexOf('/') === -1 ? mime.contentType(type) || 'application/octet-stream' : type);

/* The same as res.set() then makes it, of a text */
function namedContentType(name) {
    let type = NAMED_TYPES.get(name);
    if (type === undefined) {
        /* a program's own req.accepts() may give what is no string */
        if (typeof name !== 'string' || NAMED_TYPES.size === TYPES_MAX) return contentTypeOf(namedType(name));
        const own = ownString(name);
        type = contentTypeOf(namedType(own));
        NAMED_TYPES.set(own, type);
    }
    return type;
}

const res = Object.create(ServerResponse.prototype);

module.exports = res;

res.status = function status(code) {
    if (!Number.isInteger(code)) {
        throw new TypeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be an integer.`);
    }
    if (code < 100 || code > 999) {
        throw new RangeError(`Invalid status code: ${JSON.stringify(code)}. Status code must be greater than 99 and less than 1000.`);
    }
    this.statusCode = code;
    return this;
};

res.links = function (links) {
    let link = this.get('Link') || '';
    if (link) link += ', ';
    let separator = '';
    for (const rel of Object.keys(links)) {
        link += separator + (Array.isArray(links[rel])
            ? links[rel].map((single) => `<${single}>; rel="${rel}"`).join(', ')
            : `<${links[rel]}>; rel="${rel}"`);
        separator = ', ';
    }
    return this.set('Link', link);
};

res.send = function send(body) {
    let chunk = body;
    let encoding;
    const req = this.req;
    const app = this.app;

    switch (typeof chunk) {
        case 'string':
            encoding = 'utf8';
            if (typesPlainly(this)) typeBody(this, setTextType, 'typedText');
            else setTextType(this);
            break;
        case 'boolean':
        case 'number':
        case 'object':
            if (chunk === null) {
                chunk = '';
            } else if (ArrayBuffer.isView(chunk)) {
                if (typesPlainly(this)) typeBody(this, setBytesType, 'typedBytes');
                else setBytesType(this);
            } else {
                return this.json(chunk);
            }
            break;
    }

    return sendBody(this, req, app, chunk, encoding);
};

/* Whether nothing of the program sees what send() does to the Content-Type */
const typesPlainly = (res) => res.get === plainGet && res.set === plainSet && res.type === plainType && hasPlainHeaders(res);

/* Whether send() asks no getter and no method of the program for the answer to a HEAD request, which one call then can
 * send as well. (150 ns: too much for the answer to any GET) */
const asksNobody = (req, res) => res.get === plainGet && hasPlainHeaders(res) && getterOf.call(req, 'fresh') === plainFresh;

/* The same for the answer to a conditional request, for which send() may set the status as well */
const freshAsksNobody = (req, res) => res.status === plainStatus && asksNobody(req, res);

/* Whether the program put a req.fresh of its own in the place of the getter for all requests of an application, which
 * send() then asks for each of them. Looked at once, for the first response */
function replacesFresh(app) {
    if (app._replacesFresh === undefined) {
        Object.defineProperty(app, '_replacesFresh', { value: getterOf.call(app.request, 'fresh') !== plainFresh });
    }
    return app._replacesFresh;
}

/* The Content-Type of a text: the one it has in UTF-8, or HTML */
function setTextType(res) {
    const type = res.get('Content-Type');
    if (typeof type === 'string') res.set('Content-Type', utf8Type(type));
    else res.type('html');
}

function setBytesType(res) {
    if (!res.get('Content-Type')) res.type('bin');
}

function sendBody(res, req, app, chunk, encoding) {
    /* as in res.json() */
    const etagFn = app.get === getSetting && app.set === setSetting ? app.settings['etag fn'] : app.get('etag fn');
    const generateETag = !res.get('ETag') && typeof etagFn === 'function';
    /* the ETag functions of the package take a string as it is: no Buffer of it is made for them */
    const fast = etagFn === fastETag;
    const builtInETag = generateETag && (etagFn === weakETag || etagFn === strongETag || fast);
    let len;
    let isFresh;
    let space = null;
    if (chunk !== undefined) {
        if ((typeof chunk === 'string' || !Buffer.isBuffer(chunk)) && (generateETag || !(chunk.length < 1000))) {
            const isUnseen = (builtInETag || !generateETag) && res.end === plainEnd;
            if (isUnseen && typeof chunk === 'string' && chunk.length < STRING_BODY_MAX) {
                /* Express makes a Buffer of the string here, for its ETag or its length. The string goes as it is,
                 * the same bytes, also for a lone surrogate; 'utf-8' has its head written as Node writes the head of a
                 * Buffer, in Latin-1 (see _utf8Head in http.js) */
                encoding = 'utf-8';
            } else if (isUnseen && isCopied(res, chunk)) {
                const { length } = chunk;
                space = takeCopySpace(length);
                space.set(chunk);
                chunk = space.subarray(0, length);
            } else {
                chunk = Buffer.from(chunk, encoding);
                encoding = undefined;
            }
        }
        /* or uWS makes the tag, and counts the body, as it sends it, where nothing can tell (see endTagged) */
        /* not behind a res.set() that a program put in its place, which is called with the two fields */
        if (builtInETag && res.set === plainSet && (req.method !== 'HEAD' || asksNobody(req, res)) && !replacesFresh(app)
            && endTagged(res, chunk, encoding, etagFn === weakETag, fast, freshAsksNobody)) {
            if (space !== null && res.end === plainEnd) leaveCopySpace(res, space);
            return res;
        }
        /* the same without a tag: then all that is asked is req.fresh */
        if (!generateETag && mayCount(res) && hasPlainFields(res)) {
            countLater(res, chunk);
            isFresh = askFresh(req, res);
            if (!isFresh && endCounted(res, chunk, encoding)) {
                if (space !== null && res.end === plainEnd) leaveCopySpace(res, space);
                return res;
            }
            fieldsOf(res);
        }

        len = Buffer.byteLength(chunk, encoding);
        /* Content-Length and Transfer-Encoding do not go together */
        if (!res.get('Transfer-Encoding')) res.set('Content-Length', len);
    }

    if (generateETag && len !== undefined) {
        const tag = builtInETag && !fast ? etag(chunk, etagFn === weakETag ? WEAK : STRONG) : etagFn(chunk, encoding);
        if (tag) res.set('ETag', tag);
    }

    if (isFresh ?? req.fresh) res.status(304);

    if (res.statusCode === 204 || res.statusCode === 304) {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
        res.removeHeader('Transfer-Encoding');
        chunk = '';
    }

    if (res.statusCode === 205) {
        res.set('Content-Length', '0');
        res.removeHeader('Transfer-Encoding');
        chunk = '';
    }

    if (req.method === 'HEAD') res.end();
    else res.end(chunk, encoding);
    if (space !== null && res.end === plainEnd) leaveCopySpace(res, space);
    return res;
}

const plainSend = res.send;
const plainStatus = res.status;

function stringify(value, replacer, spaces, escape) {
    const json = replacer || spaces ? JSON.stringify(value, replacer, spaces) : JSON.stringify(value);
    /* most have none of the three, which these searches tell many times faster than the regex */
    if (escape && typeof json === 'string' && (json.includes('<') || json.includes('>') || json.includes('&'))) {
        return json.replace(/[<>&]/g, (c) => (c === '<' ? '\\u003c' : c === '>' ? '\\u003e' : '\\u0026'));
    }
    return json;
}

/* The JSON of a value as the settings of the application say. Read them afresh, including inherited values on mounted
 * apps, and preserve calls through either accessor when middleware wraps it. */
function appJson(app, value) {
    return app.get === getSetting && app.set === setSetting
        ? stringify(value, app.settings['json replacer'], app.settings['json spaces'], app.settings['json escape'])
        : stringify(value, app.get('json replacer'), app.get('json spaces'), app.get('json escape'));
}

res.json = function json(obj) {
    const body = appJson(this.app, obj);
    if (!this.get('Content-Type')) {
        /* What set() and send() come to when middleware can observe neither header operation. */
        if (typeof body === 'string' && hasPlainFields(this) && this.send === plainSend) {
            this.setHeader('Content-Type', 'application/json; charset=utf-8');
            return sendBody(this, this.req, this.app, body, 'utf8');
        }
        this.set('Content-Type', 'application/json');
    }
    return this.send(body);
};

res.jsonp = function jsonp(obj) {
    const { app } = this;
    let body = appJson(app, obj);
    const name = app.get === getSetting && app.set === setSetting ? app.settings['jsonp callback name'] : app.get('jsonp callback name');
    let callback = this.req.query[name];
    if (Array.isArray(callback)) callback = callback[0];
    const isCalled = typeof callback === 'string' && callback.length !== 0;
    /* a text whose type is set here goes on without send(), which would set it again, as in res.json() */
    const isPlain = hasPlainFields(this);
    let isTyped = false;
    if (!this.get('Content-Type') && !(isCalled && isPlain)) {
        this.set('X-Content-Type-Options', 'nosniff');
        this.set('Content-Type', 'application/json');
        isTyped = true;
    }
    if (isCalled) {
        this.set('X-Content-Type-Options', 'nosniff');
        this.set('Content-Type', 'text/javascript');
        isTyped = true;
        callback = callback.replace(/[^[\]\w$.]/g, '');
        if (body === undefined) {
            body = '';
        } else if (typeof body === 'string') {
            /* characters JSON allows and JavaScript does not */
            if (body.includes('\u2028')) body = body.replace(/\u2028/g, '\\u2028');
            if (body.includes('\u2029')) body = body.replace(/\u2029/g, '\\u2029');
        }
        /* the comment guards against "Rosetta Flash" JSONP abuse */
        body = '/**/ typeof ' + callback + " === 'function' && " + callback + '(' + body + ');';
    }
    return isTyped && isPlain && typeof body === 'string' && this.send === plainSend ? sendBody(this, this.req, app, body, 'utf8') : this.send(body);
};

res.sendStatus = function sendStatus(statusCode) {
    const message = statuses.message[statusCode];
    const body = message || String(statusCode);
    this.status(statusCode);
    if (typeof message === 'string' && this.send === plainSend && this.type === plainType && hasPlainFields(this)
        && sendMessage(this, message)) return this;
    this.type('txt');
    return this.send(body);
};

/* The entity tags of the messages of the codes, which are few: made once, for each ETag function of the package */
const MESSAGE_TAGS = new Map([[weakETag, new Map()], [strongETag, new Map()], [fastETag, new Map()]]);

/* What type() and send() come to for the message of a code, where nothing sees the steps between. False, with nothing
 * done, where something may */
function sendMessage(res, message) {
    const { app, req } = res;
    if (app.get !== getSetting || app.set !== setSetting || res.removeHeader !== ServerResponse.prototype.removeHeader
        || sendsTagged(res) !== true || req.method === 'HEAD') return false;
    const etagFn = app.settings['etag fn'];
    const tags = MESSAGE_TAGS.get(etagFn);
    if (tags === undefined && typeof etagFn === 'function') return false;
    let body = message;
    if (res.statusCode === 204 || res.statusCode === 304) {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
        body = '';
    } else {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        /* the messages are ASCII */
        res.setHeader('Content-Length', String(message.length));
    }
    if (tags !== undefined) {
        let tag = tags.get(message);
        if (tag === undefined) tags.set(message, tag = etagFn(message, 'utf8'));
        res.setHeader('ETag', tag);
    }
    /* as Express's send(), which makes a Buffer of the text for its tag: the head of what comes with a string is in UTF-8 */
    res.end(body, tags !== undefined ? 'utf-8' : 'utf8');
    return true;
}

/* Pipes the file stream of send into the response; callback(err) once, with ECONNABORTED or EISDIR as Express sets them.
 * The response finishing before the end of the file is an abort, but where send found the file and sent no stream
 * (HEAD, 304, a file read whole). Express tells them apart by send's 'stream' event; this asks send (streaming), as
 * send reads a file whole only where nobody listens to 'stream' */
function sendfile(response, file, options, callback) {
    let done = false;
    let found = false;

    const finish = (err) => {
        if (done) return;
        done = true;
        callback(err);
    };
    const codeError = (message, code) => {
        const err = new Error(message);
        err.code = code;
        return err;
    };
    const onaborted = () => finish(codeError('Request aborted', 'ECONNABORTED'));

    file.on('directory', () => finish(codeError('EISDIR, read', 'EISDIR')));
    file.on('end', () => finish());
    file.on('error', finish);
    file.on('file', () => {
        found = true;
    });
    onFinished(response, (err) => {
        if (err && err.code === 'ECONNRESET') return onaborted();
        if (err) return finish(err);
        if (done) return;
        setImmediate(() => {
            if ((!found || file.streaming) && !done) {
                onaborted();
                return;
            }
            finish();
        });
    });
    if (options.headers) {
        file.on('headers', (target) => {
            for (const key of Object.keys(options.headers)) target.setHeader(key, options.headers[key]);
        });
    }
    file.pipe(response);
}

res.sendFile = function sendFile(filePath, options, callback) {
    let done = callback;
    const req = this.req;
    const next = req.next;
    let opts = options || {};
    if (!filePath) throw new TypeError('path argument is required to res.sendFile');
    if (typeof filePath !== 'string') throw new TypeError('path must be a string to res.sendFile');
    if (typeof options === 'function') {
        done = options;
        opts = {};
    }
    if (!opts.root && !path.isAbsolute(filePath)) throw new TypeError('path must be absolute or specify root to res.sendFile');
    const pathname = encodeURI(filePath);
    opts.etag = this.app.enabled('etag');
    const file = (send ??= require('./lib/send'))(req, pathname, opts);
    file.isSilent = !done;
    sendfile(this, file, opts, (err) => {
        if (done) return done(err);
        if (err && err.code === 'EISDIR') return next();
        /* all but write errors go on */
        if (err && err.code !== 'ECONNABORTED' && err.syscall !== 'write') next(err);
    });
};

res.download = function download(filePath, filename, options, callback) {
    let done = callback;
    let name = filename;
    let opts = options || null;
    if (typeof filename === 'function') {
        done = filename;
        name = null;
        opts = null;
    } else if (typeof options === 'function') {
        done = options;
        opts = null;
    }
    /* the options may be where the filename is */
    if (typeof filename === 'object' && (typeof options === 'function' || options === undefined)) {
        name = null;
        opts = filename;
    }
    const headers = { 'Content-Disposition': (contentDisposition ??= require('./lib/content-disposition')).create(path.basename(name || filePath)) };
    if (opts && opts.headers) {
        for (const key of Object.keys(opts.headers)) {
            if (key.toLowerCase() !== 'content-disposition') headers[key] = opts.headers[key];
        }
    }
    /* The options of a plain object are copied: as the prototype of another, a new one for each request has a layout of
     * its own in V8, and each look for an option behind it is a slow one. */
    if (!opts || Object.getPrototypeOf(opts) === Object.prototype) {
        opts = { ...opts, headers };
    } else {
        opts = Object.create(opts);
        opts.headers = headers;
    }
    const fullPath = !opts.root ? path.resolve(filePath) : filePath;
    return this.sendFile(fullPath, opts, done);
};

res.contentType = res.type = function contentType(type) {
    if (typeof type !== 'string' || this.set !== plainSet) return this.set('Content-Type', namedType(type));
    this.setHeader('Content-Type', namedContentType(type));
    return this;
};
const plainType = res.type;

/* The one of the types that the request accepts, as the type of the response, or false */
function negotiate(res, types) {
    const type = types.length > 0 ? res.req.accepts(types) : false;
    const isPlain = hasPlainFields(res);
    if (isPlain && res.vary === plainVary && res.getHeader('Vary') === undefined) res.setHeader('Vary', 'Accept');
    else res.vary('Accept');
    if (!type) return type;
    /* the name of a type: what res.set() makes of its type is known */
    if (isPlain && type.indexOf('/') === -1) res.setHeader('Content-Type', namedContentType(type));
    else res.set('Content-Type', normalizeType(type).value);
    return type;
}

res.format = function (obj) {
    const req = this.req;
    const next = req.next;
    const keys = Object.keys(obj).filter((v) => v !== 'default');
    const key = negotiate(this, keys);
    if (key) {
        obj[key](req, this, next);
    } else if (obj.default) {
        obj.default(req, this, next);
    } else {
        next(require('./lib/http-errors')(406, { types: normalizeTypes(keys).map((o) => o.value) }));
    }
    return this;
};

const plainFormat = res.format;

res.attachment = function attachment(filename) {
    const name = filename !== undefined ? path.basename(filename) : undefined;
    if (name) this.type(path.extname(name));
    this.set('Content-Disposition', (contentDisposition ??= require('./lib/content-disposition')).create(name));
    return this;
};

/* req.fresh behind countLater(): where a getter of the program throws, the response keeps the length of this body, as with Express */
function askFresh(req, res) {
    try {
        return req.fresh;
    } catch (err) {
        fieldsOf(res);
        throw err;
    }
}

/* Whether nothing sees a field go by that is set without these calls */
const hasPlainFields = (res) => res.get === plainGet && res.set === plainSet && hasPlainHeaders(res);

res.append = function append(field, val) {
    if (typeof val === 'string' ? hasPlainFields(this) && addValue(this, field, val, false)
        : Array.isArray(val) && hasPlainFields(this) && addValues(this, field, val)) return this;
    const prev = this.get(field);
    let value = val;
    if (prev) {
        value = Array.isArray(prev) ? prev.concat(val) : Array.isArray(val) ? [prev].concat(val) : [prev, val];
    }
    return this.set(field, value);
};

const plainAppend = res.append;

res.set = res.header = function header(field, val) {
    if (arguments.length === 2) {
        let value = typeof val === 'string' ? val : Array.isArray(val) ? val.map(String) : String(val);
        /* the name res.type() and res.send() give is not lower-cased again */
        if (field.length === 12 && (field === 'Content-Type' || field.toLowerCase() === 'content-type')) {
            if (Array.isArray(value)) throw new TypeError('Content-Type cannot be set to an Array');
            value = contentTypeOf(value);
        }
        this.setHeader(field, value);
    } else {
        for (const key in field) this.set(key, field[key]);
    }
    return this;
};

const plainSet = res.set;

res.get = function (field) {
    return this.getHeader(field);
};
const plainGet = res.get;

res.clearCookie = function clearCookie(name, options) {
    /* expires in the past, and no maxAge to override it */
    const opts = { path: '/', ...options, expires: new Date(1) };
    if ('maxAge' in opts) delete opts.maxAge;
    return this.cookie(name, '', opts);
};

res.cookie = function (name, value, options) {
    const opts = { ...options };
    const secret = this.req.secret;
    const signed = opts.signed;
    if (signed && !secret) throw new Error('cookieParser("secret") required for signed cookies');
    let val = typeof value === 'object' ? 'j:' + JSON.stringify(value) : String(value);
    if (signed) val = 's:' + (cookieSignature ??= require('./lib/cookie-signature')).sign(val, secret);
    if (opts.maxAge != null) {
        const maxAge = opts.maxAge - 0;
        if (!isNaN(maxAge)) {
            opts.expires = new Date(Date.now() + maxAge);
            opts.maxAge = Math.floor(maxAge / 1000);
        }
    }
    if (opts.path == null) opts.path = '/';
    const { serialize, isPlain } = cookie ??= require('./lib/cookie');
    const text = serialize(name, String(val), opts);
    if (!hasPlainFields(this) || this.append !== plainAppend || !addValue(this, 'Set-Cookie', text, isPlain(name, opts))) this.append('Set-Cookie', text);
    return this;
};

res.location = function location(url) {
    const address = encodeUrl(url);
    if (!hasPlainFields(this)) return this.set('Location', address);
    setValid(this, 'Location', address);
    return this;
};
const plainLocation = res.location;

function redirectBody(type, status, address) {
    if (!type) return '';
    const message = statuses.message[status];
    if (type === 'text') return message + '. Redirecting to ' + address;
    return '<!DOCTYPE html><head><title>' + message + '</title></head><body><p>' + message + '. Redirecting to ' + escapeHtml(address) + '</p></body>';
}

res.redirect = function redirect(url) {
    let address = url;
    let body;
    let status = 302;
    if (arguments.length === 2) {
        status = arguments[0];
        address = arguments[1];
    }
    if (!address || typeof address !== 'string' || typeof status !== 'number') deprecate ??= require('./lib/depd')('express');
    if (!address) deprecate('Provide a url argument');
    if (typeof address !== 'string') deprecate('Url must be a string');
    if (typeof status !== 'number') deprecate('Status must be a number');
    /* then the address is in ASCII, and so is the body */
    const isPlain = this.location === plainLocation && hasPlainFields(this);
    if (isPlain) setValid(this, 'Location', address = encodeUrl(address));
    else address = this.location(address).get('Location');
    if (this.format === plainFormat) {
        body = redirectBody(negotiate(this, ['text', 'html']), status, address);
    } else {
        this.format({
            text() { body = redirectBody('text', status, address); },
            html() { body = redirectBody('html', status, address); },
            default() { body = redirectBody(false, status, address); },
        });
    }
    this.status(status);
    if (isPlain) setValid(this, 'Content-Length', String(body.length));
    else this.set('Content-Length', Buffer.byteLength(body));
    if (this.req.method === 'HEAD') this.end();
    else this.end(body);
};

res.vary = function (field) {
    vary(this, field);
    return this;
};
const plainVary = res.vary;

res.render = function render(view, options, callback) {
    const app = this.req.app;
    let done = callback;
    let opts = options || {};
    const req = this.req;
    if (typeof options === 'function') {
        done = options;
        opts = {};
    }
    opts._locals = this.locals;
    done = done || ((err, str) => {
        if (err) return req.next(err);
        this.send(str);
    });
    app.render(view, opts, done);
};
