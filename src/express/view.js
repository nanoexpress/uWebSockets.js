'use strict';

/* A template found under the "views" setting and the engine that renders it, as in Express */

const path = require('path');

/* loaded at the first look for a template: on Bun it takes 0.6 MB, which an application without views does not need */
let fs;

function tryStat(file) {
    try {
        fs ??= require('fs');
        return fs.statSync(file, { bigint: false, throwIfNoEntry: false });
    } catch (e) {
        return undefined;
    }
}

/* On Bun a statSync() told not to throw costs more than a plain one that finds its file, and an error costs far more than
 * that. So it is told only where the last lookup found nothing, one bit for each place looked at in turn. That is a guess
 * about the cost: the answer is the same either way */
let foundAt = -1;
let place = 0;

function tryStatOnBun(file) {
    const bit = 1 << place++;
    let stat;
    if (foundAt & bit) {
        try {
            fs ??= require('fs');
            stat = fs.statSync(file);
        } catch (e) {
            /* nothing there */
        }
    } else stat = tryStat(file);
    foundAt = stat ? foundAt | bit : foundAt & ~bit;
    return stat;
}

const statOf = process.versions.bun === undefined ? tryStat : tryStatOnBun;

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

function lookupIn(view, root, name) {
    const loc = path.resolve(root, name);
    return view.resolve(path.dirname(loc), path.basename(loc));
}

View.prototype.lookup = function lookup(name) {
    const root = this.root;
    place = 0;
    if (typeof root === 'string') return lookupIn(this, root, name);
    const roots = [].concat(root);
    let file;
    for (let i = 0; i < roots.length && !file; i++) {
        file = lookupIn(this, roots[i], name);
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
    let stat = statOf(candidate);
    if (stat && stat.isFile()) return candidate;
    candidate = path.join(dir, path.basename(file, ext), 'index' + ext);
    stat = statOf(candidate);
    if (stat && stat.isFile()) return candidate;
    return undefined;
};

module.exports = View;
