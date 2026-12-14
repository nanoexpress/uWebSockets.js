/* send 1.x, the version express@5.3.0 resolves: send(req, path, options).pipe(res) answers a request
 * with a file, with conditional and range requests, and emits error, directory, file, headers, stream
 * and end. Written against the req/res interface of node:http, so it serves node:http and the layer. */

'use strict';

const fs = require('fs');
const { extname, join, normalize, resolve, sep } = require('path');
const Stream = require('stream');
const createError = require('./http-errors');
const encodeUrl = require('./encodeurl');
const escapeHtml = require('./escape-html');
const etag = require('./etag');
const fresh = require('./fresh');
const mime = require('./mime-types');
const parseRange = require('./range-parser');
const statuses = require('./statuses');

const MAX_MAXAGE = 365 * 24 * 60 * 60 * 1000;

/* maxAge strings are durations of the ms module: '500', '1d', '2.5 hrs' */
const DURATION = /^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/i;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const YEAR = 365.25 * DAY;
const DURATION_UNITS = {
    ms: 1, msec: 1, msecs: 1, millisecond: 1, milliseconds: 1,
    s: SECOND, sec: SECOND, secs: SECOND, second: SECOND, seconds: SECOND,
    m: MINUTE, min: MINUTE, mins: MINUTE, minute: MINUTE, minutes: MINUTE,
    h: HOUR, hr: HOUR, hrs: HOUR, hour: HOUR, hours: HOUR,
    d: DAY, day: DAY, days: DAY,
    w: WEEK, week: WEEK, weeks: WEEK,
    y: YEAR, yr: YEAR, yrs: YEAR, year: YEAR, years: YEAR,
};

/* a ".." segment, between either separator */
const UP_PATH = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const BYTES_RANGE = /^ *bytes=/;

function send(req, path, options) {
    return new SendStream(req, path, options);
}

/* The options as the methods use them. Invalid ones throw here, so on each send() call */
class Settings {
    constructor(opts) {
        this.acceptRanges = opts.acceptRanges !== undefined ? Boolean(opts.acceptRanges) : true;
        this.cacheControl = opts.cacheControl !== undefined ? Boolean(opts.cacheControl) : true;
        this.etag = opts.etag !== undefined ? Boolean(opts.etag) : true;
        this.dotfiles = opts.dotfiles !== undefined ? opts.dotfiles : 'ignore';
        if (this.dotfiles !== 'ignore' && this.dotfiles !== 'allow' && this.dotfiles !== 'deny') {
            throw new TypeError('dotfiles option must be "allow", "deny", or "ignore"');
        }
        this.extensions = opts.extensions !== undefined ? listOption(opts.extensions, 'extensions option') : [];
        this.immutable = opts.immutable !== undefined ? Boolean(opts.immutable) : false;
        this.index = opts.index !== undefined ? listOption(opts.index, 'index option') : ['index.html'];
        this.lastModified = opts.lastModified !== undefined ? Boolean(opts.lastModified) : true;
        this.maxAge = maxAgeOption(opts.maxAge || opts.maxage);
        this.root = opts.root ? resolve(opts.root) : null;
    }
}

function listOption(value, name) {
    const list = [].concat(value || []);
    for (let i = 0; i < list.length; i++) {
        if (typeof list[i] !== 'string') throw new TypeError(name + ' must be array of strings or false');
    }
    return list;
}

function maxAgeOption(value) {
    let ms;
    if (typeof value === 'string') {
        /* what ms throws for the one string it does not take */
        if (value === '') throw new Error('val is not a non-empty string or a valid number. val=""');
        const match = value.length <= 100 ? DURATION.exec(value) : null;
        ms = match === null ? NaN
            : parseFloat(match[1]) * DURATION_UNITS[match[2] === undefined ? 'ms' : match[2].toLowerCase()];
    } else {
        ms = Number(value);
    }
    return isNaN(ms) ? 0 : Math.min(Math.max(0, ms), MAX_MAXAGE);
}

