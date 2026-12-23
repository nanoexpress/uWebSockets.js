'use strict';

/* What answers a request no handler of an application answered, as the npm module finalhandler 2 does
 * for Express: 404 without an error; with one, the status of the error (400 to 599) or of the
 * response, else 500, and its stack outside production. The error is logged unless env is test */

const encodeUrl = require('./lib/encodeurl');
const escapeHtml = require('./lib/escape-html');
const onFinished = require('./lib/on-finished');
const parseUrl = require('./lib/parseurl');
const statuses = require('./lib/statuses');
const { hasNo, WITH_BODY } = require('./http');

function htmlDocument(message) {
    const body = escapeHtml(message).replaceAll('\n', '<br>').replaceAll('  ', ' &nbsp;');
    return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>'
        + body + '</pre>\n</body>\n</html>\n';
}

function errorStatus(err) {
    if (typeof err.status === 'number' && err.status >= 400 && err.status < 600) return err.status;
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600) return err.statusCode;
    return undefined;
}

/* What parseurl's parsePath returns without url.parse(): a url that starts with "/" and has none of the
 * characters url.parse() would escape, trim, or take as a fragment */
const NOT_PLAIN_URL = /[\t\n\f\r #\xa0\ufeff]/;

function resourceName(req) {
    try {
        const url = req.originalUrl;
        if (typeof url === 'string' && url.charCodeAt(0) === 0x2f && !NOT_PLAIN_URL.test(url)) {
            const query = url.indexOf('?');
            return query === -1 ? url : url.slice(0, query);
        }
        return parseUrl.original(req).pathname;
    } catch (e) {
        return 'resource';
    }
}

/* Whether a request has a body, as RFC 9112 6.3 says: a Transfer-Encoding, or a Content-Length but 0 */
function hasBody(req) {
    if (hasNo(req, WITH_BODY)) return false;
    const headers = req.headers;
    const length = headers['content-length'];
    return headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

function write(req, res, status, headers, message) {
    const body = htmlDocument(message);
    res.statusCode = status;
    if (req.httpVersionMajor < 2) res.statusMessage = statuses.message[status];
    res.removeHeader('Content-Encoding');
    res.removeHeader('Content-Language');
    res.removeHeader('Content-Range');
    if (headers !== undefined) for (const key of Object.keys(headers)) res.setHeader(key, headers[key]);
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
    if (req.method === 'HEAD') res.end();
    else res.end(body, 'utf8');
}

function send(req, res, status, headers, message) {
    /* a request without a body has nothing to read: it is left alone, and the response goes now */
    if (!hasBody(req) || onFinished.isFinished(req)) {
        write(req, res, status, headers, message);
        return;
    }
    /* the request is read to its end first */
    req.unpipe();
    onFinished(req, () => write(req, res, status, headers, message));
    req.resume();
}

function logerror(app, err) {
    if (app.get('env') !== 'test') console.error(err);
}

function handle(req, res, app, err) {
    if (!err && res.headersSent) return;
    let status;
    let headers;
    let message;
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
    } else {
        status = 404;
        message = 'Cannot ' + req.method + ' ' + encodeUrl(resourceName(req));
    }
    if (err) setImmediate(logerror, app, err);
    if (res.headersSent) {
        if (req.socket) req.socket.destroy();
        return;
    }
    send(req, res, status, headers, message);
}

function finalhandler(req, res, app) {
    /* the setting is read when an error is answered, not for every request: most end before this is called */
    return (err) => handle(req, res, app, err);
}

module.exports = finalhandler;
module.exports.handle = handle;
