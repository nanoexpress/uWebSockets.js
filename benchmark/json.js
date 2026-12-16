'use strict';

// Function-level benchmark of uWS.json against what it replaces, for benchmark/optimizations/json.md.
//
//   node benchmark/json.js <validate|compile|get|stringify|parse|parse-schema|read|memory> [sizes] [shapes]
//   bun benchmark/json.js validate 100B,2kB flat,array
//
// sizes: 100B, 500B, 1kB, 2kB, 100kB, 10MB. shapes: flat (one object), nested (objects in objects), array (of records), numbers,
// strings, unicode (records with non-ASCII text). Every shape comes with a JSON Schema that describes it exactly.
// Of parse and its kin also, when named: login, order (request bodies of one size), keyed (an object whose keys are
// data), points (GeoJSON), vector (an embedding).
// Ajv, Zod and fast-json-stringify, the references of compile, parse-schema and stringify, are looked up from
// JSON_BENCH_MODULES=<a node_modules>; a group that needs one of them and does not find it says so. Under a load the
// numbers mean little: pin it, e.g. taskset -c 6 node benchmark/json.js validate.
//
// VARIANTS=64: parse and parse-schema go through that many texts of one kind with other values in each, as requests
// have, instead of one text again and again. read: the time to read every member of a value once, for values made by
// either parse. memory: what a value keeps on the heap and what is allocated to make it (node --expose-gc).
//
// The candidates of a workload run interleaved: in each round each runs a batch of about 25 ms, in an order that
// alternates; two rounds of warm-up, then ROUNDS (default 9). Printed: the median time per call, and min–max.
//
// SERIALIZER=<a module with serializer(schema)> SERIALIZER_NAME=<name>: one more candidate of stringify, as
// benchmark/json-serializer.js, the serializer that was measured and not shipped. NATIVE_GET=<a uws_*.node>: one
// more candidate of get, the addon's own get, which json.get leaves to JSON.parse below 1 kB.

const path = require('path');
// NATIVE_GET=<a uws_*.node>: also time the get of the addon itself, taken before index.js sets uWS.json
const nativeGet = process.env.NATIVE_GET ? require(path.resolve(process.env.NATIVE_GET)).json.get : null;
const uWS = require('../dist/index.js');

const json = uWS.json;
const isBun = typeof Bun !== 'undefined';
const engine = isBun ? 'bun ' + Bun.version : 'node ' + process.versions.node;
const modules = process.env.JSON_BENCH_MODULES && path.resolve(process.env.JSON_BENCH_MODULES);
const load = (name) => {
  try {
    return require(require.resolve(name, { paths: [modules ? path.dirname(modules) : __dirname] }));
  } catch {
    return null;
  }
};

// ---------- workloads ----------

let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
const int = (n) => Math.floor(rnd() * n);
const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
const unicodeWords = ['привет', 'мир', '日本語', 'テキスト', 'données', 'ñandú', 'emoji😀', 'Ελληνικά', 'עברית', '中文字符', 'Ünïcödé', 'Ж'];
const word = (unicode) => (unicode ? unicodeWords : words)[int(12)];
const phrase = (unicode, n) => Array.from({ length: n }, () => word(unicode)).join(' ');