class SendStream extends Stream {
    constructor(req, path, options) {
        super();
        this.options = options || {};
        this.path = path;
        this.req = req;
        this.res = undefined;
        this.settings = new Settings(this.options);
    }

    /* Emits the error when there are listeners, else answers with a page of the status */
    error(status, err) {
        if (this.listenerCount('error') !== 0) {
            return this.emit('error', httpError(status, err));
        }
        const res = this.res;
        const doc = htmlDocument('Error', escapeHtml(statuses.message[status] || String(status)));
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        if (err && err.headers) {
            for (const name of Object.keys(err.headers)) res.setHeader(name, err.headers[name]);
        }
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/html; charset=UTF-8');
        res.setHeader('Content-Length', Buffer.byteLength(doc));
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(doc);
    }

    hasTrailingSlash() {
        return this.path[this.path.length - 1] === '/';
    }

    pipe(res) {
        const root = this.settings.root;
        this.res = res;

        let path = decode(this.path);
        if (path === -1 || path.indexOf('\0') !== -1) {
            this.error(400);
            return res;
        }

        let parts;
        if (root !== null) {
            if (path) path = normalize('.' + sep + path);
            if (UP_PATH.test(path)) {
                this.error(403);
                return res;
            }
            parts = path.split(sep);
            path = join(root, path);
        } else {
            if (UP_PATH.test(path)) {
                this.error(403);
                return res;
            }
            parts = normalize(path).split(sep);
            path = resolve(path);
        }

        if (this.settings.dotfiles !== 'allow' && containsDotFile(parts)) {
            this.error(this.settings.dotfiles === 'deny' ? 403 : 404);
            return res;
        }

        if (this.settings.index.length !== 0 && this.hasTrailingSlash()) {
            this.sendIndex(path, 0, null);
        } else {
            this.sendFile(path);
        }
        return res;
    }

    /* Sends the file found at `path`; the 'file' listeners may replace this method */
    send(path, stat) {
        const res = this.res;
        const req = this.req;
        const options = this.options;
        let len = stat.size;
        let offset = options.start || 0;

        if (res.headersSent) {
            this.error(500, new Error('Can\'t set headers after they are sent.'));
            return;
        }

        this.setHeader(path, stat);

        /* Content-Type is set after the conditions: a 304 would remove it again */
        const headers = req.headers;
        if (headers['if-match'] || headers['if-unmodified-since'] || headers['if-none-match'] || headers['if-modified-since']) {
            if (this.isPreconditionFailure()) {
                this.type(path);
                this.error(412);
                return;
            }
            const status = res.statusCode;
            if (((status >= 200 && status < 300) || status === 304) && this.isFresh()) {
                this.notModified();
                return;
            }
        }
        this.type(path);

        len = Math.max(0, len - offset);
        if (options.end !== undefined) {
            const bytes = options.end - offset + 1;
            if (len > bytes) len = bytes;
        }

        let range = headers.range;
        if (this.settings.acceptRanges && BYTES_RANGE.test(range)) {
            range = parseRange(len, range, { combine: true });
            if (!this.isRangeFresh()) range = -2;
            if (range === -1) {
                res.setHeader('Content-Range', 'bytes */' + len);
                this.error(416, { headers: { 'Content-Range': res.getHeader('Content-Range') } });
                return;
            }
            /* a malformed range, or several, gets the whole file */
            if (range !== -2 && range.length === 1) {
                res.statusCode = 206;
                res.setHeader('Content-Range', 'bytes ' + range[0].start + '-' + range[0].end + '/' + len);
                offset += range[0].start;
                len = range[0].end - range[0].start + 1;
            }
        }

        res.setHeader('Content-Length', len);
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        /* the read stream gets the options too, own and inherited, as the reference passes them on */
        const readOptions = {};
        for (const name in options) readOptions[name] = options[name];
        readOptions.start = offset;
        readOptions.end = Math.max(offset, offset + len - 1);
        this.stream(path, readOptions);
    }

