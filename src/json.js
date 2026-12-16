/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

/* uWS.json. Under Node.js the functions of the addon (src/Json.h), json.get taking JSON.parse for a text shorter than
 * SMALL bytes, where a call into the addon costs more than it saves, and json.parse taking it for the texts whose value
 * the addon does not make sooner. Under Bun, which does not load the addon, and where the addon does not load
 * (index.js), the same functions in JavaScript, built on JSON.parse, with the same results. A text is a string, read as
 * it is (a lone surrogate as U+FFFD, as the addon reads it, but for the value, where it stays one), or bytes, read as
 * strict UTF-8 */

const { isAnyArrayBuffer, isSharedArrayBuffer } = require('util').types;
const { isUtf8 } = require('buffer');

const addon = (() => {
  if (process.versions.bun) return undefined;
  /* as index.js */
  const libc = process.platform === 'linux' && !('RTLD_DEEPBIND' in require('os').constants.dlopen) ? '_musl' : '';
  try {
    return require('./uws_' + process.platform + '_' + process.arch + libc + '_' + process.versions.modules + '.node').json;
  } catch {
    return undefined;
  }
})();
const SMALL = 1024;

/* As in the addon: a validation fails past MAX_DEPTH values validated inside one another, and past a number of steps
 * that grows with the length of the text. A step is a value validated, a member or an item passed, or 64 characters
 * of a string or a key */
const MAX_DEPTH = 1024, MIN_STEPS = 1000000, STEPS_PER_BYTE = 64;

const encoder = new TextEncoder();
const own = Object.prototype.hasOwnProperty;
/* An item is read with Array.prototype.at: value[index], in a function that has seen arrays of many kinds, made V8 26
 * spend time in proportion to the length of an array of numbers (numbers/1kB: 5.88 µs instead of 4.44 µs) */
const arrayAt = Array.prototype.at;

/* The text of a JSON input, undefined when its bytes are not UTF-8 */
function textOf(input) {
  if (typeof input === 'string') return input.isWellFormed() ? input : input.toWellFormed();
  let bytes = input;
  if (!Buffer.isBuffer(input)) {
    if (!ArrayBuffer.isView(input) && !isAnyArrayBuffer(input)) throw new TypeError('JSON is passed as a String, an ArrayBuffer or an ArrayBufferView.');
    /* a detached buffer is empty */
    if (!input.byteLength) return '';
    bytes = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input);
  }
  /* toString writes U+FFFD for what is not UTF-8: only then are the bytes looked at again, from a copy if the memory
   * is shared, as another thread may write to it meanwhile */
  const text = bytes.toString();
  if (!text.includes('\ufffd')) return text;
  if (!isSharedArrayBuffer(bytes.buffer)) return isUtf8(bytes) ? text : undefined;
  bytes = Buffer.from(bytes);
  return isUtf8(bytes) ? bytes.toString() : undefined;
}

