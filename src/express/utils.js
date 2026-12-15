'use strict';

/* What lib/utils.js of Express provides: the method list, the compilers of the "etag", "query parser"
 * and "trust proxy" settings, and the content type helpers of res.format and res.send */

const querystring = require('querystring');
const contentType = require('./lib/content-type');
const etag = require('./lib/etag');
const mime = require('./lib/mime-types');
const proxyaddr = require('./lib/proxy-addr');

/* http.METHODS, the same on Node 22, 24, 26 and Bun, lowercased */
exports.methods = ['acl', 'bind', 'checkout', 'connect', 'copy', 'delete', 'get', 'head', 'link', 'lock', 'm-search', 'merge',
    'mkactivity', 'mkcalendar', 'mkcol', 'move', 'notify', 'options', 'patch', 'post', 'propfind', 'proppatch', 'purge', 'put',
    'query', 'rebind', 'report', 'search', 'source', 'subscribe', 'trace', 'unbind', 'unlink', 'unlock', 'unsubscribe'];

const etagGenerator = (options) => (body, encoding) => etag(Buffer.isBuffer(body) ? body : Buffer.from(body, encoding), options);

exports.etag = etagGenerator({ weak: false });
exports.wetag = etagGenerator({ weak: true });

/* "html" or "text/html;q=0.5" as res.format() compares them: { value, quality, params } */
function acceptParams(str) {
    const length = str.length;
    const semicolon = str.indexOf(';');
    let index = semicolon === -1 ? length : semicolon;
    const result = { value: str.slice(0, index).trim(), quality: 1, params: {} };
    while (index < length) {
        const equals = str.indexOf('=', index);
        if (equals === -1) break;
        const next = str.indexOf(';', index);
        const end = next === -1 ? length : next;
        if (equals > end) {
            index = str.lastIndexOf(';', equals - 1) + 1;
            continue;
        }
        const key = str.slice(index, equals).trim();
        const value = str.slice(equals + 1, end).trim();
        if (key === 'q') result.quality = parseFloat(value);
        else result.params[key] = value;
        index = end + 1;
    }
    return result;
}

exports.normalizeType = (type) => (type.indexOf('/') !== -1
    ? acceptParams(type)
    : { value: mime.lookup(type) || 'application/octet-stream', params: {} });

exports.normalizeTypes = (types) => types.map(exports.normalizeType);

exports.compileETag = function compileETag(val) {
    if (typeof val === 'function') return val;
    switch (val) {
        case true:
        case 'weak':
            return exports.wetag;
        case false:
            return undefined;
        case 'strong':
            return exports.etag;
        default:
            throw new TypeError('unknown value for etag function: ' + val);
    }
};

exports.compileQueryParser = function compileQueryParser(val) {
    if (typeof val === 'function') return val;
    switch (val) {
        case true:
        case 'simple':
            return querystring.parse;
        case false:
            return undefined;
        case 'extended': {
            /* qs is loaded when a setting asks for it */
            const qs = require('./lib/qs');
            return function parseExtendedQueryString(str) {
                return qs.parse(str, { allowPrototypes: true });
            };
        }
        default:
            throw new TypeError('unknown value for query parser function: ' + val);
    }
};

exports.compileTrust = function compileTrust(val) {
    if (typeof val === 'function') return val;
    if (val === true) return () => true;
    if (typeof val === 'number') return (address, i) => i < val;
    if (typeof val === 'string') val = val.split(',').map((v) => v.trim());
    return proxyaddr.compile(val || []);
};

exports.setCharset = function setCharset(type, charset) {
    if (!type || !charset) return type;
    const parsed = contentType.parse(type);
    parsed.parameters.charset = charset;
    return contentType.format(parsed);
};