    /* Sends `path`, or the first of path.<extension> that is a file when `path` does not exist */
    sendFile(path) {
        fs.stat(path, (err, stat) => {
            const endsWithSep = path[path.length - 1] === sep;
            if (err !== null) {
                if (err.code === 'ENOENT' && this.settings.extensions.length !== 0 && !extname(path) && !endsWithSep) {
                    this.sendWithExtension(path, 0, err);
                } else {
                    this.onStatError(err);
                }
            } else if (stat.isDirectory()) {
                this.redirect(path);
            } else if (endsWithSep) {
                this.error(404);
            } else {
                this.emit('file', path, stat);
                this.send(path, stat);
            }
        });
    }

    /* Tries extension `i` on; `err` is the error of the last try, null when it was a directory */
    sendWithExtension(path, i, err) {
        const extensions = this.settings.extensions;
        if (i >= extensions.length) {
            if (err !== null) this.onStatError(err);
            else this.error(404);
            return;
        }
        const file = path + '.' + extensions[i];
        fs.stat(file, (err, stat) => {
            if (err !== null) {
                this.sendWithExtension(path, i + 1, err);
            } else if (stat.isDirectory()) {
                this.sendWithExtension(path, i + 1, null);
            } else {
                this.emit('file', file, stat);
                this.send(file, stat);
            }
        });
    }

    /* Sends the first index file from `i` on that is a file; `err` as in sendWithExtension */
    sendIndex(path, i, err) {
        const index = this.settings.index;
        if (i >= index.length) {
            if (err !== null) this.onStatError(err);
            else this.error(404);
            return;
        }
        const file = join(path, index[i]);
        fs.stat(file, (err, stat) => {
            if (err !== null) {
                this.sendIndex(path, i + 1, err);
            } else if (stat.isDirectory()) {
                this.sendIndex(path, i + 1, null);
            } else {
                this.emit('file', file, stat);
                this.send(file, stat);
            }
        });
    }

    /* The file as the body, read by fs.createReadStream(path, options): the one place that reads a file.
     * The read stream is destroyed when the response closes, finished or with the client gone, which
     * may have happened while the file was looked up. */
    stream(path, options) {
        const res = this.res;
        const file = fs.createReadStream(path, options);
        this.emit('stream', file);
        file.pipe(res);
        if (res.destroyed) file.destroy();
        else res.once('close', () => file.destroy());
        file.on('error', (err) => {
            file.destroy();
            this.onStatError(err);
        });
        file.on('end', () => this.emit('end'));
    }

