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

const { isAnyArrayBuffer, isSharedArrayBuffer } = require('util/types');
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
 * that grows with the length of the text: see Validation.look() */
const MAX_DEPTH = 1024, MIN_STEPS = 1000000, STEPS_PER_BYTE = 64;
/* how many bytes the URI of a schema may have: it can take in those of all the schemas around it */
const MAX_URI = 4096;
/* what a failure takes that is kept: a text has no more errors than bytes, and some thousands */
const FAILURE_STEPS = 64;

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
 * They become what JSON.parse makes, an array of doubles or one of small integers: one is copied, as long as the array
 * will be in all, then filled. The second call for an array goes on from start */
const MANY = 2048;
const memory = new ArrayBuffer(12 * MANY);
const doubles = new Float64Array(memory, 0, MANY), integers = new Int32Array(memory, 8 * MANY, MANY);
/* made when the first array comes: few programs get any */
let someDoubles, someIntegers, someRows;
function manyOf(value) {
  const array = [];
  for (let k = 0; k < MANY; k++) array.push(value);
  return array;
}
const { slice, concat } = Array.prototype;

/* An array of total elements like those of some, which has MANY: made once, where push would grow it by half again and
 * again. Past the limit it grows after all: each MANY of them is an argument */
function copyOfLength(some, total) {
  if (total <= MANY) return slice.call(some, 0, total);
  total = Math.min(total, 1 << 25);
  return concat.apply(slice.call(some, 0, total % MANY), new Array(Math.floor(total / MANY)).fill(some));
}

function arrayOfDoubles(count, array, start, total) {
  array ||= copyOfLength(someDoubles ??= manyOf(0.5), total);
  for (let k = 0; k < count; k++) array[start + k] = doubles[k];
  return array;
}

function arrayOfIntegers(count, array, start, total) {
  array ||= copyOfLength(someIntegers ??= manyOf(0), total);
  for (let k = 0; k < count; k++) array[start + k] = integers[k];
  return array;
}

