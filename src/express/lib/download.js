'use strict';

/* res.download(): loaded at the first download, as most starts need none */

const path = require('path');
const { create } = require('./content-disposition');

module.exports = function download(filePath, filename, options, callback) {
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
    const headers = { 'Content-Disposition': create(path.basename(name || filePath)) };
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
