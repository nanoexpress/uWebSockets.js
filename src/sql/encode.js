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

/* What the client sends: the values of a query as the bytes of their types, and the messages around them */

const { TYPE, ELEMENTS, BOX_ARRAY } = require('./decode.js');
const { withCode, received } = require('./errors.js');
const { isProxy, isMap, isSet, isWeakMap, isWeakSet, isPromise, isRegExp, isGeneratorObject, isMapIterator, isSetIterator,
  isArgumentsObject, isDate, isAnyArrayBuffer, isNumberObject, isBooleanObject, isStringObject, isSymbolObject,
  isBigIntObject, isModuleNamespaceObject, isExternal } = require('util').types;

const { isArray } = Array;
/* 2000-01-01, where the server counts from */
const EPOCH = 946684800000;

/* An Int32Array is a list of numbers, as an array is. Any other view, and an ArrayBuffer, is bytes */
function isBytes(value) {
  return ArrayBuffer.isView(value) ? !(value instanceof Int32Array) : isAnyArrayBuffer(value);
}
function bytesOf(value) {
  if (Buffer.isBuffer(value)) return value;
  return ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value);
}
const isList = value => isArray(value) || value instanceof Int32Array;

/* The type that Parse declares for a value, 0 where the server is to infer it, -1 for NULL, which fits every type */
function typeOf(value) {
  switch (typeof value) {
    case 'number':
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) return TYPE.float8;
      return value === (value | 0) ? TYPE.int4 : TYPE.int8;
    case 'string':
      return 0;
    case 'boolean':
      return TYPE.bool;
    case 'undefined':
      return -1;
    case 'bigint':
      return BigInt.asIntN(64, value) === value ? TYPE.int8 : TYPE.numeric;
    case 'symbol':
      throw notAType('Unknown object is not a valid PostgreSQL type');
    case 'function':
      return isProxy(value) ? unknown() : 0;
  }
  if (value === null) return -1;
  if (isDate(value) || isArray(value) && !isProxy(value)) return 0;
  if (isBytes(value)) return TYPE.bytea;
  if (isNumberObject(value)) throw notAType('Number object is ambiguous and cannot be used as a PostgreSQL type');
  if (isBooleanObject(value)) throw notAType('Boolean object is ambiguous and cannot be used as a PostgreSQL type');
  /* Their content would be lost: none has a JSON text or a toString() that says it */
  if (isProxy(value) || isMap(value) || isSet(value) || isWeakMap(value) || isWeakSet(value) || isPromise(value)
    || isRegExp(value) || isGeneratorObject(value) || isMapIterator(value) || isSetIterator(value)
    || isArgumentsObject(value) || isSymbolObject(value) || isBigIntObject(value) || isModuleNamespaceObject(value)
    || isExternal(value) || isOfPlatform(value)) unknown();
  return 0;
}
/* Classes of the platform, of which JSON would say {}. Found by name, for the first use of a global can load a lot */
const PLATFORM = new Set(['Blob', 'File', 'Headers', 'URLSearchParams', 'FormData', 'Request', 'Response', 'Event', 'TextDecoder',
  'Crypto', 'Array Iterator', 'String Iterator']);
function isOfPlatform(value) {
  const name = value[Symbol.toStringTag];
  return PLATFORM.has(name) && (globalThis[name] === undefined || value instanceof globalThis[name]);
}
function unknown() {
  throw notAType('Unknown object is not a valid PostgreSQL type');
}
function notAType(message) {
  return withCode(new TypeError(message), 'ERR_INVALID_ARG_TYPE');
}

/* Whether it says itself how it reads as text. The toString() that every object has does not */
function hasText(value) {
  const { toString } = value;
  return typeof toString === 'function' && toString !== Object.prototype.toString;
}

/* A list, and an object with a toString() of its own, go as JSON, as an array literal or as that string: which, only the type that
 * the server has for the parameter says */
function needsTypes(values) {
  for (const value of values) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
    if (isStringObject(value) || isDate(value) || isBytes(value)) continue;
    if (isList(value) || hasText(value)) return true;
  }
  return false;
}

/* {"1","a \"b\"",NULL}. NULL is the only element without quotes: the input function of the type reads the rest. In them
 * the server knows one escape, the backslash, which standard_conforming_strings does not change */
