'use strict';

/* The differences between two normalized transcripts, the first one first, each as one line */

const show = (value) => {
  if (value === undefined) return '(none)';
  const text = JSON.stringify(value);
  return text.length > 160 ? text.slice(0, 157) + '...' : text;
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* The first place where two JSON values differ: [path, a, b], or null */
function firstDifference(a, b, path = '') {
  if (same(a, b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const found = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (found) return found;
    }
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return [path, a, b];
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

function recordDifferences(a, b) {
  const differences = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (same(a[i], b[i])) continue;
    if (a[i] === undefined || b[i] === undefined || a[i][0] !== b[i][0]) {
      const label = (r) => (r === undefined ? '(none)' : r.length > 1 ? `${show(r[0])} ${show(r[1])}` : show(r[0]));
      differences.push(`record ${i + 1}: reference ${label(a[i])} | target ${label(b[i])}`);
    } else {
      const [path, x, y] = firstDifference(a[i][1], b[i][1]);
      differences.push(`record ${i + 1} ${show(a[i][0])}${path}: reference ${show(x)} | target ${show(y)}`);
    }
    break;
  }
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
