/* The option `cache` of res.sendFile(), res.download() and express.static(), which Express does not have: how long a
 * browser and the caches before the server may keep a file, as the Cache-Control field says it (RFC 9111; RFC 5861 for
 * the stale ones, RFC 8246 for immutable). What makes no sense throws, where Express's maxAge reads it as 0. */

'use strict';

const { ownOnBun } = require('./cached');

/* for the messages of errors only: under Bun util takes 0.5 ms to load */
const inspect = (value) => require('util').inspect(value);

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

/* The milliseconds of a string, NaN when it is no duration */
function durationOf(text) {
    const match = text.length <= 100 ? DURATION.exec(text) : null;
    return match === null ? NaN : parseFloat(match[1]) * DURATION_UNITS[match[2] === undefined ? 'ms' : match[2].toLowerCase()];
}

/* The directives an object may name, in the order they are sent: the name in the field, whether it has a time, and which
 * others mean nothing beside it. no-cache and must-revalidate forbid what the two stale ones allow (RFC 9111, 4.2.4) */
const directive = (field, time, excludes) => ({ field, time, excludes });
const DIRECTIVES = {
    public: directive('public', false, []),
    private: directive('private', false, ['public', 'sMaxAge', 'proxyRevalidate']),
    noStore: directive('no-store', false, ['public', 'private', 'noCache', 'maxAge', 'sMaxAge', 'mustRevalidate', 'proxyRevalidate',
        'staleWhileRevalidate', 'staleIfError', 'immutable']),
    noCache: directive('no-cache', false, ['maxAge', 'sMaxAge', 'staleWhileRevalidate', 'staleIfError', 'immutable']),
    maxAge: directive('max-age', true, []),
    sMaxAge: directive('s-maxage', true, []),
    mustRevalidate: directive('must-revalidate', false, ['staleWhileRevalidate', 'staleIfError']),
    proxyRevalidate: directive('proxy-revalidate', false, []),
    noTransform: directive('no-transform', false, []),
    staleWhileRevalidate: directive('stale-while-revalidate', true, []),
    staleIfError: directive('stale-if-error', true, []),
    immutable: directive('immutable', false, []),
};
const NAMES = Object.keys(DIRECTIVES);

class CachePolicy {
    constructor(control, stored) {
        /* the Cache-Control field */
        this.control = control;
        /* false with no-store: no validators then, as nobody has the file to ask about it */
        this.stored = stored;
    }
}

/* Whole seconds, a year at most, as Express makes them of maxAge */
function seconds(name, value) {
    const ms = typeof value === 'string' ? durationOf(value) : value;
    if (typeof ms !== 'number' || !(ms >= 0)) {
        throw new TypeError(`${name} must be a time, in milliseconds or as "1h", not ${inspect(value)}`);
    }
    return Math.floor(Math.min(ms, MAX_MAXAGE) / 1000);
}

/* What is sent for a directive that is not given. The default of Express, "public, max-age=0"; the 0 is said because a
 * cache that is told no time makes one up (RFC 9111, 4.2.2) */
function defaultOf(name, directives) {
    if (directives.noStore) return undefined;
    if (name === 'public') return !directives.private;
    return name === 'maxAge' && !directives.noCache ? 0 : undefined;
}

function policyOf(directives) {
    for (const name in directives) {
        if (!Object.hasOwn(DIRECTIVES, name)) throw new TypeError(`cache option has no ${inspect(name)}, it has ${NAMES.join(', ')}`);
    }
    let control = '';
    let fresh = 0;
    for (const name of NAMES) {
        const { field, time, excludes } = DIRECTIVES[name];
        const value = directives[name] === undefined ? defaultOf(name, directives) : directives[name];
        if (value === undefined) continue;
        if (!time && typeof value !== 'boolean') throw new TypeError(`cache option ${name} must be true or false, not ${inspect(value)}`);
        const age = time ? seconds('cache option ' + name, value) : 0;
        if (value === false) continue;
        for (const other of excludes) {
            if (directives[other] !== undefined && directives[other] !== false) {
                throw new TypeError(`cache option ${name} cannot be given with ${other}`);
            }
        }
        if (name === 'maxAge') fresh = age;
        if (control !== '') control += ', ';
        control += time ? field + '=' + age : field;
    }
    if (directives.immutable && fresh === 0) throw new TypeError('cache option immutable needs a maxAge of a second or more');
    return new CachePolicy(control, !directives.noStore);
}

function simplePolicy(cache) {
    if (cache === true) return policyOf({ noCache: true });
    if (cache === false) return policyOf({ noStore: true });
    if (cache === 'immutable') return policyOf({ maxAge: MAX_MAXAGE, immutable: true });
    if (typeof cache === 'string' ? isNaN(durationOf(cache)) : typeof cache !== 'number') {
        throw new TypeError(`cache option must be true, false, "immutable", a time as "1h" or an object of directives, not ${inspect(cache)}`);
    }
    return new CachePolicy('public, max-age=' + seconds('cache option', cache), true);
}

/* The policies made so far, by the value of `cache`, and for objects by their text: a handler makes an object for every
 * request. POLICIES_MAX of each at most, forgotten all at once */
const POLICIES_MAX = 256;
const simplePolicies = new Map();
const objectPolicies = new Map();

/* The names and values of an object as a text; undefined when one is of a type that no directive takes */
function textOf(directives) {
    let text = '';
    for (const name in directives) {
        const value = directives[name];
        const type = typeof value;
        if (type === 'string') text += name + '"' + value + '",';
        else if (type === 'number' || type === 'boolean' || type === 'undefined') text += name + '=' + value + ',';
        else return undefined;
    }
    return text;
}

/* The policy of options that have a `cache`: the one express.static() made of it, or what it says */
function cachePolicy(options) {
    const { cache } = options;
    if (cache instanceof CachePolicy) return cache;
    if (options.maxAge !== undefined || options.maxage !== undefined || options.immutable !== undefined || options.cacheControl !== undefined) {
        throw new TypeError('cache option cannot be given with maxAge, immutable or cacheControl: it says what they say');
    }
    /* no array, no Date */
    if (typeof cache === 'object' && Object.prototype.toString.call(cache) === '[object Object]') {
        const text = textOf(cache);
        return objectPolicies.get(text) ?? remember(objectPolicies, text, policyOf(cache));
    }
    return simplePolicies.get(cache) ?? remember(simplePolicies, ownOnBun(cache), simplePolicy(cache));
}

function remember(policies, key, policy) {
    if (policies.size >= POLICIES_MAX) policies.clear();
    policies.set(key, policy);
    return policy;
}

module.exports = { cachePolicy, durationOf, MAX_MAXAGE };