const quoted = text => `"${text.includes('"') || text.includes('\\') ? text.replace(/[\\"]/g, '\\$&') : text}"`;
function jsonElement(value) {
  const text = typeof value === 'bigint' ? String(value) : JSON.stringify(value);
  return text === undefined ? 'NULL' : quoted(text);
}
function arrayLiteral(values, isJSON, delimiter) {
  let literal = '{';
  for (let i = 0; i < values.length; i++) {
    if (i > 0) literal += delimiter;
    const value = values[i];
    if (value === undefined || (value === null && !isJSON)) literal += 'NULL';
    else if (typeof value === 'number' && !isJSON) literal += `"${value}"`;
    else if (isArray(value)) literal += arrayLiteral(value, isJSON, delimiter);
    else if (isJSON) literal += jsonElement(value);
    else if (typeof value !== 'object') literal += quoted(String(value));
    else if (isDate(value)) literal += quoted(value.toISOString());
    else if (ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) literal += quoted('\\x' + bytesOf(value).toString('hex'));
    else literal += jsonElement(value);
  }
  return literal + '}';
}

function json(value) {
  return JSON.stringify(value) ?? '';
}

/* The values, each replaced by the text that goes for it where writeValue() cannot write it as it is. It runs code of the
 * program, toString() and toJSON(), which is why nothing is written before. The list itself where nothing is replaced
 * and no such code ran. `types` are the server's.
 * `isPrepared` false, with `prepare: false`: the types are known next to some values only, and the same query is to
 * store the same string the same way next to all of them */
function convert(values, types, isPrepared) {
  let converted = values;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const kind = typeof value;
    if (value == null || kind === 'number' || kind === 'boolean' || kind === 'bigint') {
      if (value != null && types[i] === TYPE.bytea) throw notBytes(i, value);
      continue;
    }
    const type = i < types.length ? types[i] : 25;
    const isJSON = type === TYPE.json || type === TYPE.jsonb;
    let text;
    if (kind === 'string') {
      if (!isJSON || !isPrepared) continue;
      text = JSON.stringify(value);
    } else if (isStringObject(value)) {
      text = isJSON && isPrepared ? json(value) : String(value);
    } else if (type === TYPE.bytea) {
      if (!ArrayBuffer.isView(value) && !isAnyArrayBuffer(value)) throw notBytes(i, value);
      continue;
    } else if (isDate(value)) {
      continue;
    } else if (!isJSON && isList(value) && ELEMENTS.has(type)) {
      const element = ELEMENTS.get(type);
      text = arrayLiteral(value, element === TYPE.json || element === TYPE.jsonb, type === BOX_ARRAY ? ';' : ',');
    } else {
      text = !isJSON && (isList(value) || hasText(value)) ? String(value) : json(value);
    }
    if (converted === values) converted = values.slice();
    converted[i] = text;
  }
  return converted;
}
/* The server would take any text, and store String(value) */
function notBytes(i, value) {
  return notAType(`Query parameter $${i + 1} of type bytea must be a Buffer, TypedArray, ArrayBuffer or string. Received ${received(value)}`);
}

function dateText(date, type) {
  if (Number.isNaN(date.getTime())) return 'Invalid Date';
  const text = date.toISOString();
  if (type === TYPE.json || type === TYPE.jsonb) return `"${text}"`;
  return type === TYPE.time || type === TYPE.timetz ? text.replace('T', ' ') : text;
}

/* The bytes to send, in memory that the connections of a thread share: one takes it when it has something to write, and
 * gives it back once the socket has taken the bytes (connection.js). A message longer than the server takes is refused
 * before any of it counts as written: its length would wrap around, and what is in a value would be read as messages */
const SIZE = 16384, MAX_MESSAGE = 0x3fffffff;
const free = [];
/* One that has grown, for the next long message */
const MAX_SPARE = 256 * 1024;
let spare = null;
class Writer {
  constructor() {
    this.bytes = Buffer.allocUnsafeSlow(SIZE);
    this.view = new DataView(this.bytes.buffer);
    this.length = 0;
  }

  static take() {
    const writer = free.pop() ?? spare ?? new Writer();
    if (writer === spare) spare = null;
    return writer;
  }
  giveBack() {
    this.length = 0;
    if (this.bytes.length === SIZE) {
      if (free.length < 16) free.push(this);
    } else if (this.bytes.length <= MAX_SPARE) spare = this;
  }

  reserve(size) {
    if (this.length + size <= this.bytes.length) return;
    /* with room for what follows a long value */
    const grown = Buffer.allocUnsafeSlow(Math.max(this.bytes.length * 2, this.length + size + 1024));
    this.bytes.copy(grown, 0, 0, this.length);
    this.bytes = grown;
    this.view = new DataView(grown.buffer);
  }

  raw(bytes) {
    this.reserve(bytes.length);
    this.bytes.set(bytes, this.length);
    this.length += bytes.length;
  }
  /* UTF-8, what is no text a U+FFFD */
  text(string) {
    const { length } = string;
    if (length < 32) {
      this.reserve(length * 3);
      const { bytes } = this;
      let at = this.length, i = 0;
      for (; i < length; i++) {
        const code = string.charCodeAt(i);
        if (code > 127) break;
        bytes[at++] = code;
      }
      if (i === length) {
        this.length = at;
        return;
      }
    } else {
      this.reserve(length < 4096 ? length * 3 : Buffer.byteLength(string));
    }
    this.length += this.bytes.utf8Write(string, this.length);
  }
  int32(value) {
    this.view.setInt32(this.length, value);
    this.length += 4;
  }