const record = (unicode, id) => ({
  id, name: phrase(unicode, 2), email: word(false) + id + '@example.com', active: rnd() < 0.5, score: Math.round(rnd() * 100000) / 100,
  tags: Array.from({ length: 1 + int(3) }, () => word(unicode)), address: { street: phrase(unicode, 3), city: word(unicode), zip: String(10000 + int(89999)) },
});
const recordSchema = {
  type: 'object', additionalProperties: false, required: ['id', 'name', 'email', 'active', 'score', 'tags', 'address'],
  properties: {
    id: { type: 'integer', minimum: 0 }, name: { type: 'string', maxLength: 200 }, email: { type: 'string', minLength: 3 },
    active: { type: 'boolean' }, score: { type: 'number' }, tags: { type: 'array', items: { type: 'string' }, maxItems: 10 },
    address: { type: 'object', additionalProperties: false, required: ['street', 'city', 'zip'],
      properties: { street: { type: 'string' }, city: { type: 'string' }, zip: { type: 'string', minLength: 5, maxLength: 5 } } },
  },
};
// items up to about target bytes of JSON
function grow(target, make) {
  const out = [];
  let size = 2;
  while (size < target) {
    const v = make(out.length);
    out.push(v);
    size += JSON.stringify(v).length + 1;
  }
  if (out.length > 1 && size > target * 1.15) out.pop();
  return out;
}
const shapes = {
  // one object: named properties up to 100 of them, a dictionary of scalars past that
  flat(target) {
    const keys = Math.max(3, Math.round(target / 20));
    const value = {}, properties = {};
    for (let i = 0; i < keys; i++) {
      const k = 'field' + i, t = i % 3;
      value[k] = t === 0 ? phrase(false, 1) : t === 1 ? int(1e6) : rnd() < 0.5;
      properties[k] = { type: t === 0 ? 'string' : t === 1 ? 'integer' : 'boolean' };
    }
    const schema = keys <= 100 ? { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
      : { type: 'object', additionalProperties: { type: ['string', 'integer', 'boolean'] } };
    return { value, schema };
  },
  // a binary tree of objects, by a recursive schema
  nested(target) {
    const leaf = () => ({ label: phrase(false, 2), count: int(1000), ratio: Math.round(rnd() * 1000) / 1000, on: rnd() < 0.5 });
    const branch = (d) => (d === 0 ? leaf() : { name: word(false), left: branch(d - 1), right: branch(d - 1), meta: leaf() });
    const depth = Math.max(0, Math.min(16, Math.round(Math.log2(target / 90))));
    const leafSchema = { type: 'object', additionalProperties: false, required: ['label', 'count', 'ratio', 'on'],
      properties: { label: { type: 'string' }, count: { type: 'integer', minimum: 0 }, ratio: { type: 'number' }, on: { type: 'boolean' } } };
    const schema = { $defs: { leaf: leafSchema, node: { anyOf: [{ $ref: '#/$defs/leaf' }, { type: 'object', additionalProperties: false, required: ['name', 'left', 'right', 'meta'],
      properties: { name: { type: 'string' }, left: { $ref: '#/$defs/node' }, right: { $ref: '#/$defs/node' }, meta: { $ref: '#/$defs/leaf' } } }] } }, $ref: '#/$defs/node' };
    return { value: branch(depth), schema };
  },
  array: (target) => ({ value: grow(target, (i) => record(false, i)), schema: { type: 'array', items: recordSchema } }),
  numbers: (target) => ({ value: grow(target, () => (rnd() < 0.5 ? int(1e9) - 5e8 : Math.round((rnd() - 0.5) * 1e7) / 1e3)), schema: { type: 'array', items: { type: 'number' } } }),
  strings: (target) => ({ value: grow(target, () => phrase(false, 1 + int(6)) + (rnd() < 0.1 ? ' "quoted"\n' : '')), schema: { type: 'array', items: { type: 'string' } } }),
  unicode: (target) => ({ value: grow(target, (i) => record(true, i)), schema: { type: 'array', items: recordSchema } }),
};
const standard = Object.keys(shapes);
const code = (n) => Array.from({ length: n }, () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[int(32)]).join('');
const strict = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, required, properties });
const string = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' }, boolean = { type: 'boolean' };
Object.assign(shapes, {
  login: () => ({ value: { email: word() + int(1e4) + '@example.com', password: phrase(false, 4), remember: rnd() < 0.5 }, schema: strict({ email: { type: 'string', maxLength: 200 }, password: { type: 'string', minLength: 8 }, remember: boolean }) }),
  order: () => ({
    value: { id: 'ord_' + code(12), currency: rnd() < 0.5 ? 'EUR' : 'USD', customer: { name: phrase(false, 2), email: word() + int(1e4) + '@example.com', phone: '+44 20 ' + int(1e7) },
      items: Array.from({ length: 1 + int(3) }, () => ({ sku: code(6), title: phrase(false, 3), quantity: 1 + int(9), price: int(1e5) / 100 })),
      shipping: { street: int(200) + ' ' + phrase(false, 2), city: word(), zip: code(6), country: rnd() < 0.5 ? 'GB' : 'DE' }, paid: rnd() < 0.5, note: rnd() < 0.5 ? null : phrase(false, 5), createdAt: new Date(1.7e12 + int(1e11)).toISOString() },
    schema: strict({ id: string, currency: { enum: ['EUR', 'USD'] }, customer: strict({ name: string, email: string, phone: string }), items: { type: 'array', minItems: 1, items: strict({ sku: string, title: string, quantity: { type: 'integer', minimum: 1 }, price: number }) },
      shipping: strict({ street: string, city: string, zip: string, country: { type: 'string', minLength: 2, maxLength: 2 } }), paid: boolean, note: { type: ['string', 'null'] }, createdAt: string }),
  }),
  keyed: (target) => ({ value: Object.fromEntries(Array.from({ length: Math.max(2, Math.round(target / 45)) }, () => ['u_' + code(10), { name: word(), age: int(90) }])), schema: { type: 'object', additionalProperties: strict({ name: string, age: integer }) } }),
  points: (target) => ({ value: { type: 'LineString', coordinates: Array.from({ length: Math.round(target / 20) }, () => [int(36e6) / 1e5 - 180, int(18e6) / 1e5 - 90]) }, schema: strict({ type: string, coordinates: { type: 'array', items: { type: 'array', items: number } } }) }),
  vector: (target) => ({ value: { id: code(8), embedding: Array.from({ length: Math.round(target / 21) }, () => (rnd() - 0.5) / 7) }, schema: strict({ id: string, embedding: { type: 'array', items: number } }) }),
});
const sizes = { '100B': 100, '500B': 500, '1kB': 1000, '2kB': 2000, '100kB': 100000, '10MB': 10000000 };
function workload(shape, size, variant = 0) {
  seed = 12345 + variant * 7919;
  const { value, schema } = shapes[shape](sizes[size]);
  const text = JSON.stringify(value);
  return { name: shape + '/' + size, value, schema, text, buffer: Buffer.from(text) };
}
// the buffers of VARIANTS texts of the kind, one after another
function variants(shape, size) {
  const buffers = Array.from({ length: Number(process.env.VARIANTS || 1) }, (_, k) => workload(shape, size, k).buffer);
  let next = 0;
  return () => buffers[next = next + 1 === buffers.length ? 0 : next + 1];
}

