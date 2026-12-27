'use strict';

/* The differences between two normalized transcripts, the first one first, each as one line: all of
 * them, so that one known to differ (known.js) hides no other */

const show = (value) => {
    if (value === undefined) return '(none)';
    const text = JSON.stringify(value);
    return text.length > 160 ? text.slice(0, 157) + '...' : text;
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* Every place where two JSON values differ, as [path, a, b]: objects key by key, arrays of one length
 * item by item, anything else whole */
function places(a, b, path = '', found = []) {
    if (same(a, b)) return found;
    const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
        for (let i = 0; i < a.length; i++) places(a[i], b[i], `${path}[${i}]`, found);
    } else if (object(a) && object(b)) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) places(a[key], b[key], `${path}.${key}`, found);
    } else {
        found.push([path, a, b]);
    }
    return found;
}

function headerDifferences(a, b) {
    const differences = [];
    const values = (list) => {
        const map = new Map();
        for (const [name, value] of list) {
            const key = name.toLowerCase();
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(value);
        }
        return map;
    };
    const ma = values(a);
    const mb = values(b);
    for (const key of new Set([...ma.keys(), ...mb.keys()])) {
        const va = ma.get(key);
        const vb = mb.get(key);
        if (!same(va, vb)) {
            const one = (v) => (v === undefined ? '(absent)' : show(v.length === 1 ? v[0] : v));
            differences.push(`header ${key}: reference ${one(va)} | target ${one(vb)}`);
        }
    }
    if (differences.length === 0 && !same(a, b)) {
        differences.push(`header order or case: reference ${show(a.map(([n]) => n))} | target ${show(b.map(([n]) => n))}`);
    }
    return differences;
}

function bodyDifference(a, b) {
    if (same(a, b)) return null;
    if (a === undefined || b === undefined) return `body: reference ${show(a)} | target ${show(b)}`;
    if (a.text !== undefined && b.text !== undefined) {
        let i = 0;
        while (i < a.text.length && a.text[i] === b.text[i]) i++;
        const from = Math.max(0, i - 20);
        return `body at ${i} (lengths ${a.text.length}, ${b.text.length}): reference ${show(a.text.slice(from, i + 60))} | target ${show(b.text.slice(from, i + 60))}`;
    }
    const size = (body) => (body.text !== undefined ? `text of ${Buffer.byteLength(body.text)} bytes` : `binary of ${Buffer.from(body.base64, 'base64').length} bytes`);
    return `body: reference ${size(a)}${a.decodeError ? ` (${a.decodeError})` : ''} | target ${size(b)}${b.decodeError ? ` (${b.decodeError})` : ''}`;
}

function exchangeDifferences(i, a, b) {
    const where = `exchange ${i + 1}${(a || b).request ? ` (${(a || b).request})` : ''}`;
    if (a === undefined || b === undefined) return [`${where}: reference ${show(a)} | target ${show(b)}`];
    const differences = [];
    for (const key of ['kind', 'error', 'status', 'incomplete', 'received']) {
        if (!same(a[key], b[key])) differences.push(`${where} ${key}: reference ${show(a[key])} | target ${show(b[key])}`);
    }
    if (a.headers !== undefined || b.headers !== undefined) {
        for (const each of headerDifferences(a.headers || [], b.headers || [])) differences.push(`${where} ${each}`);
    }
    const body = bodyDifference(a.body, b.body);
    if (body) differences.push(`${where} ${body}`);
    for (const key of ['trailers', 'interim', 'closed', 'ok', 'value', 'match']) {
        if (!same(a[key], b[key])) differences.push(`${where} ${key}: reference ${show(a[key])} | target ${show(b[key])}`);
    }
    return differences;
}

/* The records of the two sides are paired: in order, the equal ones (a longest common subsequence),
 * and between two of those the ones of one label. Of a pair, every place that differs is a line; a
 * record without a pair is one */
function recordDifferences(a, b) {
    const keyA = a.map((record) => JSON.stringify(record));
    const keyB = b.map((record) => JSON.stringify(record));
    const common = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
            common[i][j] = keyA[i] === keyB[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
        }
    }
    const label = (r) => (r.length > 1 ? `${show(r[0])} ${show(r[1])}` : show(r[0]));
    const differences = [];
    let onlyA = [];
    let onlyB = [];
    const pair = () => {
        let next = 0;
        for (const i of onlyA) {
            const k = onlyB.findIndex((j, at) => at >= next && b[j][0] === a[i][0]);
            if (k === -1) {
                differences.push(`record ${i + 1}: reference ${label(a[i])} | target (none)`);
                continue;
            }
            for (const [path, x, y] of places(a[i][1], b[onlyB[k]][1])) {
                differences.push(`record ${i + 1} ${show(a[i][0])}${path}: reference ${show(x)} | target ${show(y)}`);
            }
            onlyB[k] = -1;
            next = k + 1;
        }
        for (const j of onlyB) if (j !== -1) differences.push(`record ${j + 1} of the target: reference (none) | target ${label(b[j])}`);
        onlyA = [];
        onlyB = [];
    };
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && keyA[i] === keyB[j]) {
            pair();
            i++;
            j++;
        } else if (j === b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) {
            onlyA.push(i++);
        } else {
            onlyB.push(j++);
        }
    }
    pair();
    return differences;
}

/* Every difference worth a line, the most telling first */
function compare(reference, target) {
    if (reference.crashed !== undefined || target.crashed !== undefined) {
        return [`crashed: reference ${show(reference.crashed)} | target ${show(target.crashed)}`];
    }
    const differences = [];
    if (!same(reference.error, target.error)) {
        differences.push(`scenario error: reference ${show(reference.error && reference.error.message)} | target ${show(target.error && target.error.message)}`);
    }
    const count = Math.max(reference.exchanges.length, target.exchanges.length);
    for (let i = 0; i < count; i++) differences.push(...exchangeDifferences(i, reference.exchanges[i], target.exchanges[i]));
    differences.push(...recordDifferences(reference.records, target.records));
    return differences;
}

module.exports = { compare };
