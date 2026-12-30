'use strict';

/* What answers a request no handler of an application answered, as the npm module finalhandler 2 does
 * for Express: 404 without an error; with one, the status of the error (400 to 599) or of the
 * response, else 500, and its stack outside production. The error is logged unless env is test */

const { AsyncResource } = require('async_hooks');
const encodeUrl = require('./lib/encodeurl');
const escapeHtml = require('./lib/escape-html');
const onFinished = require('./lib/on-finished');
const parseUrl = require('./lib/parseurl');
const statuses = require('./lib/statuses');
const { waiting, settle } = require('./prototypes');
const { declaredBody, hasNo, WITH_BODY, isNew, isPlain: isPlainRequest, answerAfterHandler } = require('./http');

const BEFORE_MESSAGE = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>';
const AFTER_MESSAGE = '</pre>\n</body>\n</html>\n';

/* ASCII on one line, without the characters escapeHtml() escapes */
const PLAIN_MESSAGE = /^[ !#-%(-;=?-~]*$/;

const isPlainMessage = (message) => typeof message === 'string' && PLAIN_MESSAGE.test(message) && message.indexOf('  ') === -1;

const htmlOf = (message) => escapeHtml(message).replaceAll('\n', '<br>').replaceAll('  ', ' &nbsp;');

function errorStatus(err) {
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 600) return err.status;
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600) return err.statusCode;
    return undefined;
}

/* What parseurl's parsePath returns without url.parse(): a url that starts with "/" and has none of the
 * characters url.parse() would escape, trim, or take as a fragment */
const NOT_PLAIN_URL = /[\t\n\f\r #\xa0\ufeff]/;

/* The characters of a path alone that encodeUrl() and escapeHtml() leave as it is, without a "%", by their codes. For a
 * short path the lookups cost a fraction of what a call of a regex does */
const PLAIN_CODES = new Uint8Array(128);
for (const [first, last] of ['!!', '$$', '(;', '==', '@_', 'az', '||', '~~']) PLAIN_CODES.fill(1, first.charCodeAt(0), last.charCodeAt(0) + 1);

function isPlainPath(url) {
    if (typeof url !== 'string' || url.charCodeAt(0) !== 0x2f) return false;
    for (let i = 1; i < url.length; i++) {
        const code = url.charCodeAt(i);
        if (code > 127 || PLAIN_CODES[code] === 0) return false;
    }
    return true;
}

/* a method as Node takes them */
const PLAIN_METHOD = /^[A-Z-]+$/;

const isPlainMiss = (method, url) => isPlainPath(url) && (method === 'GET' || PLAIN_METHOD.test(method));

function encodedName(req) {
    try {
        const url = req.originalUrl;
        if (typeof url === 'string' && url.charCodeAt(0) === 0x2f && !NOT_PLAIN_URL.test(url)) {
            const query = url.indexOf('?');
            return encodeUrl(query === -1 ? url : url.slice(0, query));
        }
        return encodeUrl(parseUrl.original(req).pathname);
    } catch (e) {
        return 'resource';
    }
}

/* Whether a request has a body, as RFC 9112 6.3 says: a Transfer-Encoding, or a Content-Length but 0 */
function hasBody(req, declared) {
    if (declared !== null) return declared.length !== 0;
    if (hasNo(req, WITH_BODY)) return false;
    const headers = req.headers;
    const length = headers['content-length'];
    return headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

function write(req, res, status, headers, message, isPlain) {
    const body = BEFORE_MESSAGE + (isPlain ? message : htmlOf(message)) + AFTER_MESSAGE;
    res.statusCode = status;
    if (req.httpVersionMajor < 2) res.statusMessage = statuses.message[status];
    res.removeHeader('Content-Encoding');
    res.removeHeader('Content-Language');
    res.removeHeader('Content-Range');
    if (headers !== undefined) for (const key of Object.keys(headers)) res.setHeader(key, headers[key]);
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', isPlain ? body.length : Buffer.byteLength(body, 'utf8'));
    if (req.method === 'HEAD') res.end();
    else res.end(body, 'utf8');
}

function send(req, res, status, headers, message, isPlain) {
    /* a request without a body has nothing to read: it is left alone, and the response goes when the handler returns */
    const declared = res._uws !== undefined ? declaredBody(req) : null;
    if (res._uws !== undefined && !hasBody(req, declared)) {
        answerAfterHandler(res, () => {
            if (!res.headersSent) write(req, res, status, headers, message, isPlain);
        });
        return;
    }
    /* (not asked of a new one, for which its socket would be made) */
    if ((res._uws === undefined || !isNew(req)) && onFinished.isFinished(req)) {
        write(req, res, status, headers, message, isPlain);
        return;
    }
    /* the request is read to its end first; a body that is here whole without a stream, as lib/body-parser.js reads it */
    const answer = () => {
        /* another answer may have gone out since, as when a handler throws after next(): write() would throw where nobody
         * catches it, and end the process */
        if (!res.headersSent) write(req, res, status, headers, message, isPlain);
    };
    const read = () => {
        req.unpipe();
        onFinished(req, answer);
        req.resume();
    };
    if (isPlainRequest(req)) {
        const scope = new AsyncResource('bound-anonymous-fn');
        if (req._takeBody(declared !== null ? declared.length : Number(req.headers['content-length']),
            () => scope.runInAsyncScope(answer), undefined, undefined, () => scope.runInAsyncScope(read))) return;
    }
    read();
}

function logerror(app, err) {
    if (app.get('env') !== 'test') console.error(err);
}

function handle(req, res, app, err) {
    if (waiting.req === req) settle();
    if (!err && res.headersSent) return;
    let status;
    let headers;
    let message;
    let isPlain;
    if (err) {
        status = errorStatus(err);
        if (status === undefined) {
            status = typeof res.statusCode === 'number' && res.statusCode >= 400 && res.statusCode <= 599 ? res.statusCode : 500;
        } else if (err.headers && typeof err.headers === 'object') {
            headers = { ...err.headers };
        }
        if ((app.get('env') || process.env.NODE_ENV || 'development') !== 'production') {
            message = err.stack;
            if (!message && typeof err.toString === 'function') message = err.toString();
        }
        message = message || statuses.message[status];
        isPlain = isPlainMessage(message);
    } else {
        status = 404;
        const { method, originalUrl } = req;
        isPlain = isPlainMiss(method, originalUrl);
        message = 'Cannot ' + method + ' ' + (isPlain ? originalUrl : encodedName(req));
    }
    if (err) setImmediate(logerror, app, err);
    if (res.headersSent) {
        if (req.socket) req.socket.destroy();
        return;
    }
    send(req, res, status, headers, message, isPlain);
}

function finalhandler(req, res, app) {
    /* the setting is read when an error is answered, not for every request: most end before this is called */
    return (err) => handle(req, res, app, err);
}

module.exports = finalhandler;
module.exports.handle = handle;