// ---------- measurement ----------

let sink = 0;
const now = isBun ? () => Bun.nanoseconds() : () => Number(process.hrtime.bigint());
const consume = (r) => (r === true ? 1 : r === false ? 2 : typeof r === 'string' ? r.length : r == null ? 3 : typeof r === 'object' ? 4 : 5);
function measure(candidates, rounds = Number(process.env.ROUNDS || 9), warmup = 2, batchMs = 25) {
  const names = Object.keys(candidates), iterations = {}, samples = {};
  for (const name of names) {
    const f = candidates[name];
    let n = 1, t;
    for (;;) {
      const s = now();
      for (let i = 0; i < n; i++) sink += consume(f());
      t = (now() - s) / 1e6;
      if (t > batchMs / 4 || n > 1e7) break;
      n *= 4;
    }
    iterations[name] = Math.max(1, Math.round((n * batchMs) / Math.max(t, 0.001)));
    samples[name] = [];
  }
  for (let r = 0; r < rounds + warmup; r++) {
    for (const name of r % 2 ? names.slice().reverse() : names) {
      const f = candidates[name], n = iterations[name], s = now();
      for (let i = 0; i < n; i++) sink += consume(f());
      if (r >= warmup) samples[name].push((now() - s) / n);
    }
  }
  return Object.fromEntries(names.map((name) => {
    const s = samples[name].sort((a, b) => a - b);
    return [name, { median: s[s.length >> 1], min: s[0], max: s[s.length - 1] }];
  }));
}
const time = (ns) => (ns >= 1e6 ? (ns / 1e6).toFixed(2) + ' ms' : ns >= 1e3 ? (ns / 1e3).toFixed(2) + ' µs' : ns.toFixed(0) + ' ns');
const cell = (m) => `${time(m.median)} (${time(m.min)}–${time(m.max)})`;

