'use strict';

/* A recorded value as JSON, for comparing. What JSON has no form for is an object with a "#" key:
 * undefined, NaN, bigint, symbols, functions, bytes, dates, errors, maps, sets, cycles. An object
 * keeps its own enumerable keys in their order, and says what it is when it is not a plain object
 * ("#proto": the constructor's name, or null for an object without a prototype). Errors keep their
 * name, message and own properties, not their stack, which names the code that made them */

const MAX_DEPTH = 8;

function serialize(value, depth = 0, seen = new Set()) {
    switch (typeof value) {
        case 'string':
        case 'boolean':
            return value;
        case 'number':
            if (Number.isNaN(value) || !Number.isFinite(value) || Object.is(value, -0)) return { '#': 'number', value: String(Object.is(value, -0) ? '-0' : value) };
            return value;
        case 'undefined':
            return { '#': 'undefined' };
        case 'bigint':
            return { '#': 'bigint', value: String(value) };
        case 'symbol':
            return { '#': 'symbol', value: String(value) };
        case 'function':
            return { '#': 'function', name: value.name };
    }
    if (value === null) return null;
    if (seen.has(value)) return { '#': 'cycle' };
    if (depth >= MAX_DEPTH) return { '#': 'deep' };
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        return { '#': Buffer.isBuffer(value) ? 'Buffer' : value.constructor.name, ...text(bytes) };
    }
    if (value instanceof Date) return { '#': 'Date', value: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() };
    if (value instanceof RegExp) return { '#': 'RegExp', value: String(value) };
    if (value instanceof Promise) return { '#': 'Promise' };
    seen.add(value);
    try {
        if (value instanceof Error) {
            const result = { '#': 'Error', name: value.name, message: value.message };
            for (const key of Object.keys(value)) if (key !== 'stack') result[key] = serialize(value[key], depth + 1, seen);
            return result;
        }
        if (Array.isArray(value)) {
            const result = [];
            for (let i = 0; i < value.length; i++) result.push(i in value ? serialize(value[i], depth + 1, seen) : { '#': 'hole' });
            return result;
        }
        if (value instanceof Map) return { '#': 'Map', entries: [...value].map((entry) => serialize(entry, depth + 1, seen)) };
        if (value instanceof Set) return { '#': 'Set', values: [...value].map((each) => serialize(each, depth + 1, seen)) };
        const result = {};
        const proto = Object.getPrototypeOf(value);
        if (proto === null) result['#proto'] = null;
        else if (proto !== Object.prototype) result['#proto'] = (proto.constructor && proto.constructor.name) || '?';
        for (const key of Object.keys(value)) result[key] = serialize(value[key], depth + 1, seen);
        return result;
    } finally {
        seen.delete(value);
    }
}

/* Bytes as text when they are UTF-8, else as base64 */
function text(bytes) {
    const string = bytes.toString('utf8');
    return Buffer.byteLength(string) === bytes.length && Buffer.from(string, 'utf8').equals(bytes) ? { text: string } : { base64: bytes.toString('base64') };
}

module.exports = { serialize, text };
