/* serve-static 2.x, the version express@5.3.0 resolves and express.static is: a middleware that
 * answers GET and HEAD with the files under a root through send, redirects a directory to its path
 * with a slash, and hands everything else to next(). */

'use strict';

const { resolve } = require('path');
const url = require('url');
const { cachePolicy } = require('./cache-policy');
const encodeUrl = require('./encodeurl');
const escapeHtml = require('./escape-html');
const parseUrl = require('./parseurl');
const { precompressedOption } = require('./precompressed');

/* Not null itself: V8 keeps an object without a prototype as a hash table, slow to ask for an option that is not there */
const NO_OPTIONS = Object.create(null);

function serveStatic(root, options) {
    if (!root) throw new TypeError('root path required');
    if (typeof root !== 'string') throw new TypeError('root path must be a string');

    /* send reads its options from here; the ones not set here are looked up in `options` */
    const opts = Object.create(options || NO_OPTIONS);
    const fallthrough = opts.fallthrough !== false;
    const setHeaders = opts.setHeaders;
    if (setHeaders && typeof setHeaders !== 'function') {
        throw new TypeError('option setHeaders must be function');
    }
    if (opts.cache !== undefined) opts.cache = cachePolicy(opts);
    else opts.maxage = opts.maxage || opts.maxAge || 0;
    opts.root = resolve(root);
    precompressedOption(opts.precompressed);
    const onDirectory = opts.redirect !== false ? redirectDirectory : notFoundDirectory;
    /* loaded by the first middleware made, not with the module */
    const send = require('./send');

    return function serveStatic(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            if (fallthrough) return next();
            res.statusCode = 405;
            res.setHeader('Allow', 'GET, HEAD');
            res.setHeader('Content-Length', '0');
            res.end();
            return;
        }

        let path = parseUrl(req).pathname;
        /* the mount point itself redirects to its path with a slash */
        if (path === '/' && parseUrl.original(req).pathname.slice(-1) !== '/') path = '';

        const stream = send(req, path, opts);
        stream.on('directory', onDirectory);
        if (setHeaders) stream.on('headers', setHeaders);
        if (fallthrough) stream.fallThrough = next;
        stream.on('error', (err) => next(err));
        stream.pipe(res);
    };
}

/* 'directory' listeners, called on the send stream */
function notFoundDirectory() {
    this.error(404);
}

function redirectDirectory(res) {
    if (this.hasTrailingSlash()) {
        this.error(404);
        return;
    }
    /* the URL as the client sent it, with a slash after the path */
    const original = parseUrl.original(this.req);
    original.path = null;
    original.pathname = collapseLeadingSlashes(original.pathname + '/');
    const location = encodeUrl(url.format(original));
    const doc = '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Redirecting</title>\n' +
        '</head>\n<body>\n<pre>Redirecting to ' + escapeHtml(location) + '</pre>\n</body>\n</html>\n';
    res.statusCode = 301;
    res.setHeader('Content-Type', 'text/html; charset=UTF-8');
    res.setHeader('Content-Length', Buffer.byteLength(doc));
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Location', location);
    res.end(doc);
}

function collapseLeadingSlashes(str) {
    let i = 0;
    while (i < str.length && str.charCodeAt(i) === 0x2f) i++;
    return i > 1 ? '/' + str.slice(i) : str;
}

module.exports = serveStatic;