// ---------- groups ----------

const parseOr = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const Ajv2020 = load('ajv/dist/2020');
const fjs = load('fast-json-stringify');
const ajv = Ajv2020 && new Ajv2020({ ownProperties: true, strictTypes: false, strictTuples: false });
const own = Object.prototype.hasOwnProperty;
const extra = process.env.SERIALIZER ? require(path.resolve(process.env.SERIALIZER)) : null;

const zod = load('zod');
// a function that reads every member of a value once, as a handler does: by name, in loops over arrays
function reader(value) {
  const read = (v, at, depth) => {
    if (Array.isArray(v)) return `for (const x${depth} of ${at}) { ${v.length ? read(v[0], 'x' + depth, depth + 1) : ''} }`;
    if (typeof v === 'object' && v !== null) return Object.keys(v).map((k) => read(v[k], `${at}[${JSON.stringify(k)}]`, depth)).join(' ');
    return typeof v === 'string' ? `n += ${at}.length;` : `n += +${at};`;
  };
  return new Function('v', `let n = 0; ${read(value, 'v', 0)} return n;`);
}

const groups = {
  parse: (w, next) => ({
    'JSON.parse(buf.toString())': () => JSON.parse(next().toString()),
    'json.parse(buf)': () => json.parse(next()),
    ...(process.env.VARIANTS ? {} : { 'JSON.parse(string)': () => JSON.parse(w.text), 'json.parse(string)': () => json.parse(w.text) }),
  }),
  'parse-schema': (w, next) => {
    const validator = json.compile(w.schema), c = { 'validate(buf) && JSON.parse(buf.toString())': () => { const b = next(); return validator(b) && JSON.parse(b.toString()); }, 'validator.parse(buf)': () => validator.parse(next()) };
    if (ajv) {
      const reference = ajv.compile(w.schema);
      c['JSON.parse(buf.toString()) + ajv'] = () => { const v = JSON.parse(next().toString()); return reference(v) && v; };
    }
    if (zod) {
      const schema = zod.fromJSONSchema(w.schema);
      c['zod.parse(JSON.parse(buf.toString()))'] = () => schema.parse(JSON.parse(next().toString()));
    }
    for (const [name, f] of Object.entries(c)) {
      const made = f();
      if (typeof made !== 'object') throw new Error(`${w.name}: ${name} refuses the value`);
    }
    return c;
  },
  // a pool of 32 values, as reading one again and again is not what a handler does
  read: (w) => {
    const pool = (parse) => {
      const values = Array.from({ length: 32 }, () => parse(w.buffer)), read = reader(w.value);
      let k = 0;
      return () => read(values[k = (k + 1) & 31]);
    };
    for (let i = 0; i < 4; i++) json.parse(w.buffer);
    return { 'values of JSON.parse': pool((b) => JSON.parse(b.toString())), 'values of json.parse': pool((b) => json.parse(b)) };
  },
  memory: (w) => {
    const count = Math.max(10, Math.min(3000, Math.round(1e6 / w.buffer.length))), used = () => process.memoryUsage().heapUsed;
    console.log(`| ${w.name} (${w.buffer.length} B) | ` + Object.entries({ 'JSON.parse(buf.toString())': (b) => JSON.parse(b.toString()), 'json.parse(buf)': (b) => json.parse(b) }).map(([name, parse]) => {
      for (let i = 0; i < 20; i++) parse(w.buffer);
      const values = new Array(count);
      global.gc();
      const before = used();
      for (let i = 0; i < count; i++) values[i] = parse(w.buffer);
      const allocated = used() - before;
      global.gc();
      const kept = used() - before;
      values.length = 0; // alive until here
      return `${name}: keeps ${Math.round(kept / count)} B, allocates ${Math.round(allocated / count)} B`;
    }).join(' | ') + ' |');
  },
  validate: (w) => ({
    'JSON.parse(buf.toString())': () => parseOr(w.buffer.toString()) !== undefined,
    'json.validate(buf)': () => json.validate(w.buffer),
    'JSON.parse(string)': () => parseOr(w.text) !== undefined,
    'json.validate(string)': () => json.validate(w.text),
  }),
  compile: (w) => {
    if (!ajv) return null;
    const reference = ajv.compile(w.schema), validate = json.compile(w.schema);
    return {
      'ajv(JSON.parse(buf.toString()))': () => {
        const v = parseOr(w.buffer.toString());
        return v !== undefined && reference(v);
      },
      'validate(buf)': () => validate(w.buffer),
      'validate(buf) && JSON.parse(buf.toString())': () => validate(w.buffer) && JSON.parse(w.buffer.toString()),
    };
  },
  get: (w) => {
    // two values: the first and the last member of an object, the first and the middle item of an array
    const pointers = Array.isArray(w.value) ? ['/0', '/' + (w.value.length >> 1)] : ['/' + Object.keys(w.value)[0], '/' + Object.keys(w.value).pop()];
    const keys = pointers.map((p) => p.slice(1));
    return {
      'JSON.parse(buf.toString()), 2 values': () => {
        const v = JSON.parse(w.buffer.toString());
        return [v[keys[0]], v[keys[1]]];
      },
      // as JSON Pointers are read: an inherited property such as toString is no value of the text
      'JSON.parse(buf.toString()), 2 own values': () => {
        const v = JSON.parse(w.buffer.toString());
        return [own.call(v, keys[0]) ? v[keys[0]] : undefined, own.call(v, keys[1]) ? v[keys[1]] : undefined];
      },
      'json.get(buf, [2 pointers])': () => json.get(w.buffer, pointers),
      ...(nativeGet ? { 'addon get(buf, [2 pointers])': () => nativeGet(w.buffer, pointers) } : {}),
    };
  },
  stringify: (w) => {
    const c = { 'JSON.stringify(value)': () => JSON.stringify(w.value) };
    if (fjs) {
      const f = fjs(w.schema);
      c['fast-json-stringify'] = () => f(w.value);
    }
    if (json.serializer) {
      const f = json.serializer(w.schema);
      c['json.serializer'] = () => f(w.value);
    }
    if (extra) {
      const f = extra.serializer(w.schema);
      c[process.env.SERIALIZER_NAME || 'candidate'] = () => f(w.value);
    }
    for (const [name, f] of Object.entries(c)) {
      if (f() !== c['JSON.stringify(value)']()) throw new Error(`${w.name}: ${name} writes another text than JSON.stringify`);
    }
    return c;
  },
};

const group = process.argv[2];
if (!groups[group]) {
  console.error('node benchmark/json.js <validate|compile|get|stringify|parse|parse-schema|read|memory> [sizes] [shapes]');
  process.exit(2);
}
const sizeList = process.argv[3] ? process.argv[3].split(',') : ['100B', '2kB', '100kB'];
const shapeList = process.argv[4] ? process.argv[4].split(',') : standard;
console.log(`## ${group}: ${engine}, ${process.env.ROUNDS || 9} rounds, median (min–max) per call${process.env.VARIANTS ? `, ${process.env.VARIANTS} texts in turn` : ''}`);
for (const size of sizeList) {
  for (const shape of shapeList) {
    const w = workload(shape, size);
    const candidates = groups[group](w, variants(shape, size));
    if (group === 'memory') continue;
    if (!candidates) {
      console.log(`${w.name}: skipped, ${group === 'compile' ? 'ajv' : 'a module'} not found (JSON_BENCH_MODULES=<a node_modules>)`);
      continue;
    }
    const result = measure(candidates);
    console.log(`| ${w.name} (${w.buffer.length} B) | ${Object.entries(result).map(([k, m]) => `${k}: ${cell(m)}`).join(' | ')} |`);
  }
}
if (sink === 0) console.log('');
