'use strict';

/* The prototype of requests: what lib/request.js of Express defines, over http.js */

const parse = require('./lib/parseurl');
const { get: getSetting, set: setSetting } = require('./application');
const { IncomingMessage, keyOf, conditionsOf, requestField, bunField, trustsSocket } = require('./http');

const fieldOf = process.versions.bun !== undefined ? bunField : (req, name) => req.headers[name];

/* Loaded on first use: content negotiation, req.is(), req.fresh, the addresses of proxies, Range, and node:net for
 * req.subdomains */
let accepts;
let typeis;
let fresh;
let proxyaddr;
let parseRange;
let net;

const negotiation = () => (accepts ??= require('./lib/accepts').of);

const req = Object.create(IncomingMessage.prototype);

module.exports = req;

function defineGetter(name, getter) {
    Object.defineProperty(req, name, { configurable: true, enumerable: true, get: getter });
}

req.get = req.header = function header(name) {
    if (!name) throw new TypeError('name argument is required to req.get');
    if (typeof name !== 'string') throw new TypeError('name must be a string to req.get');
    /* name.toLowerCase(), kept for the next request */
    const lc = keyOf(name);
    if (lc === 'referer' || lc === 'referrer') return fieldOf(this, 'referrer') || fieldOf(this, 'referer');
    return fieldOf(this, lc);
};

req.accepts = function (...types) {
    return negotiation().type(requestField(this, 'accept'), types);
};

req.acceptsEncodings = function (...encodings) {
    return negotiation().encoding(requestField(this, 'accept-encoding'), encodings);
};

req.acceptsCharsets = function (...charsets) {
    return negotiation().charset(requestField(this, 'accept-charset'), charsets);
};

req.acceptsLanguages = function (...languages) {
    return negotiation().language(requestField(this, 'accept-language'), languages);
};

req.range = function range(size, options) {
    const value = this.get('Range');
    if (!value) return undefined;
    return (parseRange ??= require('./lib/range-parser'))(size, value, options);
};

/* Parsed on every read, as in Express. Before the first read by node's own parser, and every 65,536 after it, that
 * parser is shown other keys than the one every request may bring: showOtherKeys() in utils.js says why */
const { simpleQueryParser, showOtherKeys, simpleQueryOf, firstQueryOf, extendedQueryParser, extendedQueryOf, needsAddress } = require('./utils');
let readsUntilShown = 0;

defineGetter('query', function query() {
    const { app } = this;
    /* as in res.json() */
    const queryparse = app.get === getSetting && app.set === setSetting ? app.settings['query parser fn'] : app.get('query parser fn');
    if (!queryparse) return Object.create(null);
    /* what parseurl makes now has a path that ends with the query */
    const isNew = this._parsed == null;
    const parsed = parse(this);
    const text = parsed.query;
    if (queryparse === simpleQueryParser && text === null) return Object.create(null);
    if (queryparse === simpleQueryParser && typeof text === 'string') {
        const query = simpleQueryOf(this, text, isNew ? parsed.path : text);
        if (query !== undefined) return query;
        if (showOtherKeys !== null && --readsUntilShown < 0) {
            readsUntilShown = 65536;
            showOtherKeys();
        }
        return firstQueryOf(this, text, queryparse(text));
    } else if (queryparse === extendedQueryParser && typeof text === 'string' && this._uwsReq !== undefined) {
        return extendedQueryOf(this, text);
    }
    return queryparse(text);
});

req.is = function is(...types) {
    return (typeis ??= require('./lib/type-is'))(this, Array.isArray(types[0]) ? types[0] : types);
};

defineGetter('protocol', function protocol() {
    const proto = this.socket.encrypted ? 'https' : 'http';
    const trust = this.app.get('trust proxy fn');
    if (!trustsSocket(this.socket, this.socket.remoteAddress, trust)) return proto;
    /* X-Forwarded-Proto is normally one value, but may be a list */
    const value = this.get('X-Forwarded-Proto') || proto;
    const index = value.indexOf(',');
    return index !== -1 ? value.substring(0, index).trim() : value.trim();
});

defineGetter('secure', function secure() {
    return this.protocol === 'https';
});

defineGetter('ip', function ip() {
    return (proxyaddr ??= require('./lib/proxy-addr'))(this, this.app.get('trust proxy fn'));
});

defineGetter('ips', function ips() {
    const addresses = (proxyaddr ??= require('./lib/proxy-addr')).all(this, this.app.get('trust proxy fn'));
    /* farthest to closest, without the socket address */
    addresses.reverse().pop();
    return addresses;
});

defineGetter('subdomains', function subdomains() {
    const hostname = this.hostname;
    if (!hostname) return [];
    const offset = this.app.get('subdomain offset');
    /* an address ends in a digit where it has no brackets, which isIP() does not take */
    const last = hostname.charCodeAt(hostname.length - 1);
    if (last >= 0x30 && last <= 0x39 && (net ??= process.getBuiltinModule?.('net') ?? require('net')).isIP(hostname)) return [hostname].slice(offset);
    /* hostname.split('.').reverse().slice(offset), without the two lists on the way for the offsets it is mostly given */
    const from = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const labels = [];
    for (let end = hostname.length, index = 0; end >= 0; index++) {
        const dot = end === 0 ? -1 : hostname.lastIndexOf('.', end - 1);
        if (index >= from) labels.push(hostname.slice(dot + 1, end));
        end = dot;
    }
    return from === offset ? labels : labels.slice(offset);
});

/* Express's router leaves what parseurl() gives on every request. This one parses nothing, so it is done when first asked for */
Object.defineProperty(req, '_parsedUrl', {
    configurable: true,
    get() { return this._parsed ?? parse(this); },
    set(value) { this._parsed = value ?? null; },
});

defineGetter('path', function path() {
    return parse(this).pathname;
});

defineGetter('host', function host() {
    const trust = this.app.get('trust proxy fn');
    let value = this.get('X-Forwarded-Host');
    if (!value || !(needsAddress(trust) ? trustsSocket(this.socket, this.socket.remoteAddress, trust) : trust(undefined, 0))) {
        value = this.get('Host');
    } else if (value.indexOf(',') !== -1) {
        value = value.substring(0, value.indexOf(',')).trimEnd();
    }
    return value || undefined;
});

defineGetter('hostname', function hostname() {
    const host = this.host;
    if (!host) return undefined;
    /* an IPv6 literal is in brackets */
    const offset = host[0] === '[' ? host.indexOf(']') + 1 : 0;
    const index = host.indexOf(':', offset);
    return index !== -1 ? host.substring(0, index) : host;
});

defineGetter('fresh', function () {
    const method = this.method;
    const res = this.res;
    const status = res.statusCode;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'QUERY') return false;
    if ((status >= 200 && status < 300) || status === 304) {
        const conditions = conditionsOf(this);
        /* most requests have neither: the fields of the response need not be read for them */
        if (conditions === null || (!conditions['if-modified-since'] && !conditions['if-none-match'])) return false;
        return (fresh ??= require('./lib/fresh'))(conditions, { etag: res.get('ETag'), 'last-modified': res.get('Last-Modified') });
    }
    return false;
});

defineGetter('stale', function stale() {
    return !this.fresh;
});

defineGetter('xhr', function xhr() {
    const value = this.get('X-Requested-With') || '';
    return value.toLowerCase() === 'xmlhttprequest';
});
