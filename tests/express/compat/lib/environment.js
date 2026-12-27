'use strict';

/* The same clock, chance and process id on both sides of a comparison, so that what an application
 * makes of them (cookie expiry, session ids, response times, upload file names, log lines) is equal
 * when the same code asks in the same order:
 * - the wall clock stands at one instant, the monotonic clocks at zero; t.clock.advance(ms) moves all
 * - Math.random and every random source of crypto draw from one seeded sequence
 * - process.pid is fixed
 * Timers are left alone. Installed in a child before anything else is loaded */

const crypto = require('crypto');
const { syncBuiltinESMExports } = require('module');

const EPOCH = Date.UTC(2026, 0, 2, 3, 4, 5);
const RealDate = Date;
let elapsed = 0;

function now() {
    return EPOCH + elapsed;
}

function FrozenDate(...args) {
    if (new.target === undefined) return new RealDate(now()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
}
FrozenDate.prototype = RealDate.prototype;
FrozenDate.now = now;
FrozenDate.parse = RealDate.parse;
FrozenDate.UTC = RealDate.UTC;

function hrtime(previous) {
    const seconds = Math.floor(elapsed / 1000);
    const nanoseconds = (elapsed % 1000) * 1e6;
    if (!previous) return [seconds, nanoseconds];
    let s = seconds - previous[0];
    let ns = nanoseconds - previous[1];
    if (ns < 0) {
        s--;
        ns += 1e9;
    }
    return [s, ns];
}
hrtime.bigint = () => BigInt(elapsed) * 1000000n;

/* mulberry32 */
let seed = 0x2545f491;
function nextUint32() {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return (x ^ (x >>> 14)) >>> 0;
}

function fill(view, offset = 0, size) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const end = size === undefined ? bytes.length : offset + size;
    for (let i = offset; i < end; i++) bytes[i] = nextUint32() & 255;
    return view;
}

function randomBytes(size, callback) {
    const buffer = fill(Buffer.alloc(size));
    if (typeof callback !== 'function') return buffer;
    process.nextTick(callback, null, buffer);
}

function randomFill(view, offset, size, callback) {
    if (typeof offset === 'function') {
        callback = offset;
        offset = 0;
        size = undefined;
    } else if (typeof size === 'function') {
        callback = size;
        size = undefined;
    }
    fill(view, offset, size);
    process.nextTick(callback, null, view);
}

function randomUUID() {
    const b = fill(Buffer.alloc(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function randomInt(min, max, callback) {
    if (max === undefined || typeof max === 'function') {
        callback = max;
        max = min;
        min = 0;
    }
    const value = min + (nextUint32() % (max - min));
    if (typeof callback !== 'function') return value;
    process.nextTick(callback, null, value);
}

function install() {
    globalThis.Date = FrozenDate;
    process.hrtime = hrtime;
    performance.now = () => elapsed;
    Math.random = () => nextUint32() / 4294967296;
    /* what cannot be replaced (crypto.getRandomValues of Node 26) is left as it is */
    const replace = (object, values) => {
        for (const [name, value] of Object.entries(values)) {
            const descriptor = Object.getOwnPropertyDescriptor(object, name);
            if (descriptor === undefined || descriptor.configurable) Object.defineProperty(object, name, { configurable: true, writable: true, value });
        }
    };
    replace(crypto, {
        randomBytes,
        pseudoRandomBytes: randomBytes,
        randomFillSync: (view, offset, size) => fill(view, offset, size),
        randomFill,
        randomUUID,
        randomInt,
        getRandomValues: (view) => fill(view),
    });
    replace(globalThis.crypto, { getRandomValues: (view) => fill(view), randomUUID });
    /* for import { randomBytes } from 'node:crypto' */
    syncBuiltinESMExports();
    Object.defineProperty(process, 'pid', { configurable: true, enumerable: true, value: 4242 });
}

/* For t.clock.advance: time passes on every clock at once */
function advance(ms) {
    elapsed += ms;
}

/* Real time, for the harness's own deadlines */
const realNow = RealDate.now;

module.exports = { install, advance, realNow };