/* json.validate(text): whether JSON.parse takes the text */
function validate(input) {
  const text = textOf(input);
  if (text === undefined) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/* Arrays of numbers for the addon (Builder in Json.h), which reads the numbers into this memory, up to MANY at a time.
 * They become what JSON.parse makes, an array of doubles or one of small integers: one is copied, as long as it has to
 * be, then filled. The second call for an array appends to it */
const MANY = 2048;
const memory = new ArrayBuffer(12 * MANY);
const doubles = new Float64Array(memory, 0, MANY), integers = new Int32Array(memory, 8 * MANY, MANY);
const someDoubles = [], someIntegers = [], someRows = [];
for (let k = 0; addon && k < MANY; k++) {
  someDoubles.push(0.5);
  someIntegers.push(0);
  someRows.push(null);
}
const { slice } = Array.prototype;

function arrayOfDoubles(count, array) {
  if (array !== undefined) {
    for (let k = 0; k < count; k++) array.push(doubles[k]);
    return array;
  }
  array = slice.call(someDoubles, 0, count);
  for (let k = 0; k < count; k++) array[k] = doubles[k];
  return array;
}

function arrayOfIntegers(count, array) {
  if (array !== undefined) {
    for (let k = 0; k < count; k++) array.push(integers[k]);
    return array;
  }
  array = slice.call(someIntegers, 0, count);
  for (let k = 0; k < count; k++) array[k] = integers[k];
  return array;
}

/* An array of arrays of numbers, whose lengths are in integers */
function arrayOfRows(count, array) {
  const start = array === undefined ? 0 : array.length;
  array ||= slice.call(someRows, 0, count);
  for (let r = 0, k = 0; r < count; r++) {
    const length = integers[r];
    let row;
    if (length === 2) row = [doubles[k], doubles[k + 1]];
    else if (length === 3) row = [doubles[k], doubles[k + 1], doubles[k + 2]];
    else if (length === 1) row = [doubles[k]];
    else {
      row = slice.call(someDoubles, 0, length);
      for (let j = 0; j < length; j++) row[j] = doubles[k + j];
    }
    array[start + r] = row;
    k += length;
  }
  return array;
}

/* A copy of an object with these values for its keys */
function copyOf(example, keys, ...values) {
  const object = { ...example };
  for (let k = 0; k < keys.length; k++) object[keys[k]] = values[k];
  return object;
}

/* Whether the addon makes the value of a string sooner than JSON.parse, though it copies the string first: when it is
 * of objects, and not too short */
function isOfObjects(string) {
  const first = string.charCodeAt(0);
  return string.length > 64 && (first === 0x7b || (first === 0x5b && string.charCodeAt(1) === 0x7b));
}

/* json.parse(text): the value of a JSON text as JSON.parse makes it, or its error */
function parse(input) {
  const value = addon && (typeof input !== 'string' || isOfObjects(input)) ? addon.parse(input, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf) : undefined;
  if (value !== undefined) return value;
  const text = typeof input === 'string' ? input : textOf(input);
  if (text === undefined) throw new SyntaxError('The text is not UTF-8.');
  return JSON.parse(text);
}

const POINTER_ERROR = 'A JSON Pointer is a string, empty or of tokens that each start with /, with ~ only in ~0 and ~1.';

/* A JSON Pointer as its tokens, and as indices where a token is one. The pointers of a program are few: they are kept,
 * as a token sliced anew each time costs a lookup in the table of strings at each use as a key */
const pathCache = new Map();
function pathOf(pointer) {
  let path = pathCache.get(pointer);
  if (path === undefined) {
    const keys = parseTokens(pointer);
    path = { keys, indices: keys.map((key) => (INDEX.test(key) ? +key : -1)) };
    if (pathCache.size >= 1024) pathCache.clear();
    pathCache.set(pointer, path);
  }
  return path;
}

function parseTokens(pointer) {
  if (typeof pointer !== 'string' || (pointer !== '' && pointer[0] !== '/')) throw new TypeError(POINTER_ERROR);
  if (pointer === '') return [];
  if (pointer.indexOf('/', 1) < 0 && pointer.indexOf('~') < 0) return [pointer.slice(1)];
  const tokens = pointer.slice(1).split('/');
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k].includes('~')) {
      if (/~(?![01])/.test(tokens[k])) throw new TypeError(POINTER_ERROR);
      tokens[k] = tokens[k].replace(/~1/g, '/').replace(/~0/g, '~');
    }
  }
  return tokens;
}

/* an index of an array is written without leading zeros */
const INDEX = /^(0|[1-9][0-9]{0,9})$/;

/* The member of an object with that key, or the item of an array at that index */
function child(value, token) {
  if (typeof value !== 'object' || value === null) return undefined;
  if (Array.isArray(value)) return INDEX.test(token) && +token < value.length ? value[+token] : undefined;
  return own.call(value, token) ? value[token] : undefined;
}

function at(value, { keys, indices }) {
  for (let k = 0; k < keys.length; k++) {
    if (typeof value !== 'object' || value === null) return undefined;
    if (Array.isArray(value)) {
      const index = indices[k];
      value = index >= 0 ? arrayAt.call(value, index) : undefined;
    } else {
      const key = keys[k], member = value[key];
      value = member !== undefined && own.call(value, key) ? member : undefined;
    }
  }
  return value;
}