    onStatError(err) {
        const code = err.code;
        this.error(code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR' ? 404 : 500, err);
    }

    /* A directory was asked for: 'directory' listeners answer, else a redirect to the path with a
     * slash, or 403 when it has one */
    redirect(path) {
        const res = this.res;
        if (this.listenerCount('directory') !== 0) {
            this.emit('directory', res, path);
            return;
        }
        if (this.hasTrailingSlash()) {
            this.error(403);
            return;
        }
        const location = encodeUrl(collapseLeadingSlashes(this.path + '/'));
        const doc = htmlDocument('Redirecting', 'Redirecting to ' + escapeHtml(location));
        res.statusCode = 301;
        res.setHeader('Content-Type', 'text/html; charset=UTF-8');
        res.setHeader('Content-Length', Buffer.byteLength(doc));
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Location', location);
        res.end(doc);
    }

    /* Emits 'headers', then sets the headers of the file that are not set yet */
    setHeader(path, stat) {
        const res = this.res;
        const settings = this.settings;
        this.emit('headers', res, path, stat);
        if (settings.acceptRanges && !res.getHeader('Accept-Ranges')) {
            res.setHeader('Accept-Ranges', 'bytes');
        }
        if (settings.cacheControl && !res.getHeader('Cache-Control')) {
            const cacheControl = 'public, max-age=' + Math.floor(settings.maxAge / 1000);
            res.setHeader('Cache-Control', settings.immutable ? cacheControl + ', immutable' : cacheControl);
        }
        if (settings.lastModified && !res.getHeader('Last-Modified')) {
            res.setHeader('Last-Modified', stat.mtime.toUTCString());
        }
        if (settings.etag && !res.getHeader('ETag')) {
            res.setHeader('ETag', etag(stat));
        }
    }

    type(path) {
        const res = this.res;
        if (res.getHeader('Content-Type')) return;
        res.setHeader('Content-Type', mime.contentType(extname(path)) || 'application/octet-stream');
    }

    /* If-Match and If-Unmodified-Since */
    isPreconditionFailure() {
        const req = this.req;
        const res = this.res;
        const match = req.headers['if-match'];
        if (match) {
            const tag = res.getHeader('ETag');
            return !tag || (match !== '*' && !matchesTag(match, tag));
        }
        const unmodifiedSince = parseHttpDate(req.headers['if-unmodified-since']);
        if (!isNaN(unmodifiedSince)) {
            const lastModified = parseHttpDate(res.getHeader('Last-Modified'));
            return isNaN(lastModified) || lastModified > unmodifiedSince;
        }
        return false;
    }

    isFresh() {
        return fresh(this.req.headers, {
            etag: this.res.getHeader('ETag'),
            'last-modified': this.res.getHeader('Last-Modified'),
        });
    }

    isRangeFresh() {
        const ifRange = this.req.headers['if-range'];
        if (!ifRange) return true;
        if (ifRange.indexOf('"') !== -1) {
            const tag = this.res.getHeader('ETag');
            return Boolean(tag && ifRange.indexOf(tag) !== -1);
        }
        return parseHttpDate(this.res.getHeader('Last-Modified')) <= parseHttpDate(ifRange);
    }

    notModified() {
        const res = this.res;
        res.removeHeader('Content-Encoding');
        res.removeHeader('Content-Language');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Range');
        res.removeHeader('Content-Type');
        res.statusCode = 304;
        res.end();
    }
}

function httpError(status, err) {
    if (!err) return createError(status);
    return err instanceof Error ? createError(status, err, { expose: false }) : createError(status, err);
}

function htmlDocument(title, body) {
    return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>' + title +
        '</title>\n</head>\n<body>\n<pre>' + body + '</pre>\n</body>\n</html>\n';
}

function collapseLeadingSlashes(str) {
    let i = 0;
    while (i < str.length && str.charCodeAt(i) === 0x2f) i++;
    return i > 1 ? '/' + str.slice(i) : str;
}

/* a segment of more than one character that starts with a dot */
function containsDotFile(parts) {
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part.length > 1 && part.charCodeAt(0) === 0x2e) return true;
    }
    return false;
}

function decode(path) {
    try {
        return decodeURIComponent(path);
    } catch {
        return -1;
    }
}

/* Whether a token of the If-Match list equals `tag`, weak or not. Tokens are split at commas, with
 * the spaces around them dropped */
function matchesTag(list, tag) {
    let start = 0;
    let end = 0;
    for (let i = 0, length = list.length; i <= length; i++) {
        const code = i === length ? 0x2c : list.charCodeAt(i);
        if (code === 0x20) {
            if (start === end) start = end = i + 1;
        } else if (code === 0x2c) {
            if (start !== end) {
                const token = list.slice(start, end);
                if (token === tag || 'W/' + token === tag || token === 'W/' + tag) return true;
            }
            start = end = i + 1;
        } else {
            end = i + 1;
        }
    }
    return false;
}

function parseHttpDate(date) {
    const timestamp = date && Date.parse(date);
    return typeof timestamp === 'number' ? timestamp : NaN;
}

module.exports = send;
