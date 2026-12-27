'use strict';

/* What the checks of the helper modules share: the reference module as express@5.3.0 resolves it, a seeded
 * random source, a strict deep comparison, and the tally that prints one line and sets the exit code.
 * CHECK_VOLUME=<n> multiplies the random volume of every check. */

const path = require('path');
const util = require('util');

const express = require.resolve('express', { paths: [path.join(__dirname, '..')] });
const reference = (name) => require(require.resolve(name, { paths: [express] }));
const inHouse = (name) => require(path.join(__dirname, '../../../src/express/lib', name));

const VOLUME = Number(process.env.CHECK_VOLUME) || 1;

/* mulberry32: a seeded generator, so a difference can be replayed */
const random = (seed) => {
    let state = seed | 0;
    const next = () => {
        state = (state + 0x6D2B79F5) | 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    next.int = (n) => Math.floor(next() * n);
    next.pick = (list) => list[Math.floor(next() * list.length)];
    next.chance = (p) => next() < p;
    return next;
};

/* where an error was made: the stack, and the source position JavaScriptCore adds to every error */
const POSITION = new Set(['stack', 'line', 'column', 'sourceURL', 'originalLine', 'originalColumn']);

/* Equal values: primitives by Object.is; objects by prototype, own keys in order, property attributes and
 * values, recursively (of an error, the position excepted). `prototypes` maps a prototype of the reference
 * to the in-house one. */
const same = (a, b, prototypes, seen = new Map()) => {
    if (Object.is(a, b)) return true;
    if (typeof a !== typeof b || typeof a !== 'object' || a === null || b === null) return false;
    if (seen.get(a) === b) return true;
    seen.set(a, b);
    const protoA = Object.getPrototypeOf(a);
    if ((prototypes && prototypes.has(protoA) ? prototypes.get(protoA) : protoA) !== Object.getPrototypeOf(b)) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (a instanceof Date && a.getTime() !== b.getTime()) return false;
    if (a instanceof RegExp && String(a) !== String(b)) return false;
    const keysA = Reflect.ownKeys(a), keysB = Reflect.ownKeys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
        if (keysA[i] !== keysB[i]) return false;
        if (a instanceof Error && POSITION.has(keysA[i])) continue;
        const da = Object.getOwnPropertyDescriptor(a, keysA[i]), db = Object.getOwnPropertyDescriptor(b, keysB[i]);
        if (da.enumerable !== db.enumerable || da.configurable !== db.configurable || da.writable !== db.writable) return false;
        if (da.get !== db.get || da.set !== db.set) return false;
        if (!same(da.value, db.value, prototypes, seen)) return false;
    }
    return true;
};

const run = (fn) => {
    try {
        return { value: fn() };
    } catch (error) {
        return { error };
    }
};

const show = (outcome) => (outcome.error
    ? 'throws ' + (outcome.error && outcome.error.constructor && outcome.error.constructor.name) + ': ' + (outcome.error && outcome.error.message)
    : util.inspect(outcome.value, { depth: 6, showHidden: false, breakLength: Infinity }));

class Check {
    constructor(name) {
        this.name = name;
        this.cases = 0;
        this.differences = 0;
        this.started = Date.now();
    }

    /* the outcomes of the reference and of the in-house call: same value, or errors of one class and message */
    compare(label, ofReference, inHouseCall, prototypes) {
        this.cases++;
        const a = run(ofReference), b = run(inHouseCall);
        const equal = a.error || b.error
            ? !!a.error && !!b.error && a.error.constructor === b.error.constructor && a.error.message === b.error.message
            : same(a.value, b.value, prototypes);
        if (!equal) this.fail(label, show(a), show(b));
        return equal;
    }

    /* a property of the in-house module alone */
    ok(label, condition) {
        this.cases++;
        if (!condition) this.fail(label, 'expected to hold', 'does not');
    }

    fail(label, expected, actual) {
        if (++this.differences <= 20) {
            console.log('DIFFERENCE ' + this.name + ': ' + label + '\n  reference: ' + expected + '\n  in-house:  ' + actual);
        }
    }

    done() {
        const engine = process.versions.bun ? 'bun ' + process.versions.bun : 'node ' + process.version;
        console.log(this.name + ': ' + (this.differences ? 'FAIL' : 'PASS') + ', ' + this.cases + ' cases, '
            + this.differences + ' differences, ' + (Date.now() - this.started) + ' ms, ' + engine);
        if (this.differences) process.exitCode = 1;
    }
}

module.exports = { reference, inHouse, random, same, Check, VOLUME };