  /* `type`, 0 for the two messages without one. Returns where end() is to write the length */
  start(type) {
    this.reserve(5);
    if (type !== 0) this.bytes[this.length++] = type;
    this.length += 4;
    return this.length - 4;
  }
  end(start) {
    const length = this.length - start;
    if (length > MAX_MESSAGE) {
      throw withCode(new RangeError('A message to the PostgreSQL server cannot be longer than 1 GB'), 'ERR_OUT_OF_RANGE');
    }
    this.view.setInt32(start, length);
  }
  cstring(string) {
    this.text(string);
    this.reserve(1);
    this.bytes[this.length++] = 0;
  }

  /* A message that is a text */
  message(type, string) {
    const start = this.start(type);
    this.cstring(string);
    this.end(start);
  }

  parse(name, text, types) {
    const start = this.start(80);
    this.cstring(name);
    this.cstring(text);
    this.reserve(2 + types.length * 4);
    this.view.setUint16(this.length, types.length);
    this.length += 2;
    for (const type of types) this.int32(type === -1 ? 0 : type);
    this.end(start);
  }

  /* Describe (68) or Close (67) of a statement */
  statement(type, name) {
    const start = this.start(type);
    this.reserve(1);
    this.bytes[this.length++] = 83;
    this.cstring(name);
    this.end(start);
  }

  /* The unnamed portal of the statement `name`. `types` are the server's, as many as it has parameters: the server
   * says it where there are more values or fewer */
  bind(name, types, values) {
    const start = this.start(66), count = types.length;
    this.reserve(1);
    this.bytes[this.length++] = 0;
    this.cstring(name);
    this.reserve(4 + count * 2);
    const { view } = this;
    view.setUint16(this.length, count);
    const formats = this.length + 2;
    for (let i = 0; i < count; i++) view.setUint16(formats + i * 2, 0);
    view.setUint16(formats + count * 2, count);
    this.length = formats + count * 2 + 2;
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      this.reserve(12);
      if (value == null) {
        this.int32(-1);
        continue;
      }
      const at = this.length;
      this.length += 4;
      if (this.value(i < count ? types[i] : 25, value)) this.view.setUint16(formats + i * 2, 1);
      this.view.setInt32(at, this.length - at - 4);
      if (this.length - start > MAX_MESSAGE) break;
    }
    return start;
  }

  /* Whether it is the binary form. There is room for 8 bytes */
  value(type, value) {
    const { view, length } = this;
    switch (typeof value) {
      case 'string':
        this.text(value);
        return false;
      case 'number':
        if (type === TYPE.int4 && value === (value | 0)) {
          view.setInt32(length, value);
          this.length += 4;
          return true;
        }
        if (type === TYPE.float8) {
          view.setFloat64(length, value);
          this.length += 8;
          return true;
        }
        break;
      case 'boolean':
        if (type === TYPE.bool) {
          this.bytes[this.length++] = value ? 1 : 0;
          return true;
        }
        break;
      case 'object':
        if (isDate(value)) {
          const time = value.getTime();
          if ((type === TYPE.timestamp || type === TYPE.timestamptz) && time === time) {
            /* microseconds in 64 bits, more than a double holds: in two halves */
            const ms = time - EPOCH, high = Math.floor(ms / 4294967296);
            const low = (ms - high * 4294967296) * 1000, carry = Math.floor(low / 4294967296);
            view.setInt32(length, high * 1000 + carry);
            view.setUint32(length + 4, low - carry * 4294967296);
            this.length += 8;
            return true;
          }
          this.text(dateText(value, type));
          return false;
        }
        this.raw(bytesOf(value));
        return type === TYPE.bytea;
    }
    this.text(String(value));
    return false;
  }
}

/* What follows the values in Bind: the form of each column, then Execute and Sync */
function tailOf(columns) {
  const { length } = columns;
  const tail = Buffer.alloc(2 + length * 2 + 10 + 5);
  tail.writeUInt16BE(length, 0);
  columns.forEach((isBinary, i) => tail.writeUInt16BE(isBinary ? 1 : 0, 2 + i * 2));
  tail[2 + length * 2] = 69;
  tail.writeInt32BE(9, 3 + length * 2);
  tail[12 + length * 2] = 83;
  tail.writeInt32BE(4, 13 + length * 2);
  return tail;
}

module.exports = { Writer, typeOf, needsTypes, convert, arrayLiteral, tailOf, isBytes, bytesOf };
