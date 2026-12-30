'use strict';

/* A template found under the "views" setting and the engine that renders it, as in Express */

const path = require('path');

/* loaded at the first look for a template: on Bun it takes 0.6 MB, which an application without views does not need */
let fs;

function tryStat(file) {
    try {
        fs ??= require('fs');
        return fs.statSync(file);
    } catch (e) {
        return undefined;
    }
}

function View(name, options) {
    const opts = options || {};
    this.defaultEngine = opts.defaultEngine;
    this.ext = path.extname(name);
    this.name = name;
    this.root = opts.root;
    if (!this.ext && !this.defaultEngine) throw new Error('No default engine was specified and no extension was provided.');
    let fileName = name;
    if (!this.ext) {
        this.ext = this.defaultEngine[0] !== '.' ? '.' + this.defaultEngine : this.defaultEngine;
        fileName += this.ext;
    }
    if (!opts.engines[this.ext]) {
        /* an engine module named after the extension, which exports __express */
        const mod = this.ext.slice(1);
        const fn = require(mod).__express;
        if (typeof fn !== 'function') throw new Error('Module "' + mod + '" does not provide a view engine.');
        opts.engines[this.ext] = fn;
    }
    this.engine = opts.engines[this.ext];
    this.path = this.lookup(fileName);
}

View.prototype.lookup = function lookup(name) {
    const roots = [].concat(this.root);
    let file;
    for (let i = 0; i < roots.length && !file; i++) {
        const loc = path.resolve(roots[i], name);
        file = this.resolve(path.dirname(loc), path.basename(loc));
    }
    return file;
};

function rendered(callback, receiver, args) {
    callback.apply(receiver, args);
}

/* The callback is always called asynchronously, also when the engine calls it synchronously */
View.prototype.render = function render(options, callback) {
    let sync = true;
    this.engine(this.path, options, function onRender(...args) {
        if (!sync) return callback.apply(this, args);
        return process.nextTick(rendered, callback, this, args);
    });
    sync = false;
};

/* <dir>/<file>, else <dir>/<file without extension>/index<ext> */
View.prototype.resolve = function resolve(dir, file) {
    const ext = this.ext;
    let candidate = path.join(dir, file);
    let stat = tryStat(candidate);
    if (stat && stat.isFile()) return candidate;
    candidate = path.join(dir, path.basename(file, ext), 'index' + ext);
    stat = tryStat(candidate);
    if (stat && stat.isFile()) return candidate;
    return undefined;
};

module.exports = View;