/* An array of arrays of numbers, whose lengths are in integers */
function arrayOfRows(count, array) {
  const start = array === undefined ? 0 : array.length;
  array ||= slice.call(someRows ??= manyOf(null), 0, count);
  for (let r = 0, k = 0; r < count; r++) {
    const length = integers[r];
    let row;
    if (length === 2) row = [doubles[k], doubles[k + 1]];
    else if (length === 3) row = [doubles[k], doubles[k + 1], doubles[k + 2]];
    else if (length === 1) row = [doubles[k]];
    else {
      row = slice.call(someDoubles ??= manyOf(0.5), 0, length);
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

/* A short slice in a cache can keep the entire source string alive.
 * Joining two pieces gives the cache independent storage on V8 and JavaScriptCore. */
function ownString(text) {
  return [text.slice(0, 1), text.slice(1)].join('');
}

/* A JSON Pointer as its tokens, and as indices where a token is one. The pointers of a program are few: they are kept,
 * as a token sliced anew each time costs a lookup in the table of strings at each use as a key */
const pathCache = new Map();
/* Each slash can add a slot in both arrays. Limit their total length as well as the number of pointers. */
const PATH_CHARS = 64 * 1024;
let pathChars = 0;
function pathOf(pointer) {
  return pathCache.get(pointer) ?? makePath(pointer);
}

/* Copy before slicing tokens so neither the key nor a token keeps the caller's whole string. */
function makePath(pointer) {
  if (typeof pointer === 'string' && pointer.length <= PATH_CHARS) pointer = ownString(pointer);
  const keys = parseTokens(pointer);
  const path = { keys, indices: keys.map((key) => (INDEX.test(key) ? +key : -1)) };
  if (pointer.length > PATH_CHARS) return path;
  if (pathCache.size >= 1024 || pathChars + pointer.length > PATH_CHARS) {
    pathCache.clear();
    pathChars = 0;
  }
  pathChars += pointer.length;
  pathCache.set(pointer, path);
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
const NULL_TYPE = 1, BOOLEAN_TYPE = 2, OBJECT_TYPE = 4, ARRAY_TYPE = 8, NUMBER_TYPE = 16, INTEGER_TYPE = 32, STRING_TYPE = 64, ANY_TYPE = 127;
const TYPE_NAMES = ['null', 'boolean', 'object', 'array', 'number', 'integer', 'string'];
/* Keywords that say something about a value without refusing any: those of JSON Schema, then those of OpenAPI, where
 * also any keyword that starts with x- is one */
const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly', '$comment',
  'contentEncoding', 'contentMediaType', 'contentSchema', 'example', 'externalDocs', 'xml', 'discriminator']);
const isAnnotation = (keyword) => ANNOTATIONS.has(keyword) || keyword.startsWith('x-');
/* Keywords whose value is no schema and has none in it, and those that have a schema for each name in them */
const isData = (keyword) => ['enum', 'const', 'default', 'examples', 'example'].includes(keyword);
const isOfNames = (keyword) => ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(keyword);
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
/* The place of a name in a URI fragment, as Ajv writes it */
const fragmentToken = (name) => encodeURIComponent(pointerToken(name).toWellFormed());

/* Whether more arrays and objects than that are in each other */
const isDeeper = (value, depth) => typeof value === 'object' && value !== null && (depth === 0 || Object.values(value).some((inner) => isDeeper(inner, depth - 1)));

/* The length of a string in code points, a lone surrogate counting one */
function codePoints(string) {
  /* as many as code units where it is ASCII, which the engine tells sooner than this looks at a long one */
  if (string.length >= 128 && Buffer.byteLength(string) === string.length) return string.length;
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

/* A URI in its parts: the scheme, the authority, the path and the query, of one without a fragment */
const URI = /^([^:/?#]+:)?(\/\/[^/?]*)?([^?]*)(\?.*)?$/s;

/* The URI that a reference stands for where base is the URI, as RFC 3986 (5.2) has it: neither has a fragment */
function resolveUri(base, reference) {
  let [, scheme = '', authority, path, query = ''] = URI.exec(reference);
  if (!scheme) {
    const [, baseScheme = '', baseAuthority, basePath, baseQuery = ''] = URI.exec(base);
    scheme = baseScheme;
    if (authority === undefined) {
      authority = baseAuthority;
      if (!path) {
        path = basePath;
        query ||= baseQuery;
      } else if (path[0] !== '/') {
        path = baseAuthority !== undefined && !basePath ? '/' + path : basePath.slice(0, basePath.lastIndexOf('/') + 1) + path;
      }
    }
  }
  const segments = [], all = path.split('/');
  for (const [k, segment] of all.entries()) {
    if (segment !== '.' && segment !== '..') {
      segments.push(segment);
      continue;
    }
    if (segment === '..' && segments.length > (path[0] === '/' ? 1 : 0)) segments.pop();
    if (k === all.length - 1) segments.push('');
  }
  return scheme + (authority ?? '') + segments.join('/') + query;
}

/* Where the fragment of a reference starts. None for Ajv is an empty one, and /, which would be a member named "" */
function fragmentAt(reference) {
  const hash = reference.indexOf('#');
  return hash < 0 ? reference.length : hash;
}
const hasFragment = (reference) => !/^\/?$/.test(reference.slice(fragmentAt(reference) + 1));

/* The formats that are patterns, as src/JsonPattern.h has them: from the grammar in the RFC of each, with the limits
 * that ajv-formats has been seen to set. Undefined when there is none of that name */
function formatPattern(name) {
  const hex = '[0-9A-Fa-f]', escaped = `%${hex}{2}`, alphanumeric = '[A-Za-z0-9]', octet = '25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d';
  const address = (octet) => {
    const group = `${hex}{1,4}`, ipv4 = `(?:(?:${octet})\\.){3}(?:${octet})`;
    /* eight groups, the last two of them perhaps as an IPv4 address, or fewer around one :: */
    let all = `(?:${group}:){6}(?:${group}:${group}|${ipv4})|(?:${group}:){7}:|::(?:(?:${group}:){0,5}${ipv4}|(?:${group}:){0,6}${group})?`;
    for (let before = 1; before <= 6; before++) {
      all += `|(?:${group}:){${before}}:(?:${before < 6 ? `(?:${group}:){0,${5 - before}}${ipv4}|` : ''}(?:${group}:){0,${6 - before}}${group})?`;
    }
    return all;
  };
  /* RFC 3986. ajv-formats takes one slash before a host too, and in a reference quotes */
  const uri = (reference) => {
    const unreserved = "A-Za-z0-9._~!$&'()*+,;=\\-", quote = reference ? '"' : '', maybe = reference ? '?' : '';
    const user = `(?:[${unreserved}:]|${escaped})*@`, host = `(?:[${unreserved}${quote}]|${escaped})*`, path = `(?:[${unreserved}${quote}:@]|${escaped})`;
    const literal = `\\[(?:${address('25[0-5]|2[0-4]\\d|[01]?\\d?\\d')}|[Vv]${hex}+\\.[${unreserved}:]+)\\]`;
    const scheme = '[A-Za-z][A-Za-z0-9+.-]*:', rest = `(?:[${unreserved}${quote}:@/?]|${escaped})*`;
    return `^(?:${scheme})${maybe}(?:\\/{1,2}(?:${user})?(?:${literal}|${host})(?::\\d*)?(?:\\/${path}*)*|\\/?${path}+(?:\\/${path}*)*)${maybe}(?:\\?${rest})?(?:#${rest})?$`;
  };
  switch (name) {
    case 'uri': return uri(false);
    case 'uri-reference': return uri(true);
    /* RFC 6570 */
    case 'uri-template': {
      const variable = `(?:[A-Za-z0-9_]|${escaped})+(?::[1-9]\\d{0,3}|\\*)?`;
      return `^(?:[^\\x00-\\x20"'<>%\\\\^\`{|}]|${escaped}|\\{[+#./;?&=,!@|]?${variable}(?:,${variable})*\\})*$`;
    }
    case 'email': {
      const atom = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+", label = `${alphanumeric}(?:[A-Za-z0-9-]*${alphanumeric})?`;
      return `^${atom}(?:\\.${atom})*@(?:${label}\\.)+${label}$`;
    }
    case 'ipv4': return `^(?:(?:${octet})\\.){3}(?:${octet})$`;
    case 'ipv6': return `^(?:${address(octet)})$`;
    case 'uuid': return `^(?:[Uu][Rr][Nn]:[Uu][Uu][Ii][Dd]:)?${hex}{8}-(?:${hex}{4}-){3}${hex}{12}$`;
    case 'json-pointer': return '^(?:\\/(?:[^~/]|~[01])*)*$';
    /* RFC 3339, appendix A: in order, at least one, a time after the T */
    case 'duration': {
      const time = 'T(?:\\d+H(?:\\d+M)?(?:\\d+S)?|\\d+M(?:\\d+S)?|\\d+S)';
      return `^P(?:\\d+W|${time}|(?:\\d+Y(?:\\d+M)?(?:\\d+D)?|\\d+M(?:\\d+D)?|\\d+D)(?:${time})?)$`;
    }
    /* base64, which for ajv-formats one line of the string has to be */
    case 'byte': return '(?:^|[\\n\\r\\u2028\\u2029])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?:$|[\\n\\r\\u2028\\u2029])';
  }
}

/* The number of the two digits there, or -1 */
function twoDigits(string, at) {
  const tens = string.charCodeAt(at) - 48, ones = string.charCodeAt(at + 1) - 48;
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9 ? tens * 10 + ones : -1;
}

/* RFC 3339, full-date, in the ten characters from the position on. (A RegExp makes an array and a string of each part) */
function isDateAt(string, at) {
  if (string.charCodeAt(at + 4) !== 0x2d || string.charCodeAt(at + 7) !== 0x2d) return false;
  const century = twoDigits(string, at), year = twoDigits(string, at + 2), month = twoDigits(string, at + 5), day = twoDigits(string, at + 8);
  if (century < 0 || year < 0 || month < 1 || month > 12 || day < 1) return false;
  if (month === 2) return day <= ((year || century) % 4 ? 28 : 29);
  return day <= 30 + ((month + (month >> 3)) & 1);
}

const isDate = (string) => string.length === 10 && isDateAt(string, 0);

/* RFC 3339, full-time, from the position to the end, as ajv-formats reads it: the offset may be of hours only or have no
 * colon, and a minute of 60 seconds or more is taken where it is the last of a day in UTC */
function isTimeAt(string, at) {
  let hour = twoDigits(string, at), minute = twoDigits(string, at + 3), second = twoDigits(string, at + 6);
  if (hour < 0 || minute < 0 || second < 0 || string.charCodeAt(at + 2) !== 0x3a || string.charCodeAt(at + 5) !== 0x3a) return false;
  let end = at + 8;
  if (string.charCodeAt(end) === 0x2e) {
    do end++; while (string.charCodeAt(end) >= 0x30 && string.charCodeAt(end) <= 0x39);
    if (end === at + 9) return false;
    second = +string.slice(at + 6, end);
  }
  const zone = string.charCodeAt(end++), sign = zone === 0x2d ? -1 : 1;
  let zoneHour = 0, zoneMinute = 0;
  if (zone === 0x2b || zone === 0x2d) {
    zoneHour = twoDigits(string, end);
    end += 2;
    if (end < string.length) {
      if (string.charCodeAt(end) === 0x3a) end++;
      zoneMinute = twoDigits(string, end);
      end += 2;
    }
  } else if (zone !== 0x5a && zone !== 0x7a) {
    return false;
  }
  if (end !== string.length || zoneHour < 0 || zoneHour > 23 || zoneMinute < 0 || zoneMinute > 59) return false;
  if (hour <= 23 && minute <= 59 && second < 60) return true;
  minute -= zoneMinute * sign;
  hour -= zoneHour * sign + (minute < 0 ? 1 : 0);
  return (hour === 23 || hour === -1) && (minute === 59 || minute === -1) && second < 61;
}

const isTime = (string) => isTimeAt(string, 0);

/* RFC 3339, date-time: between the two ajv-formats takes a T or what is white space in JavaScript */
const isDateTime = (string) => isDateAt(string, 0) && /^[Tt\s]$/.test(string[10]) && isTimeAt(string, 11);

/* RFC 1123: labels of 1 to 63 letters, digits and inner hyphens, 253 characters in all but for a dot at the end */
function isHostname(string) {
  const end = string.length - (string.charCodeAt(string.length - 1) === 0x2e ? 1 : 0);
  if (end === 0 || end > 253) return false;
  /* where the label starts, and whether the last character was a hyphen */
  let label = 0, isHyphen = false;
  for (let k = 0; k <= end; k++) {
    const c = k < end ? string.charCodeAt(k) : 0x2e;
    if (c === 0x2e) {
      if (k === label || k - label > 63 || isHyphen) return false;
      label = k + 1;
      continue;
    }
    isHyphen = c === 0x2d;
    if (isHyphen ? k === label : !((c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a))) return false;
  }
  return true;
}

/* The format regex as ajv-formats has it: what new RegExp(string) takes, but for a \Z, which is of other languages */
function isRegex(string) {
  if (/[^\\]\\Z/.test(string)) return false;
  try {
    new RegExp(string);
    return true;
  } catch {
    return false;
  }
}

/* The check of each format, null for those that any value passes: of strings, and of numbers */
const stringFormats = new Map([['date-time', isDateTime], ['date', isDate], ['time', isTime], ['regex', isRegex], ['hostname', isHostname], ['password', null], ['binary', null]]);
const numberFormats = new Map([['int32', (number) => (number | 0) === number], ['int64', (number) => Number.isInteger(number)], ['float', null], ['double', null]]);

/* undefined when there is none of that name */
function stringFormat(name) {
  if (!stringFormats.has(name)) {
    const source = formatPattern(name);
    if (source === undefined) return undefined;
    const expression = new RegExp(source, 'u');
    stringFormats.set(name, (string) => expression.test(string));
  }
  return stringFormats.get(name);
}

/* The keywords of a schema, by the type of value they are about: a schema has those it uses only */
const NONE = Object.freeze([]);
const KEYWORDS = {
  any: () => ({ ref: undefined, passed: 0, hasConst: false, const: undefined, enum: undefined, allOf: NONE, anyOf: NONE, oneOf: NONE, not: undefined, if: undefined, then: undefined, else: undefined }),
  number: () => ({ maximum: Infinity, minimum: -Infinity, exclusiveMaximum: Infinity, exclusiveMinimum: -Infinity, multipleOf: 0, format: undefined }),
  string: () => ({ minLength: 0, maxLength: Infinity, pattern: undefined, source: '', format: undefined, formatName: '' }),
  array: () => ({
    minItems: 0, maxItems: Infinity, prefixItems: NONE, items: undefined, itemTypes: 0, contains: undefined, minContains: 1, maxContains: Infinity,
    uniqueItems: false, unevaluatedItems: undefined, evaluatesAll: false, evaluatesRest: false,
  }),
  object: () => ({
    minProperties: 0, maxProperties: Infinity, properties: [], propertyIndex: new Map(), required: NONE, patternProperties: NONE, dependentRequired: NONE, dependentSchemas: NONE,
    additionalProperties: undefined, propertyNames: undefined, unevaluatedProperties: undefined, evaluatesAll: false, evaluatesRest: false, hasMore: false, looks: 0, memberSteps: 0,
    /* how many of the properties have a schema */
    described: 0,
  }),
};

/* Whether the keys are the properties that have a schema, all of them and in order, as in most values: then none has to be
 * asked for by its name */
function isComplete(keys, properties) {
  if (keys.length !== properties.length) return false;
  for (let k = 0; k < keys.length; k++) {
    if (keys[k] !== properties[k].name || !properties[k].schema) return false;
  }
  return true;
}

/* Compiles a schema, as the addon does: the same subset, the same errors. The path of a node is its place as Ajv gives
 * it in errors, its place that in the schema, for the errors here. Ajv makes a function of the root and of a schema that
 * a $ref leads to and that has a $ref inside: that one's path is # */
class Compiler {
  constructor(root, knownFormats) {
    this.root = root;
    this.knownFormats = knownFormats;
    this.nodes = [];
    /* the root, the schemas that a $ref leads to, and the members of $defs that none does, by schema and path */
    this.starts = new Map();
    /* those of them to be compiled after the one at hand */
    this.waiting = [];
    /* the members of $defs */
    this.definitions = [];
    this.depth = 1;
    this.patterns = new Map();
    /* What findReferences() finds, at the first $ref: for each object and array in the root its place, the schema with an
     * $id that it is in and the URI of that, its size in tokens, and whether there is a $ref in it; and the schemas by
     * their URI */
    this.places = undefined;
    this.ids = new Map();
    /* how many tokens the schemas may take that a $ref leads to: one is compiled again for each other path it has */
    this.room = 0;
    /* where a schema leads that is only a $ref, past others like it, and how many those are with itself */
    this.chains = new Map();
  }

  run() {
    const root = this.start(this.root, '#', '#');
    this.compileWaiting();
    /* a definition that nothing refers to is checked, not kept */
    const used = this.nodes.length;
    for (const { schema, place } of this.definitions) {
      if (this.starts.has(schema)) continue;
      this.start(schema, '#', place);
      this.compileWaiting();
    }
    for (const node of this.nodes) this.visit(node, 0);
    for (const node of this.nodes.slice(0, used)) {
      this.simplify(node);
      /* no error names it any more */
      node.place = undefined;
      /* made again for the first value that is not complete */
      if (node.object) node.object.propertyIndex = undefined;
    }
    return root;
  }

  fail(place, message) {
    throw new Error('schema at ' + place + ' ' + message);
  }

  add(path, place) {
    const node = {
      path, place, isFunction: false, never: false, onlyType: true, onlyRef: false, types: 0, lateType: 0, type: undefined, chain: 0, end: undefined,
      any: undefined, number: undefined, string: undefined, array: undefined, object: undefined,
    };
    this.nodes.push(node);
    return node;
  }

  compile(schema, path, place) {
    if (this.depth >= 256) this.fail(place, 'is nested too deep');
    const node = this.add(path, place);
    this.depth++;
    this.fill(node, schema);
    this.depth--;
    return node;
  }

  /* A schema where a path starts: it is compiled later, with what is in it */
  start(schema, path, place) {
    let nodes = this.starts.get(schema);
    if (!nodes) this.starts.set(schema, (nodes = new Map()));
    if (!nodes.has(path)) {
      const node = this.add(path, place);
      node.isFunction = path === '#';
      nodes.set(path, node);
      this.waiting.push({ node, schema });
    }
    return nodes.get(path);
  }

  compileWaiting() {
    while (this.waiting.length) {
      const { node, schema } = this.waiting.pop();
      this.fill(node, schema);
    }
  }

  /* Follows $ref and the keywords that apply a schema to the same value, from a node that level others lead to. A cycle of
   * them would never end, and no text would pass a chain longer than MAX_DEPTH. The chain of a node has the most schemas
   * that follow each other from it on, itself the first; end is the schema that takes its place where it is only a $ref,
   * but of functions one stays, for Validation.inFunction */
  visit(node, level) {
    if (node.chain === Infinity) this.fail(node.place, 'refers to itself without going into the value');
    if (level + Math.max(node.chain, 1) > MAX_DEPTH) this.fail(node.place, 'is nested too deep');
    if (node.chain) return;
    node.chain = Infinity;
    node.end = node;
    let chain = 1;
    const next = (schema, passed = 0) => {
      if (!schema) return;
      this.visit(schema, level + 1 + passed);
      chain = Math.max(chain, 1 + passed + schema.chain);
    };
    const { any, object } = node;
    if (any) {
      next(any.ref, any.passed);
      if (node.onlyRef && !any.ref.never && (!node.isFunction || any.ref.end.isFunction)) node.end = any.ref.end;
      for (const schema of [any.not, any.if, any.then, any.else]) next(schema);
      for (const list of [any.allOf, any.anyOf, any.oneOf]) for (const schema of list) next(schema);
    }
    if (object) for (const { schema } of object.dependentSchemas) next(schema);
    node.chain = chain;
  }

  /* Takes the schema that a $ref leads to in place of one that is only the $ref, but for a false, which is no keyword's
   * own then, and leaves out those that every value passes. As Ajv it also leaves out an if without a then or an else
   * that says something */
  simplify({ any, array, object }) {
    const follow = (schema) => schema && schema.end;
    const drop = (schema, types) => {
      schema = follow(schema);
      return schema && schema.onlyType && (!schema.types || (schema.types & types) === types) ? undefined : schema;
    };
    if (any) {
      for (const name of ['then', 'else']) {
        if (any[name] && any[name].onlyType && !any[name].types) any[name] = undefined;
      }
      if (!any.then && !any.else) any.if = undefined;
    }
    if (array) {
      if (array.items && !(array.items.types & (ARRAY_TYPE | OBJECT_TYPE))) array.itemTypes = array.items.types;
      if (array.prefixItems.length) array.prefixItems = array.prefixItems.map(follow);
      array.contains = follow(array.contains);
      array.items = drop(array.items, ANY_TYPE);
      array.unevaluatedItems = drop(array.unevaluatedItems, ANY_TYPE);
    }
    if (object) {
      for (const property of object.properties) {
        property.schema = follow(property.schema);
        object.memberSteps += 1 + (property.name.length >> 6);
      }
      for (const property of object.patternProperties) property.schema = follow(property.schema);
      object.additionalProperties = drop(object.additionalProperties, ANY_TYPE);
      object.unevaluatedProperties = drop(object.unevaluatedProperties, ANY_TYPE);
      const names = object.propertyNames;
      if (names && names.onlyType && (!names.types || names.types & STRING_TYPE)) object.propertyNames = undefined;
      object.hasMore = object.patternProperties.length + object.dependentRequired.length + object.dependentSchemas.length > 0 || object.unevaluatedProperties !== undefined;
      /* how many looks the names and patterns take in each object: see Validation.look() */
      object.looks = object.properties.length + object.required.length + object.patternProperties.length + object.dependentSchemas.length;
      for (const { required } of object.dependentRequired) object.looks += 1 + required.length;
      object.looks *= 4;
    }
  }

  count(value, place) {
    if (typeof value !== 'number' || !(value >= 0) || value !== Math.floor(value)) this.fail(place, 'must be a non-negative integer');
    return value;
  }

  schemaArray(value, path, place) {
    if (!Array.isArray(value) || value.length === 0) this.fail(place, 'must be a non-empty array of schemas');
    return value.map((schema, k) => this.compile(schema, path + '/' + k, place + '/' + k));
  }

  names(value, place) {
    if (!Array.isArray(value) || value.some((name) => typeof name !== 'string')) this.fail(place, 'must be an array of strings');
    if (new Set(value).size < value.length) this.fail(place, 'must not repeat a name');
    return value;
  }

  /* The value the JSON Pointer of a fragment leads to from a schema. As in Ajv a %2F is in a name, not between two */
  resolve(schema, fragment) {
    if (fragment[0] !== '/') return undefined;
    for (const part of fragment.slice(1).split('/')) {
      const name = percentDecoded(part);
      if (/~(?![01])/.test(name)) return undefined;
      if ((schema = child(schema, name.replace(/~1/g, '/').replace(/~0/g, '~'))) === undefined) break;
    }
    return schema;
  }

  findReferences() {
    this.places = new Map();
    /* inside is what a value is in: a schema, data, or an object that has a schema for each name */
    const walk = (value, place, resource, uri, inside) => {
      const isList = Array.isArray(value), isSchema = inside === 'schema' && !isList, found = { place, resource, uri, size: 1, hasRef: false };
      if (typeof value !== 'object' || value === null) return found;
      const id = isSchema && typeof value.$id === 'string' ? value.$id.slice(0, fragmentAt(value.$id)) : '';
      if (id || value === this.root) {
        found.resource = value;
        found.uri = resolveUri(uri, id);
        if (encoder.encode(found.uri).length > MAX_URI) this.fail(place + '/$id', 'stands for a URI of more than ' + MAX_URI + ' bytes');
        this.ids.set(found.uri, this.ids.has(found.uri) ? undefined : value);
      }
      this.places.set(value, found);
      const keys = Object.keys(value);
      /* the brackets and the commas, for a member the key and the colon */
      found.size += Math.max(keys.length, 1) + (isList ? 0 : 2 * keys.length);
      for (const key of keys) {
        const within = inside === 'names' ? 'schema' : !isSchema ? inside : isData(key) ? 'data' : isOfNames(key) && isObject(value[key]) ? 'names' : 'schema';
        const inner = walk(value[key], place + '/' + pointerToken(key), found.resource, found.uri, within);
        found.size += inner.size;
        found.hasRef ||= inner.hasRef || (!isList && ['$ref', '$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor'].includes(key));
      }
      return found;
    };
    this.room = 16 * (walk(this.root, '#', this.root, '', 'schema').size + 1000);
  }

  /* The schema that a $ref in a schema leads to */
  target(schema, ref) {
    if (!this.places) this.findReferences();
    const { resource, uri } = this.places.get(schema), at = fragmentAt(ref);
    const from = at === 0 ? resource : this.ids.get(resolveUri(uri, ref.slice(0, at)));
    return from === undefined || !hasFragment(ref) ? from : this.resolve(from, ref.slice(at + 1));
  }

  /* Whether a schema is for Ajv nothing but its $ref */
  isOnlyRef(schema) {
    return isObject(schema) && typeof schema.$ref === 'string' &&
      Object.keys(schema).every((key) => key === '$ref' || (key !== '$comment' && (isAnnotation(key) || ['$defs', 'definitions', '$id', '$schema'].includes(key))));
  }

  refer(node, schema, value, place) {
    const ref = typeof value === 'string' ? value : '#a', passed = [];
    let target = this.target(schema, ref);
    /* a schema that is only another $ref is followed, once for all that lead to it, but as in Ajv not where that is a URI
     * alone. Where they go round the first of them is the end: visit() finds that it refers to itself */
    while (target !== undefined && !this.chains.has(target)) {
      this.chains.set(target, { end: target, length: 0 });
      if (!this.isOnlyRef(target) || !hasFragment(target.$ref)) break;
      if (passed.push(target) === MAX_DEPTH) this.fail(this.places.get(target).place, 'is nested too deep');
      target = this.target(target, target.$ref);
    }
    if (target === undefined) this.fail(place, 'must be a JSON Pointer into this schema, as "#/$defs/name", or the $id of a schema in it');
    let { end, length } = this.chains.get(target);
    while (passed.length) this.chains.set(passed.pop(), { end, length: ++length });
    /* a schema that is a boolean has no place of its own */
    const found = this.places.get(end) ?? { place, size: 1, hasRef: false }, before = this.waiting.length;
    node.any.passed = length;
    /* Ajv makes a function of a schema with a $ref inside: the paths in its errors start again at #. Other schemas are put
     * where the $ref is, and their paths start with it */
    node.any.ref = this.start(end, end === this.root || found.hasRef ? '#' : ref, found.place);
    if (this.waiting.length !== before && (this.room -= found.size) < 0) this.fail(found.place, 'is referred to in too many ways');
  }

  /* The function that tests a string by a pattern */
  pattern(source, place) {
    if (!this.patterns.has(source)) {
      let expression;
      try {
        expression = new RegExp(source, 'u');
      } catch (e) {
        this.fail(place, 'must be a regular expression: ' + e.message);
      }
      /* Under Node.js the automaton of the addon where it has one: no pattern takes longer than the string is long */
      this.patterns.set(source, addon?.pattern(source) ?? ((string) => expression.test(string)));
    }
    return this.patterns.get(source);
  }

  format(node, { pattern, allOf }, name, place) {
    if (typeof name !== 'string') this.fail(place, 'must be a string');
    const string = this.keywords(node, 'string');
    string.formatName = name;
    if (this.knownFormats.has(name)) return;
    if (numberFormats.has(name)) {
      this.keywords(node, 'number').format = numberFormats.get(name);
      return;
    }
    string.format = stringFormat(name);
    /* a name of the application's own, where its pattern says what it means */
    if (string.format !== undefined || pattern !== undefined || (Array.isArray(allOf) && allOf.some((schema) => isObject(schema) && schema.pattern !== undefined))) return;
    this.fail(place, 'is "' + name + '", a format that is not known: name it in the option formats, or give its pattern');
  }

  /* The keywords for one type of value, made when the first of them is met */
  keywords(node, type) {
    return (node[type] ??= KEYWORDS[type]());
  }

  /* The index of a property by its name, whether or not it is in properties */
  slotOf({ properties, propertyIndex }, name) {
    if (!propertyIndex.has(name)) propertyIndex.set(name, properties.push({ name, schema: undefined, isRequired: false }) - 1);
    return propertyIndex.get(name);
  }

  fill(node, schema) {
    const { path, place } = node;
    if (schema === true) return;
    if (schema === false) {
      node.never = true;
      node.onlyType = false;
      return;
    }
    if (!isObject(schema)) this.fail(place, 'must be an object or a boolean');
    let only = 0, validating = 0, hasFormat = false;
    for (const keyword of Object.keys(schema)) {
      const value = schema[keyword], at = path + '/' + keyword, here = place + '/' + pointerToken(keyword);
      validating++;
      switch (keyword) {
        case 'type': {
          const names = typeof value === 'string' ? [value] : Array.isArray(value) && value.length ? value : this.fail(here, 'must be a type name or a non-empty array of them');
          for (const name of names) {
            const bit = TYPE_NAMES.indexOf(name);
            if (bit < 0 || node.types & (1 << bit)) this.fail(here, 'must name each type once, of null, boolean, object, array, number, integer and string');
            node.types |= 1 << bit;
          }
          only = names.length === 1 ? node.types : 0;
          if (node.types & NUMBER_TYPE) node.types |= INTEGER_TYPE;
          node.type = value;
          /* a schema of only a type is checked in a step */
          validating--;
          break;
        }
        case 'nullable':
          if (typeof value !== 'boolean') this.fail(here, 'must be a boolean');
          validating--;
          break;
        case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum': case 'multipleOf':
          if (typeof value !== 'number') this.fail(here, 'must be a number');
          if (keyword === 'multipleOf' && !(value > 0)) this.fail(here, 'must be greater than 0');
          this.keywords(node, 'number')[keyword] = value;
          break;
        case 'minLength': case 'maxLength':
          this.keywords(node, 'string')[keyword] = this.count(value, here);
          break;
        case 'pattern':
          if (typeof value !== 'string') this.fail(here, 'must be a string');
          Object.assign(this.keywords(node, 'string'), { pattern: this.pattern(value, here), source: value });
          break;
        case 'format':
          hasFormat = true;
          this.format(node, schema, value, here);
          break;
        case 'minItems': case 'maxItems': case 'minContains': case 'maxContains':
          this.keywords(node, 'array')[keyword] = this.count(value, here);
          break;
        case 'uniqueItems':
          if (typeof value !== 'boolean') this.fail(here, 'must be a boolean');
          this.keywords(node, 'array').uniqueItems = value;
          break;
        case 'items': case 'contains': case 'unevaluatedItems':
          this.keywords(node, 'array')[keyword] = this.compile(value, at, here);
          if (keyword === 'unevaluatedItems') node.array.evaluatesRest = true;
          /* for Ajv a contains that every item passes looks at none */
          else if (keyword === 'items' || !node.array.contains.onlyType || node.array.contains.types) node.array.evaluatesAll = true;
          break;
        case 'prefixItems':
          this.keywords(node, 'array').prefixItems = this.schemaArray(value, at, here);
          break;
        case 'minProperties': case 'maxProperties':
          this.keywords(node, 'object')[keyword] = this.count(value, here);
          break;
        case 'properties': {
          if (!isObject(value)) this.fail(here, 'must be an object of schemas');
          const object = this.keywords(node, 'object');
          object.described = Object.keys(value).length;
          for (const name of Object.keys(value)) {
            /* Ajv leaves it out of properties: its verdict and this one would differ */
            if (name === '__proto__') this.fail(here, 'names the property "__proto__", which is not supported');
            const property = this.compile(value[name], at + '/' + fragmentToken(name), here + '/' + pointerToken(name));
            object.properties[this.slotOf(object, name)].schema = property;
          }
          break;
        }
        case 'patternProperties':
          if (!isObject(value)) this.fail(here, 'must be an object of schemas');
          this.keywords(node, 'object').patternProperties = Object.keys(value).map((source) => {
            const inner = here + '/' + pointerToken(source);
            return { pattern: this.pattern(source, inner), schema: this.compile(value[source], at + '/' + fragmentToken(source), inner) };
          });
          break;
        case 'required':
          this.keywords(node, 'object');
          break;
        case 'dependentRequired': case 'dependentSchemas':
          if (!isObject(value)) this.fail(here, keyword === 'dependentRequired' ? 'must be an object of arrays of strings' : 'must be an object of schemas');
          this.keywords(node, 'object');
          break;
        case 'additionalProperties': case 'unevaluatedProperties':
          this.keywords(node, 'object')[keyword] = this.compile(value, at, here);
          node.object[keyword === 'unevaluatedProperties' ? 'evaluatesRest' : 'evaluatesAll'] = true;
          break;
        case 'propertyNames':
          this.keywords(node, 'object').propertyNames = this.compile(value, at, here);
          break;
        case 'enum':
          if (!Array.isArray(value) || value.length === 0) this.fail(here, 'must be a non-empty array');
          if (isDeeper(value, MAX_DEPTH + 1)) this.fail(here, 'is nested too deep');
          this.keywords(node, 'any').enum = value;
          break;
        case 'const':
          if (isDeeper(value, MAX_DEPTH)) this.fail(here, 'is nested too deep');
          Object.assign(this.keywords(node, 'any'), { const: value, hasConst: true });
          break;
        case 'allOf': case 'anyOf': case 'oneOf':
          this.keywords(node, 'any')[keyword] = this.schemaArray(value, at, here);
          break;
        case 'not': case 'if': case 'then': case 'else':
          this.keywords(node, 'any')[keyword] = this.compile(value, at, here);
          break;
        case '$ref':
          this.keywords(node, 'any');
          this.refer(node, schema, value, here);
          break;
        case '$defs': case 'definitions':
          if (!isObject(value)) this.fail(here, 'must be an object of schemas');
          for (const name of Object.keys(value)) this.definitions.push({ schema: value[name], place: here + '/' + pointerToken(name) });
          validating--;
          break;
        case '$schema':
          if (place !== '#' || value !== SCHEMA_URI) this.fail(here, 'must be "' + SCHEMA_URI + '", at the root');
          validating--;
          break;
        case '$id':
          if (typeof value !== 'string' || !/^[^#]*#?$/.test(value)) this.fail(here, 'must be a string without #, but for one at the end');
          validating--;
          break;
        default:
          if (!isAnnotation(keyword)) this.fail(place, 'has the keyword "' + keyword + '", which is not supported');
          validating--;
      }
    }
    node.onlyType = validating === 0;
    node.onlyRef = validating === 1 && !node.types && node.any !== undefined && node.any.ref !== undefined;
    const { nullable, required, dependentRequired, dependentSchemas } = schema;
    if (nullable !== undefined) {
      if (!node.types) this.fail(place + '/nullable', 'needs a type beside it');
      if (!nullable && node.types & NULL_TYPE) this.fail(place + '/nullable', 'contradicts the type null');
      if (nullable && !(node.types & NULL_TYPE)) {
        node.types |= NULL_TYPE;
        only = 0;
      }
    }
    if ((only === NUMBER_TYPE && (node.number || hasFormat)) || (only === STRING_TYPE && node.string) || (only === ARRAY_TYPE && node.array) || (only === OBJECT_TYPE && node.object)) node.lateType = only;

    /* names that are looked for come after those of properties */
    const { object } = node;
    if (required !== undefined) {
      object.required = this.names(required, place + '/required').map((name) => this.slotOf(object, name));
      for (const k of object.required) object.properties[k].isRequired = true;
    }
    if (dependentRequired !== undefined) object.dependentRequired = [];
    for (const name of Object.keys(dependentRequired ?? {})) {
      const names = this.names(dependentRequired[name], place + '/dependentRequired/' + pointerToken(name));
      object.dependentRequired.push({ property: name, required: names, deps: names.join(', ') });
    }
    if (dependentSchemas !== undefined) object.dependentSchemas = [];
    for (const name of Object.keys(dependentSchemas ?? {})) {
      const dependent = this.compile(dependentSchemas[name], path + '/dependentSchemas/' + fragmentToken(name), place + '/dependentSchemas/' + pointerToken(name));
      object.dependentSchemas.push({ property: name, schema: dependent });
    }
  }
}

/* Validates a value by a compiled schema, as the addon does: in the order of Ajv, the keywords for any type first, then
 * those for the type of the value. It stops at the first failure, or with all goes on: then fail() returns true, and a
 * value is valid if no failure has been added */
class Validation {
  constructor(length, all, maxErrors = Infinity) {
    /* a step is a value validated, a member or an item passed, or 64 looks */
    this.steps = MIN_STEPS + STEPS_PER_BYTE * length;
    this.looks = 0;
    this.depth = 0;
    /* The limit while collecting failures, false when only the first is needed */
    this.all = all && maxErrors;
    /* only the verdict is wanted: no failure is kept */
    this.quiet = false;
    /* the key or index of the value, with that of what it is in as outer: null for the root */
    this.path = null;
    if (addon) this.member = undefined;
    /* the key that propertyNames looks at */
    this.key = undefined;
    /* whether the last failure was inside what Ajv makes a function of */
    this.inFunction = false;
    /* with all each failure, else the last in first, which each writes over */
    this.failures = [];
    this.first = undefined;
    /* past the steps or the depth: the text fails, whatever passes after, with this as its last failure */
    this.halt = undefined;
  }

  /* In the addon fallback a successful leaf needs no path object. Link its key only for a child or a failure. */
  currentPath() {
    if (addon && this.member !== undefined) {
      this.path = { key: this.member, outer: this.path, text: undefined };
      this.member = undefined;
    }
    return this.path;
  }

  stop(node, keyword) {
    this.halt ??= { path: this.currentPath(), node, keyword };
    return false;
  }

  /* Counts work that is too small for a step: a look is at a character, or a scalar. A name that is looked for, or an item
   * that is counted, takes 4, an array or object that is compared 16 */
  look(count) {
    this.looks += count;
    this.steps -= this.looks >> 6;
    this.looks &= 63;
  }

  /* Whether to go on */
  fail(node, keyword, name = '', limit = 0, limit2 = 0) {
    if (this.halt || this.quiet) return false;
    this.inFunction = false;
    const failure = { path: this.currentPath(), node, keyword, name, limit, limit2, key: this.key };
    if (!this.all) {
      this.first = failure;
      return false;
    }
    this.steps -= FAILURE_STEPS;
    if (this.failures.push(failure) >= this.all) {
      /* the last failure after this, mostly that of the schema the others are in, is the last error */
      this.all = false;
      this.capped = true;
      this.first = undefined;
    }
    return true;
  }

  value(value, node) {
    if (this.halt) return false;
    if (--this.steps <= 0) return this.stop(node, 'maxSteps');
    if (node.onlyType) {
      if (!node.types || (typeOf(value) & node.types) !== 0) return true;
      this.fail(node, 'type');
      return false;
    }
    if (this.depth >= MAX_DEPTH) return this.stop(node, 'maxDepth');
    const before = this.failures.length;
    this.depth++;
    const ok = this.check(value, node);
    this.depth--;
    if (!ok && node.isFunction) this.inFunction = true;
    return this.steps > 0 ? ok && this.failures.length === before : this.stop(node, 'maxSteps');
  }

  /* Whether the value passes, without keeping why it does not */
  passes(value, node) {
    const { all, quiet } = this;
    this.all = false;
    this.quiet = true;
    const ok = this.value(value, node);
    this.all = all;
    this.quiet = quiet;
    return ok;
  }

  /* The same for a schema whose failures come before one of the keyword it is in: only with all they are kept */
  branch(value, node) {
    return this.all ? this.value(value, node) : this.passes(value, node);
  }

  /* Leaves the first so many failures: the others were of schemas that need not hold */
  forget(count) {
    if (this.failures.length === count) return;
    this.steps += (FAILURE_STEPS - 1) * (this.failures.length - count);
    this.failures.length = count;
    if (this.capped) this.first = undefined;
  }

  /* the value of the member or item of a container, by its schema */
  inner(container, key, node) {
    const value = container[key];
    /* most need no more than their type, and no path where it is right */
    if (node.onlyType && this.steps > 1 && !this.halt && (!node.types || (typeOf(value) & node.types) !== 0)) {
      this.steps--;
      return true;
    }
    const outer = addon ? this.currentPath() : this.path;
    /* Keep the eager path on Bun, where deferring it increases allocator traffic. */
    if (addon) this.member = key;
    else this.path = { key, outer, text: undefined };
    const ok = this.value(value, node);
    if (addon) this.member = undefined;
    this.path = outer;
    return ok;
  }

  check(value, node) {
    if (node.never) return this.fail(node, 'false schema');
    if (node.types && !(typeOf(value) & node.types)) return !this.quiet && this.wrongType(value, node);
    return (!node.any || this.ofAnyType(value, node)) && this.ofItsType(value, node);
  }

  /* Ajv checks the type first, but where a schema has one type and keywords for it: there it is checked with those
   * keywords, after the keywords for any type and for the types before it in the order number, string, array, object */
  wrongType(value, node) {
    const order = (type) => (type & NUMBER_TYPE ? 1 : type & STRING_TYPE ? 2 : type & ARRAY_TYPE ? 3 : type & OBJECT_TYPE ? 4 : 5);
    if (!node.lateType && !this.fail(node, 'type')) return false;
    if (node.any && !this.ofAnyType(value, node)) return false;
    const first = node.lateType !== 0 && order(node.lateType) < order(typeOf(value));
    if (first && !this.fail(node, 'type')) return false;
    return this.ofItsType(value, node) && (!node.lateType || first || this.fail(node, 'type'));
  }

  ofItsType(value, node) {
    switch (typeof value) {
      case 'number': return !node.number || this.number(value, node);
      case 'string': return !node.string || this.string(value, node);
      case 'object':
        if (value === null) return true;
        if (Array.isArray(value)) return !node.array || this.array(value, node);
        return !node.object || this.object(value, node);
      default: return true;
    }
  }

  ofAnyType(value, node) {
    const { any } = node;
    if (any.ref) {
      const { key } = this;
      /* a property name is not known in a function */
      if (any.ref.isFunction) this.key = undefined;
      const ok = this.value(value, any.ref);
      this.key = key;
      if (!ok && !this.all) return false;
    }
    if (any.hasConst && !this.equal(value, any.const) && !this.fail(node, 'const')) return false;
    if (any.enum) {
      this.look(any.enum.length);
      /* what is no array or object equals only itself */
      const isIn = typeof value === 'object' && value !== null ? any.enum.some((k) => this.equal(value, k)) : any.enum.includes(value);
      if (!isIn && !this.fail(node, 'enum')) return false;
    }
    if (any.not && this.passes(value, any.not) && !this.fail(node, 'not')) return false;
    if (any.anyOf.length) {
      const before = this.failures.length;
      let matched = false;
      for (let k = 0; k < any.anyOf.length && !matched; k++) matched = this.branch(value, any.anyOf[k]);
      if (matched) this.forget(before);
      else if (!this.fail(node, 'anyOf')) return false;
    }
    if (any.oneOf.length) {
      const before = this.failures.length, passing = [];
      for (let k = 0; k < any.oneOf.length && passing.length < 2; k++) {
        if (this.branch(value, any.oneOf[k])) passing.push(k);
      }
      if (passing.length === 1) this.forget(before);
      else if (!this.fail(node, 'oneOf', passing.length ? passing : null)) return false;
    }
    for (const schema of any.allOf) {
      if (!this.value(value, schema) && !this.all) return false;
    }
    if (any.if) {
      const name = this.passes(value, any.if) ? 'then' : 'else';
      /* of one error only, Ajv gives that of the branch, but where it was inside a function that of the if */
      if (any[name] && !this.value(value, any[name]) && ((!this.all && !this.inFunction) || !this.fail(node, 'if', name))) return false;
    }
    return true;
  }

  number(value, node) {
    const { maximum, minimum, exclusiveMaximum, exclusiveMinimum, multipleOf, format } = node.number;
    /* Ajv applies them to finite numbers only */
    if (!Number.isFinite(value)) return true;
    if (value > maximum && !this.fail(node, 'maximum', '<=', maximum)) return false;
    if (value < minimum && !this.fail(node, 'minimum', '>=', minimum)) return false;
    if (value >= exclusiveMaximum && !this.fail(node, 'exclusiveMaximum', '<', exclusiveMaximum)) return false;
    if (value <= exclusiveMinimum && !this.fail(node, 'exclusiveMinimum', '>', exclusiveMinimum)) return false;
    if (multipleOf) {
      const q = value / multipleOf;
      if (!(Number.isFinite(q) && q === Math.trunc(q) && Math.abs(q) < 1e21) && !this.fail(node, 'multipleOf', '', multipleOf)) return false;
    }
    return !format || format(value) || this.fail(node, 'format');
  }

  string(value, node) {
    const { minLength, maxLength, pattern, format } = node.string;
    if (minLength || maxLength !== Infinity) {
      const length = codePoints(value);
      this.look(length);
      if (length > maxLength && !this.fail(node, 'maxLength', '', maxLength)) return false;
      if (length < minLength && !this.fail(node, 'minLength', '', minLength)) return false;
    }
    if (pattern && !this.matches(pattern, value) && !this.fail(node, 'pattern')) return false;
    return !format || this.matches(format, value) || this.fail(node, 'format');
  }

  matches(pattern, string) {
    this.look(string.length + 1);
    return pattern(string);
  }

  /* Equality of a value and one in a schema, as Ajv's. The keys of the latter are gone through, as a value may have any
   * number of them */
  equal(value, constant) {
    if (value === constant) return true;
    if (typeof value !== 'object' || typeof constant !== 'object' || value === null || constant === null || Array.isArray(value) !== Array.isArray(constant)) return false;
    if (Array.isArray(value)) {
      if (value.length !== constant.length) return false;
      this.look(16 + value.length);
      return value.every((item, k) => this.equal(item, constant[k]));
    }
    const keys = Object.keys(constant);
    this.look(16 + keys.length);
    if (!keys.every((key) => own.call(value, key) && this.equal(value[key], constant[key]))) return false;
    const count = Object.keys(value).length;
    this.look(count);
    return count === keys.length;
  }

  array(value, node) {
    const { minItems, maxItems, prefixItems, items, contains, uniqueItems, unevaluatedItems } = node.array;
    const prefix = prefixItems.length, few = value.length < minItems;
    if (value.length > maxItems && !this.fail(node, 'maxItems', '', maxItems)) return false;
    if (few && this.all) this.fail(node, 'minItems', '', minItems);
    let ok = true;
    for (let k = 0; ok && k < value.length; k++) {
      const schema = k < prefix ? prefixItems[k] : items;
      if (!schema) {
        this.steps--;
      } else if (schema.never && prefix && k >= prefix) {
        ok = this.fail(node, 'items', '', prefix);
        break;
      } else {
        ok = this.inner(value, k, schema) || this.all;
      }
    }
    /* the addon knows how many items there are when it has gone through them: a step too many is one for both */
    if (!ok && (minItems || maxItems !== Infinity)) this.look(4 * value.length);
    if (few && !this.all) return this.fail(node, 'minItems', '', minItems);
    if (!ok) return false;
    if (contains && !this.contains(value, node)) return false;
    if (uniqueItems && !this.unique(value, node)) return false;
    return !unevaluatedItems || this.unevaluatedItems(value, node);
  }

  contains(value, node) {
    const { contains, minContains, maxContains } = node.array, before = this.failures.length;
    let found = 0;
    for (let k = 0; k < value.length; k++) {
      if (this.inner(value, k, contains)) found++;
      if (found > maxContains || (found >= minContains && maxContains === Infinity)) break;
    }
    if (found < minContains || found > maxContains) return this.fail(node, 'contains', '', minContains, maxContains);
    this.forget(before);
    return true;
  }

  /* uniqueItems. Of two items that are equal Ajv names those it finds first from the end: the last one and the nearest
   * before it, or where the items have types, none of them array or object, the last that has an equal one after it, and
   * that one */
  unique(value, node) {
    const { itemTypes } = node.array, scalars = new Map(), containers = new Map();
    let lower = -1, upper = -1;
    for (let k = 0; k < value.length; k++) {
      const item = value[k], isContainer = typeof item === 'object' && item !== null;
      if (itemTypes && !(typeOf(item) & itemTypes)) continue;
      if (--this.steps <= 0) return this.stop(node, 'maxSteps');
      const seen = isContainer ? containers : scalars, key = isContainer ? this.canonical(item, node) : item;
      if (this.halt) return false;
      const before = seen.get(key);
      if (before !== undefined && (!itemTypes || before > lower)) {
        lower = before;
        upper = k;
      }
      seen.set(key, k);
    }
    return upper < 0 || this.fail(node, 'uniqueItems', '', itemTypes ? lower : upper, itemTypes ? upper : lower);
  }

  /* A string that is the same for values that are equal */
  canonical(value, node) {
    this.steps--;
    if (typeof value === 'string') {
      this.look(value.length);
      return JSON.stringify(value);
    }
    if (typeof value !== 'object' || value === null) return String(value);
    if (this.halt || this.steps <= 0 || this.depth >= MAX_DEPTH) {
      this.stop(node, this.steps <= 0 ? 'maxSteps' : 'maxDepth');
      return '';
    }
    this.depth++;
    /* put together with +, which copies nothing: join() would copy what is inside once for each level */
    let text = Array.isArray(value) ? '[' : '{';
    if (Array.isArray(value)) for (const item of value) text += this.canonical(item, node) + ',';
    else for (const key of Object.keys(value).sort()) text += JSON.stringify(key) + ':' + this.canonical(value[key], node) + ',';
    this.depth--;
    return text + ']';
  }

  object(value, node) {
    const { object } = node, { properties, patternProperties, additionalProperties, propertyNames, maxProperties, minProperties } = object;
    const refusesOthers = this.quiet && additionalProperties !== undefined && additionalProperties.never && patternProperties.length === 0;
    const keys = Object.keys(value), additional = [];
    const complete = isComplete(keys, properties);
    if (additionalProperties && !complete) object.propertyIndex ??= new Map(properties.map(({ name }, k) => [name, k]));
    /* Where each key is looked up, the members that are required and those with a schema are counted: when all are there,
     * none is asked for by its name */
    let required = 0, described = 0;
    this.look(object.looks);
    if (complete) this.steps -= object.memberSteps;
    else for (const key of keys) {
      this.steps -= 1 + (key.length >> 6);
      if (!additionalProperties) continue;
      const k = object.propertyIndex.get(key);
      if (k !== undefined) {
        const property = properties[k];
        if (property.isRequired) required++;
        /* a name that is only looked for is not in properties: another member all the same */
        if (property.schema) {
          described++;
          continue;
        }
      }
      if (refusesOthers) return false;
      additional.push(key);
    }
    if (keys.length > maxProperties && !this.fail(node, 'maxProperties', '', maxProperties)) return false;
    if (keys.length < minProperties && !this.fail(node, 'minProperties', '', minProperties)) return false;
    if (!complete && required < object.required.length) for (const k of object.required) {
      if (!own.call(value, properties[k].name) && !this.fail(node, 'required', properties[k].name)) return false;
    }
    if (propertyNames) {
      const outer = this.key;
      for (const key of keys) {
        this.key = key;
        const ok = this.branch(key, propertyNames);
        this.key = outer;
        if (!ok && !this.fail(node, 'propertyNames', key)) return false;
      }
    }
    for (const key of additional) {
      if (patternProperties.length && this.inPatterns(key, patternProperties)) continue;
      if (additionalProperties.never) {
        if (!this.fail(node, 'additionalProperties', key)) return false;
      } else if (!this.inner(value, key, additionalProperties) && !this.all) {
        return false;
      }
    }
    const hasAll = complete || described === object.described;
    for (const { name, schema } of properties) {
      if (schema && (hasAll || own.call(value, name)) && !this.inner(value, name, schema) && !this.all) return false;
    }
    return !object.hasMore || this.moreOfMembers(value, node, keys);
  }

  /* apart from object(), which makes no closure then */
  inPatterns(key, patternProperties) {
    for (let k = 0; k < patternProperties.length; k++) if (this.matches(patternProperties[k].pattern, key)) return true;
    return false;
  }

  moreOfMembers(value, node, keys) {
    const { patternProperties, dependentRequired, dependentSchemas, unevaluatedProperties } = node.object;
    for (const { pattern, schema } of patternProperties) {
      for (const key of keys) {
        if (this.matches(pattern, key) && !this.inner(value, key, schema) && !this.all) return false;
      }
    }
    for (const dependent of dependentRequired) {
      if (!own.call(value, dependent.property)) continue;
      for (const name of dependent.required) {
        if (!own.call(value, name) && !this.fail(node, 'dependentRequired', { name, dependent })) return false;
      }
    }
    for (const { property, schema } of dependentSchemas) {
      if (own.call(value, property) && !this.value(value, schema) && !this.all) return false;
    }
    return !unevaluatedProperties || this.unevaluatedProperties(value, node, keys);
  }

  /* Adds to evaluated, { by, all, members, items, count }, what the keywords of node, and of those it applies to the same
   * value, look at in a value that passed them. by is the schema that asks: its own unevaluatedProperties or
   * unevaluatedItems does not count; count is how many members the value has. As Ajv has it: the schema of an if counts
   * even where it does not hold, and contains looks at all items */
  evaluate(value, node, evaluated) {
    if (evaluated.all || this.halt || node.never) return;
    if (--this.steps <= 0) {
      this.stop(node, 'maxSteps');
      return;
    }
    const { any, array, object } = node;
    if (Array.isArray(value)) {
      if (array) {
        evaluated.all = array.evaluatesAll || (array.evaluatesRest && node !== evaluated.by);
        evaluated.items = Math.max(evaluated.items, array.prefixItems.length);
      }
    } else if (object && typeof value === 'object' && value !== null) {
      this.look(object.looks + 4 * evaluated.count);
      evaluated.all = object.evaluatesAll || (object.evaluatesRest && node !== evaluated.by);
      for (const { name, schema } of object.properties) {
        if (schema) evaluated.members.add(name);
      }
      for (const key of object.patternProperties.length ? Object.keys(value) : []) {
        if (this.inPatterns(key, object.patternProperties)) evaluated.members.add(key);
      }
      for (const { property, schema } of object.dependentSchemas) {
        if (own.call(value, property)) this.evaluate(value, schema, evaluated);
      }
    }
    if (!any) return;
    if (any.ref) this.evaluate(value, any.ref, evaluated);
    for (const schema of any.allOf) this.evaluate(value, schema, evaluated);
    for (const schema of [...any.anyOf, ...any.oneOf]) {
      if (this.passes(value, schema)) this.evaluate(value, schema, evaluated);
    }
    if (any.if) {
      this.evaluate(value, any.if, evaluated);
      const schema = this.passes(value, any.if) ? any.then : any.else;
      if (schema) this.evaluate(value, schema, evaluated);
    }
  }

  unevaluatedProperties(value, node, keys) {
    const { unevaluatedProperties } = node.object, evaluated = { by: node, all: false, members: new Set(), items: 0, count: keys.length };
    this.evaluate(value, node, evaluated);
    for (const key of evaluated.all ? [] : keys) {
      if (evaluated.members.has(key)) continue;
      if (unevaluatedProperties.never) {
        if (!this.fail(node, 'unevaluatedProperties', key)) return false;
      } else if (!this.inner(value, key, unevaluatedProperties) && !this.all) {
        return false;
      }
    }
    return true;
  }

  unevaluatedItems(value, node) {
    const { unevaluatedItems } = node.array, evaluated = { by: node, all: false, members: new Set(), items: 0, count: 0 };
    this.evaluate(value, node, evaluated);
    for (let k = evaluated.items; !evaluated.all && k < value.length; k++) {
      if (unevaluatedItems.never) return this.fail(node, 'unevaluatedItems', '', k);
      if (!this.inner(value, k, unevaluatedItems) && !this.all) return false;
    }
    return true;
  }
}

const MAX_DEPTH_MESSAGE = 'must NOT be nested deeper than ' + MAX_DEPTH + ' validated values';
/* a value of the schema, for an error that the application may write to */
const clone = (value) => JSON.parse(JSON.stringify(value));

/* The JSON Pointer of a value, kept with the path: there may be as many errors as bytes in a text, all of them deep */
const pointerOf = (path) => (path === null ? '' : (path.text ??= pointerOf(path.outer) + '/' + pointerToken(String(path.key))));

/* A failure as Ajv reports one: { instancePath, schemaPath, keyword, params, message }. clones has the values of the
 * schema that the errors of one validation share, by the value */
function errorOf({ path, node, keyword, name, limit, limit2, key }, clones) {
  const shared = (value) => {
    if (typeof value === 'object' && value !== null && !clones.has(value)) clones.set(value, clone(value));
    return clones.get(value) ?? value;
  };
  let params = {}, message;
  switch (keyword) {
    case 'type': params.type = shared(node.type); message = 'must be ' + node.type; break;
    case 'required': params.missingProperty = name; message = "must have required property '" + name + "'"; break;
    case 'dependentRequired': {
      const { property, required, deps } = name.dependent;
      params = { property, missingProperty: name.name, depsCount: required.length, deps };
      message = 'must have ' + (required.length === 1 ? 'property ' : 'properties ') + deps + ' when property ' + property + ' is present';
      break;
    }
    case 'additionalProperties': params.additionalProperty = name; message = 'must NOT have additional properties'; break;
    case 'unevaluatedProperties': params.unevaluatedProperty = name; message = 'must NOT have unevaluated properties'; break;
    case 'propertyNames': params.propertyName = name; message = 'property name must be valid'; break;
    case 'maximum': case 'minimum': case 'exclusiveMaximum': case 'exclusiveMinimum':
      params.comparison = name;
      params.limit = limit;
      message = 'must be ' + name + ' ' + limit;
      break;
    case 'multipleOf': params.multipleOf = limit; message = 'must be multiple of ' + limit; break;
    case 'maxLength': case 'minLength': case 'maxItems': case 'minItems': case 'maxProperties': case 'minProperties': case 'items': case 'unevaluatedItems':
      params.limit = limit;
      message = (keyword.startsWith('min') ? 'must NOT have fewer than ' : 'must NOT have more than ') + limit +
        (keyword.endsWith('Length') ? ' characters' : keyword.endsWith('Properties') ? ' properties' : ' items');
      break;
    case 'contains':
      params.minContains = limit;
      if (limit2 !== Infinity) params.maxContains = limit2;
      message = 'must contain at least ' + limit + (limit2 === Infinity ? '' : ' and no more than ' + limit2) + ' valid item(s)';
      break;
    case 'uniqueItems': params = { i: limit, j: limit2 }; message = 'must NOT have duplicate items (items ## ' + limit2 + ' and ' + limit + ' are identical)'; break;
    case 'pattern': params.pattern = node.string.source; message = 'must match pattern "' + node.string.source + '"'; break;
    case 'format': params.format = node.string.formatName; message = 'must match format "' + node.string.formatName + '"'; break;
    case 'enum': params.allowedValues = shared(node.any.enum); message = 'must be equal to one of the allowed values'; break;
    case 'const': params.allowedValue = shared(node.any.const); message = 'must be equal to constant'; break;
    case 'anyOf': message = 'must match a schema in anyOf'; break;
    case 'oneOf': params.passingSchemas = name; message = 'must match exactly one schema in oneOf'; break;
    case 'not': message = 'must NOT be valid'; break;
    case 'if': params.failingKeyword = name; message = 'must match "' + name + '" schema'; break;
    case 'false schema': message = 'boolean schema is false'; break;
    case 'maxDepth': message = MAX_DEPTH_MESSAGE; break;
    default: message = 'must NOT take more steps to validate than its length allows';
  }
  const error = { instancePath: pointerOf(path), schemaPath: node.path + '/' + keyword, keyword, params, message };
  if (key !== undefined) error.propertyName = key;
  return error;
}

/* json.compile under Node.js: the validator of the addon, whose parse() needs the memory for arrays of numbers */
function compileNative(schema, options) {
  const validate = addon.compile(schema, options), native = validate.parse;
  validate.parse = function parse(input) {
    const value = native(input, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf);
    return value === memory ? JSON.parse(typeof input === 'string' ? input : textOf(input)) : value;
  };
  return validate;
}

/* The formats that the option of json.compile() names, { name: true } */
function knownFormats(formats) {
  const names = typeof formats === 'object' && formats !== null ? Object.keys(formats) : [];
  for (const name of names) {
    if (formats[name] !== true) throw new TypeError('In the option formats each name is true: a format that is known, and not checked.');
  }
  return new Set(names);
}

/* A schema compiled by this file: its root, and whether all the errors are wanted */
function compiledOf(schema, options) {
  if ((typeof schema !== 'object' || schema === null) && typeof schema !== 'boolean') throw new TypeError('A schema is an object or a boolean.');
  options ??= {};
  if (typeof options !== 'object' && typeof options !== 'function') throw new TypeError('The options of json.compile() are an object.');
  const all = Boolean(options.allErrors), formats = knownFormats(options.formats);
  const { maxErrors = 1000 } = options;
  if (typeof maxErrors !== 'number' || !(maxErrors >= 1) || (!Number.isInteger(maxErrors) && maxErrors !== Infinity)) throw new RangeError('The option maxErrors is a whole number from 1 on, or Infinity.');
  const text = JSON.stringify(schema);
  if (text === undefined) throw new TypeError('A schema is an object or a boolean.');
  return { root: new Compiler(JSON.parse(text), formats).run(), all, maxErrors };
}

/* The errors of a value whose text has length bytes, null when the schema takes it */
function errorsIn(value, { root, all, maxErrors }, length) {
  const validation = new Validation(length, all, maxErrors);
  if (validation.value(value, root) && !validation.halt) return null;
  const failures = all ? validation.failures : validation.halt ? [] : [validation.first];
  if (all && validation.capped && validation.first !== undefined) failures.push(validation.first);
  if (validation.halt) failures.push(validation.halt);
  const clones = new Map();
  return failures.map((failure) => errorOf(failure, clones));
}

/* How long the text of a value would be, 0 for one that has none, as it goes round in a circle */
function lengthOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

const syntaxErrors = () => [{ instancePath: '', schemaPath: '', keyword: 'json', params: {}, message: 'must be JSON' }];

/* json.compile(schema, options): the schema compiled, into a function that validates JSON texts by it. The function
 * returns true when the text is JSON that the schema takes; else false, with the reason in its errors. Its parse()
 * returns the value of the text, or undefined */
function compile(schema, options) {
  const compiled = compiledOf(schema, options);
  const parse = (input) => {
    const text = textOf(input);
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      validate.errors = syntaxErrors();
      return undefined;
    }
    validate.errors = errorsIn(value, compiled, typeof input === 'string' ? Buffer.byteLength(text) : input.byteLength);
    if (validate.errors) return undefined;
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
   * in a value, of a text of length bytes, undefined where that is not known */
  validatorOf(schema, options) {
    const native = addon && addon.compile(schema, options);
    let compiled = native ? undefined : compiledOf(schema, options);
    /* as they are now, until they are compiled here too */
    let text = native && JSON.stringify([schema, options]);
    /* which JSON would make null of where it is Infinity */
    const maxErrors = options?.maxErrors;
    return {
      inKept(number) {
        const valid = native.parse(number);
        return valid ? null : valid === undefined ? undefined : native.errors;
      },
      inValue(value, length) {
        if (value === undefined) return syntaxErrors();
        if (compiled === undefined) {
          const [copy, copied] = JSON.parse(text);
          compiled = compiledOf(copy, typeof copied === 'object' && copied !== null ? { ...copied, maxErrors } : copied);
          text = undefined;
        }
        const errors = errorsIn(value, compiled, length ?? 0);
        if (length !== undefined || errors?.at(-1).keyword !== 'maxSteps') return errors;
        return errorsIn(value, compiled, lengthOf(value));
      },
    };
  },
};
Object.defineProperty(module.exports, 'internal', { value: internal });
