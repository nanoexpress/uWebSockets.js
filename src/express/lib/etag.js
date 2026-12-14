'use strict';

/* etag@1.8.1: "<length in hex>-<SHA-1 in base64, without padding>" for a body, "<size in hex>-<mtime in hex>"
 * for fs.Stats (weak by default) */

const crypto = require('crypto');
const { Stats } = require('fs');

const toString = Object.prototype.toString;

/* the tag of an empty body, without hashing it */
const EMPTY_TAG = '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"';

/* a SHA-1 digest is 20 bytes: 27 base64 characters and one '=' */
const entityTag = (entity) => {
    if (entity.length === 0) return EMPTY_TAG;
    const length = typeof entity === 'string' ? Buffer.byteLength(entity, 'utf8') : entity.length;
    return '"' + length.toString(16) + '-' + crypto.hash('sha1', entity, 'base64').slice(0, 27) + '"';
};

const statTag = (stat) => {
    const mtime = stat.mtime.getTime().toString(16);
    return '"' + stat.size.toString(16) + '-' + mtime + '"';
};

/* an fs.Stats, or what looks like one */
const isStats = (obj) => obj instanceof Stats || (!!obj && typeof obj === 'object'
    && 'ctime' in obj && toString.call(obj.ctime) === '[object Date]'
    && 'mtime' in obj && toString.call(obj.mtime) === '[object Date]'
    && 'ino' in obj && typeof obj.ino === 'number'
    && 'size' in obj && typeof obj.size === 'number');

function etag(entity, options) {
    if (entity == null) throw new TypeError('argument entity is required');
    const stats = isStats(entity);
    const weak = options && typeof options.weak === 'boolean' ? options.weak : stats;
    if (!stats && typeof entity !== 'string' && !Buffer.isBuffer(entity)) throw new TypeError('argument entity must be string, Buffer, or fs.Stats');
    const tag = stats ? statTag(entity) : entityTag(entity);
    return weak ? 'W/' + tag : tag;
}

module.exports = etag;