/* json.get(text, pointer) and json.get(text, [pointers]): the values the JSON Pointers point to, as JSON.parse makes
 * them, undefined where there is none */
function get(input, pointers) {
  const many = Array.isArray(pointers);
  const list = many ? new Array(pointers.length) : pathOf(pointers);
  if (many) {
    for (let k = 0; k < list.length; k++) list[k] = pathOf(pointers[k]);
  }
  const text = textOf(input);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SyntaxError('The text is not JSON.');
  }
  if (!many) return at(value, list);
  for (let k = 0; k < list.length; k++) list[k] = at(value, list[k]);
  return list;
}

/* json.get under Node.js */
function getShortOrLong(input, pointers) {
  return (typeof input === 'string' ? input.length : input.byteLength) < SMALL ? get(input, pointers) : addon.get(input, pointers);
}

/* The types of JSON Schema, as bits */
const NULL_TYPE = 1, BOOLEAN_TYPE = 2, OBJECT_TYPE = 4, ARRAY_TYPE = 8, NUMBER_TYPE = 16, INTEGER_TYPE = 32, STRING_TYPE = 64;
const TYPE_NAMES = ['null', 'boolean', 'object', 'array', 'number', 'integer', 'string'];
const ANNOTATIONS = new Set(['title', 'description', '$comment', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly']);
const SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';

/* The type of a value as Ajv sees it: Infinity is no number */
function typeOf(value) {
  if (value === null) return NULL_TYPE;
  switch (typeof value) {
    case 'boolean': return BOOLEAN_TYPE;
    case 'string': return STRING_TYPE;
    case 'number': return !Number.isFinite(value) ? 0 : Number.isInteger(value) ? NUMBER_TYPE | INTEGER_TYPE : NUMBER_TYPE;
    case 'object': return Array.isArray(value) ? ARRAY_TYPE : OBJECT_TYPE;
    /* undefined and what else is no JSON: req.body may have any */
    default: return 0;
  }
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const pointerToken = (name) => name.replace(/~/g, '~0').replace(/\//g, '~1');

/* Equality of a JSON value and one in a schema, as Ajv's. The keys of the latter are gone through, as a value may have
 * any number of them */
function equal(value, constant) {
  if (value === constant) return true;
  if (typeof value !== 'object' || typeof constant !== 'object' || value === null || constant === null || Array.isArray(value) !== Array.isArray(constant)) return false;
  if (Array.isArray(value)) return value.length === constant.length && value.every((item, k) => equal(item, constant[k]));
  const keys = Object.keys(constant);
  return keys.every((key) => own.call(value, key) && equal(value[key], constant[key])) && keys.length === Object.keys(value).length;
}

/* The length of a string in code points, a lone surrogate counting one */
function codePoints(string) {
  let count = 0;
  for (let k = 0; k < string.length; k++, count++) {
    const unit = string.charCodeAt(k);
    if (unit >= 0xd800 && unit <= 0xdbff && k + 1 < string.length && (string.charCodeAt(k + 1) & 0xfc00) === 0xdc00) k++;
  }
  return count;
}

/* A fragment "#/a/b" percent-decoded */
function percentDecoded(fragment) {
  const bytes = [];
  for (let k = 0; k < fragment.length; k++) {
    if (fragment[k] === '%' && /^[0-9a-fA-F]{2}$/.test(fragment.slice(k + 1, k + 3))) {
      bytes.push(parseInt(fragment.slice(k + 1, k + 3), 16));
      k += 2;
    } else {
      const code = fragment.codePointAt(k);
      if (code > 0xffff) k++;
      bytes.push(...encoder.encode(String.fromCodePoint(code)));
    }
  }
  return Buffer.from(bytes).toString();
}

/* Compiles a schema, as the addon does: the same subset, the same errors */
class Compiler {
  constructor(root) {
    this.root = root;
    this.compiled = new Map();
    this.nodes = [];
    this.depth = 0;
  }

  fail(path, message) {
    throw new Error('schema at ' + path + ' ' + message);
  }

  compile(schema, path) {
    const object = typeof schema === 'object' && schema !== null;
    if (object && this.compiled.has(schema)) return this.compiled.get(schema);
    if (this.depth >= 256) this.fail(path, 'is nested too deep');
    const node = {
      path, never: false, onlyType: true, types: 0, typeNames: '',
      numberKeywords: false, minimum: undefined, maximum: undefined, exclusiveMinimum: undefined, exclusiveMaximum: undefined, multipleOf: undefined,
      stringKeywords: false, minLength: 0, maxLength: Infinity,
      arrayKeywords: false, minItems: 0, maxItems: Infinity, prefixItems: [], items: undefined,
      objectKeywords: false, minProperties: 0, maxProperties: Infinity, properties: [], propertyIndex: new Map(), required: [],
      additionalProperties: undefined, propertyNames: undefined,
      enumValues: undefined, hasConst: false, constValue: undefined,
      allOf: [], anyOf: [], oneOf: [], not: undefined, if: undefined, then: undefined, else: undefined, ref: undefined,
    };
    this.nodes.push(node);
    if (object) this.compiled.set(schema, node);
    this.depth++;
    this.fill(node, schema, path);
    this.depth--;
    return node;
  }

  /* A cycle of $ref and of the keywords that apply a schema to the same value would never end */
  acyclic() {
    const state = new Map();
    const visit = (node, level) => {
      if (state.get(node) === 2) return;
      if (state.get(node) === 1) this.fail(node.path, 'refers to itself without going into the value');
      /* no text would pass a chain this long */
      if (level >= MAX_DEPTH) this.fail(node.path, 'is nested too deep');
      state.set(node, 1);
      for (const next of [node.not, node.if, node.then, node.else, node.ref, ...node.allOf, ...node.anyOf, ...node.oneOf]) {
        if (next) visit(next, level + 1);
      }
      state.set(node, 2);
    };
    for (const node of this.nodes) visit(node, 0);
  }

  count(value, path) {
    if (typeof value !== 'number' || !(value >= 0) || value !== Math.floor(value)) this.fail(path, 'must be a non-negative integer');
    return value;
  }

  schemaArray(value, path) {
    if (!Array.isArray(value) || value.length === 0) this.fail(path, 'must be a non-empty array of schemas');
    return value.map((schema, k) => this.compile(schema, path + '/' + k));
  }

  resolve(fragment) {
    let tokens;
    try {
      tokens = parseTokens(percentDecoded(fragment));
    } catch {
      return undefined;
    }
    let value = this.root;
    for (const token of tokens) {
      if ((value = child(value, token)) === undefined) break;
    }
    return value;
  }

  fill(node, schema, path) {
    if (schema === true) return;
    if (schema === false) {
      node.never = true;
      node.onlyType = false;
      return;
    }
    if (!isObject(schema)) this.fail(path, 'must be an object or a boolean');
    let required = [];
    for (const keyword of Object.keys(schema)) {
      const value = schema[keyword], at = path + '/' + pointerToken(keyword);
      let validates = true;
      switch (keyword) {
        case 'type': {
          const names = typeof value === 'string' ? [value] : Array.isArray(value) && value.length ? value : this.fail(at, 'must be a type name or a non-empty array of them');
          node.types = 0;
          node.typeNames = '';
          for (const name of names) {
            const bit = TYPE_NAMES.indexOf(name);
            if (typeof name !== 'string' || bit < 0 || node.types & (1 << bit)) this.fail(at, 'must name each type once, of null, boolean, object, array, number, integer and string');
            node.types |= 1 << bit;
            node.typeNames += (node.typeNames ? ',' : '') + name;
          }
          if (node.types & NUMBER_TYPE) node.types |= INTEGER_TYPE;
          validates = false;
          break;
        }
        case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum': case 'multipleOf':
          if (typeof value !== 'number') this.fail(at, 'must be a number');
          if (keyword === 'multipleOf' && !(value > 0)) this.fail(at, 'must be greater than 0');
          node[keyword] = value;
          node.numberKeywords = true;
          break;
        case 'minLength': case 'maxLength':
          node[keyword] = this.count(value, at);
          node.stringKeywords = true;
          break;
        case 'minItems': case 'maxItems':
          node[keyword] = this.count(value, at);
          node.arrayKeywords = true;
          break;
        case 'minProperties': case 'maxProperties':
          node[keyword] = this.count(value, at);
          node.objectKeywords = true;
          break;
        case 'items':
          node.items = this.compile(value, at);
          node.arrayKeywords = true;
          break;
        case 'prefixItems':
          node.prefixItems = this.schemaArray(value, at);
          node.arrayKeywords = true;
          break;
        case 'properties':
          if (!isObject(value)) this.fail(at, 'must be an object of schemas');
          for (const name of Object.keys(value)) {
            /* Ajv leaves it out of properties: its verdict and this one would differ */
            if (name === '__proto__') this.fail(at, 'names the property "__proto__", which is not supported');
            const compiled = this.compile(value[name], at + '/' + pointerToken(name));
            if (node.propertyIndex.has(name)) node.properties[node.propertyIndex.get(name)].schema = compiled;
            else node.propertyIndex.set(name, node.properties.push({ name, schema: compiled }) - 1);
          }
          node.objectKeywords = true;
          break;
        case 'required':
          if (!Array.isArray(value)) this.fail(at, 'must be an array of strings');
          required = [];
          for (const name of value) {
            if (typeof name !== 'string') this.fail(at, 'must be an array of strings');
            if (required.includes(name)) this.fail(at, 'must not repeat a name');
            required.push(name);
          }
          node.objectKeywords = true;
          break;
        case 'additionalProperties': case 'propertyNames':
          node[keyword] = this.compile(value, at);
          node.objectKeywords = true;
          break;
        case 'enum':
          if (!Array.isArray(value) || value.length === 0) this.fail(at, 'must be a non-empty array');
          node.enumValues = value;
          break;
        case 'const':
          node.hasConst = true;
          node.constValue = value;
          break;
        case 'allOf': case 'anyOf': case 'oneOf':
          node[keyword] = this.schemaArray(value, at);
          break;
        case 'not': case 'if': case 'then': case 'else':
          node[keyword] = this.compile(value, at);
          break;
        case '$ref': {
          const target = typeof value === 'string' ? value : '';
          const schema = target[0] === '#' ? this.resolve(target.slice(1)) : undefined;
          if (schema === undefined) this.fail(at, 'must be a JSON Pointer into this schema, as "#/$defs/name"');
          node.ref = this.compile(schema, target);
          break;
        }
        case '$defs': case 'definitions':
          if (!isObject(value)) this.fail(at, 'must be an object of schemas');
          for (const name of Object.keys(value)) this.compile(value[name], at + '/' + pointerToken(name));
          validates = false;
          break;
        case '$schema':
          if (path !== '#' || value !== SCHEMA_URI) this.fail(at, 'must be "' + SCHEMA_URI + '", at the root');
          validates = false;
          break;
        case '$id':
          if (path !== '#' || typeof value !== 'string') this.fail(at, 'is supported at the root only, as a string');
          validates = false;
          break;
        default:
          if (!ANNOTATIONS.has(keyword)) this.fail(path, 'has the keyword "' + keyword + '", which is not supported');
          validates = false;
      }
      if (validates) node.onlyType = false;
    }
    for (const name of required) {
      if (!node.propertyIndex.has(name)) node.propertyIndex.set(name, node.properties.push({ name, schema: undefined }) - 1);
      node.required.push(node.propertyIndex.get(name));
    }
  }
}

/* Validates a value by a compiled schema, in the order the addon does */
class Validation {
  constructor(length) {
    this.steps = MIN_STEPS + STEPS_PER_BYTE * length;
    this.depth = 0;
    /* the key or index of the value, with that of what it is in as outer: null for the root */
    this.path = null;
    this.failure = undefined;
    /* past the steps or the depth: the text fails, whatever passes after */
    this.stopped = false;
  }

  stop(node, keyword) {
    this.fail(node, keyword);
    this.stopped = true;
    return false;
  }

  fail(node, keyword, name = '', limit = 0) {
    if (!this.stopped) this.failure = { path: this.path, node, keyword, name, limit };
    return false;
  }

  value(value, node) {
    if (this.stopped) return false;
    if (--this.steps <= 0) return this.stop(node, 'maxSteps');
    if (node.onlyType) return !node.types || (typeOf(value) & node.types) !== 0 || this.fail(node, 'type');
    if (this.depth >= MAX_DEPTH) return this.stop(node, 'maxDepth');
    this.depth++;
    const ok = this.check(value, node);
    this.depth--;
    return this.steps > 0 ? ok : this.stop(node, 'maxSteps');
  }

  /* the value of the member or item of a container, by its schema */
  inner(container, key, node) {
    const outer = this.path;
    this.path = { key, outer };
    const ok = this.value(container[key], node);
    this.path = outer;
    return ok;
  }

  check(value, node) {
    if (node.never) return this.fail(node, 'false schema');
    if (node.types && !(typeOf(value) & node.types)) return this.fail(node, 'type');
    if (node.enumValues && !node.enumValues.some((k) => equal(value, k))) return this.fail(node, 'enum');
    if (node.hasConst && !equal(value, node.constValue)) return this.fail(node, 'const');
    if (node.numberKeywords && typeof value === 'number' && Number.isFinite(value)) {
      if (node.maximum !== undefined && value > node.maximum) return this.fail(node, 'maximum', '<=', node.maximum);
      if (node.minimum !== undefined && value < node.minimum) return this.fail(node, 'minimum', '>=', node.minimum);
      if (node.exclusiveMaximum !== undefined && value >= node.exclusiveMaximum) return this.fail(node, 'exclusiveMaximum', '<', node.exclusiveMaximum);
      if (node.exclusiveMinimum !== undefined && value <= node.exclusiveMinimum) return this.fail(node, 'exclusiveMinimum', '>', node.exclusiveMinimum);
      if (node.multipleOf !== undefined) {
        const q = value / node.multipleOf;
        if (!(Number.isFinite(q) && q === Math.trunc(q) && Math.abs(q) < 1e21)) return this.fail(node, 'multipleOf', '', node.multipleOf);
      }
    }
    if (typeof value === 'string' && node.stringKeywords) {
      const length = codePoints(value);
      this.steps -= length >> 6;
      if (length > node.maxLength) return this.fail(node, 'maxLength', '', node.maxLength);
      if (length < node.minLength) return this.fail(node, 'minLength', '', node.minLength);
    }
    if (Array.isArray(value)) {
      if (node.arrayKeywords && !this.array(value, node)) return false;
    } else if (typeof value === 'object' && value !== null && node.objectKeywords && !this.object(value, node)) {
      return false;
    }
    for (const schema of node.allOf) {
      if (!this.value(value, schema)) return false;
    }
    if (node.anyOf.length && !node.anyOf.some((schema) => this.value(value, schema))) return this.fail(node, 'anyOf');
    if (node.oneOf.length) {
      let passing = 0;
      for (const schema of node.oneOf) passing += this.value(value, schema);
      if (passing !== 1) return this.fail(node, 'oneOf');
    }
    if (node.not && this.value(value, node.not)) return this.fail(node, 'not');
    if (node.if) {
      if (this.value(value, node.if)) {
        if (node.then && !this.value(value, node.then)) return this.fail(node, 'if', 'then');
      } else if (node.else && !this.value(value, node.else)) {
        return this.fail(node, 'if', 'else');
      }
    }
    return !node.ref || this.value(value, node.ref);
  }

  array(value, node) {
    const prefix = node.prefixItems.length;
    for (let k = 0; k < value.length; k++) {
      if (k + 1 > node.maxItems) return this.fail(node, 'maxItems', '', node.maxItems);
      if (k < prefix) {
        if (!this.inner(value, k, node.prefixItems[k])) return false;
      } else if (node.items) {
        if (node.items.never) return this.fail(node, 'items', '', prefix);
        if (!this.inner(value, k, node.items)) return false;
      } else {
        this.steps--;
      }
    }
    if (value.length < node.minItems) return this.fail(node, 'minItems', '', node.minItems);
    return true;
  }

  object(value, node) {
    const additional = node.additionalProperties, refuses = additional !== undefined && additional.never;
    const needsOthers = (additional !== undefined && !refuses) || node.minProperties > 0 || node.maxProperties !== Infinity;
    const others = [];
    let count = 0;
    for (const key of Object.keys(value)) {
      if (node.propertyNames && !this.value(key, node.propertyNames)) return this.fail(node, 'propertyNames', key);
      this.steps -= 1 + (key.length >> 6);
      const k = node.propertyIndex.get(key);
      /* a name that is only required is not in properties: another member all the same */
      const other = k === undefined || !node.properties[k].schema;
      if (!other) count++;
      else if (refuses) return this.fail(node, 'additionalProperties', key);
      else if (needsOthers) others.push(key);
    }
    count += others.length;
    if (count > node.maxProperties) return this.fail(node, 'maxProperties', '', node.maxProperties);
    if (count < node.minProperties) return this.fail(node, 'minProperties', '', node.minProperties);
    for (const k of node.required) {
      if (!own.call(value, node.properties[k].name)) return this.fail(node, 'required', node.properties[k].name);
    }
    for (const { name, schema } of node.properties) {
      if (schema && own.call(value, name) && !this.inner(value, name, schema)) return false;
    }
    if (additional && !refuses) {
      for (const key of others) {
        if (!this.inner(value, key, additional)) return false;
      }
    }
    return true;
  }
}

const MAX_DEPTH_MESSAGE = 'must NOT be nested deeper than ' + MAX_DEPTH + ' validated values';

/* A failure as Ajv reports one: { instancePath, schemaPath, keyword, params, message } */
function errorOf({ path, node, keyword, name, limit }) {
  const params = {};
  let message, instancePath = '';
  for (; path !== null; path = path.outer) instancePath = '/' + pointerToken(String(path.key)) + instancePath;
  switch (keyword) {
    case 'type': params.type = node.typeNames; message = 'must be ' + node.typeNames; break;
    case 'required': params.missingProperty = name; message = "must have required property '" + name + "'"; break;
    case 'additionalProperties': params.additionalProperty = name; message = 'must NOT have additional properties'; break;
    case 'propertyNames': params.propertyName = name; message = 'property name must be valid'; break;
    case 'maximum': case 'minimum': case 'exclusiveMaximum': case 'exclusiveMinimum':
      params.comparison = name;
      params.limit = limit;
      message = 'must be ' + name + ' ' + limit;
      break;
    case 'multipleOf': params.multipleOf = limit; message = 'must be multiple of ' + limit; break;
    case 'maxLength': case 'minLength': case 'maxItems': case 'minItems': case 'maxProperties': case 'minProperties': case 'items':
      params.limit = limit;
      message = (keyword.startsWith('min') ? 'must NOT have fewer than ' : 'must NOT have more than ') + limit +
        (keyword.endsWith('Length') ? ' characters' : keyword.endsWith('Properties') ? ' properties' : ' items');
      break;
    case 'enum': message = 'must be equal to one of the allowed values'; break;
    case 'const': message = 'must be equal to constant'; break;
    case 'anyOf': message = 'must match a schema in anyOf'; break;
    case 'oneOf': message = 'must match exactly one schema in oneOf'; break;
    case 'not': message = 'must NOT be valid'; break;
    case 'if': params.failingKeyword = name; message = 'must match "' + name + '" schema'; break;
    case 'false schema': message = 'boolean schema is false'; break;
    case 'maxDepth': message = MAX_DEPTH_MESSAGE; break;
    default: message = 'must NOT take more steps to validate than its length allows';
  }
  return { instancePath, schemaPath: node.path + (keyword === 'false schema' ? '' : '/' + keyword), keyword, params, message };
}

/* json.compile under Node.js: the validator of the addon, whose parse() needs the memory for arrays of numbers */
function compileNative(schema) {
  const validate = addon.compile(schema), native = validate.parse;
  validate.parse = function parse(input) {
    const value = native(input, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf);
    return value === memory ? JSON.parse(typeof input === 'string' ? input : textOf(input)) : value;
  };
  return validate;
}

/* A schema compiled by this file */
function nodeOf(schema) {
  if ((typeof schema !== 'object' || schema === null) && typeof schema !== 'boolean') throw new TypeError('A schema is an object or a boolean.');
  const text = JSON.stringify(schema);
  if (text === undefined) throw new TypeError('A schema is an object or a boolean.');
  const root = JSON.parse(text);
  const compiler = new Compiler(root);
  const node = compiler.compile(root, '#');
  compiler.acyclic();
  return node;
}

/* The error of a value whose text has length bytes, null when the schema takes it */
function errorIn(value, node, length) {
  const validation = new Validation(length);
  return validation.value(value, node) && !validation.stopped ? null : errorOf(validation.failure);
}

const syntaxError = () => ({ instancePath: '', schemaPath: '', keyword: 'json', params: {}, message: 'must be JSON' });

/* json.compile(schema): the schema compiled, into a function that validates JSON texts by it. The function returns
 * true when the text is JSON that the schema takes; else false, with the reason in its errors. Its parse() returns the
 * value of the text, or undefined */
function compile(schema) {
  const node = nodeOf(schema);
  const parse = (input) => {
    const text = textOf(input);
    let value, error;
    try {
      value = JSON.parse(text);
    } catch {
      error = syntaxError();
    }
    error ??= errorIn(value, node, typeof input === 'string' ? Buffer.byteLength(text) : input.byteLength);
    validate.errors = error && [error];
    if (error) return undefined;
    /* a lone surrogate was read as U+FFFD: the value keeps it */
    return typeof input === 'string' && text !== input ? JSON.parse(input) : value;
  };
  const validate = (input) => parse(input) !== undefined;
  validate.errors = null;
  validate.parse = parse;
  return validate;
}

module.exports = addon ? { parse, validate: addon.validate, compile: compileNative, get: getShortOrLong } : { parse, validate, compile, get };

/* What express.json() and express.validate() need of this file, and no one else: not enumerable, so json.* of the
 * package does not have it */
const internal = {
  /* Set by the first express.validate(): called with a request, its body, the number that is kept under, or 0, and the
   * length of its text. parseBody() has the addon keep the bodies from then on, with their structure: number is that of
   * the last, or 0, and spare has the numbers of those that are not needed any more */
  keep: null,
  number: 0,
  spare: [],

  /* The value of a body, undefined for what JSON.parse is asked for */
  parseBody(bytes) {
    if (!addon) return undefined;
    if (internal.keep === null) return addon.parse(bytes, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf);
    const value = addon.parse(bytes, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf, internal.spare.pop() ?? 0);
    internal.number = value === undefined ? 0 : doubles[0];
    return value;
  },

  /* The errors that a schema finds in a body, null for none: in one that is kept, undefined when it is not any more, or
   * in a value, of a text of length bytes */
  validatorOf(schema) {
    const native = addon && addon.compile(schema), text = JSON.stringify(schema);
    let node = native ? undefined : nodeOf(schema);
    return {
      inKept(number) {
        const valid = native.parse(number);
        return valid ? null : valid === undefined ? undefined : native.errors;
      },
      inValue(value, length) {
        const error = value === undefined ? syntaxError() : errorIn(value, node ??= nodeOf(JSON.parse(text)), length);
        return error && [error];
      },
    };
  },
};
Object.defineProperty(module.exports, 'internal', { value: internal });
