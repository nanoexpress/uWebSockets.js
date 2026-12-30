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

/* Rows out of the bytes of the server. A type is read from its text, or from its binary form where that is cheaper and
 * the query asked for it (isBinary()). What a type becomes is what it becomes in Bun */

/* An element type for each array type */
const ELEMENTS = new Map([[1000, 16], [1001, 17], [1002, 18], [1003, 19], [1016, 20], [1005, 21], [1006, 22], [1007, 23],
  [1008, 24], [1009, 25], [1028, 26], [1010, 27], [1011, 28], [1012, 29], [1013, 30], [199, 114], [143, 142], [1017, 600],
  [1018, 601], [1019, 602], [1020, 603], [1027, 604], [629, 628], [651, 650], [1021, 700], [1022, 701], [719, 718],
  [775, 774], [791, 790], [1040, 829], [1041, 869], [1034, 1033], [1014, 1042], [1015, 1043], [1182, 1082], [1183, 1083],
  [1115, 1114], [1185, 1184], [1187, 1186], [12052, 1248], [10052, 1248], [1270, 1266], [1561, 1560], [1563, 1562],
  [1231, 1700], [2201, 1790], [2207, 2202], [2208, 2203], [2209, 2204], [2210, 2205], [2211, 2206], [1263, 2275],
  [2951, 2950], [2949, 2970], [3221, 3220], [3643, 3614], [3645, 3615], [3644, 3642], [3735, 3734], [3770, 3769],
  [3807, 3802], [3905, 3904], [3907, 3906], [3909, 3908], [3911, 3910], [3913, 3912], [3927, 3926], [4073, 4072],
  [4090, 4089], [4097, 4096], [4192, 4191], [6150, 4451], [6151, 4532], [6152, 4533], [6153, 4534], [6155, 4535],
  [6157, 4536], [5039, 5038], [271, 5069]]);
const TYPE = {
  bool: 16, bytea: 17, int8: 20, int2: 21, int4: 23, oid: 26, xid: 28, cid: 29, json: 114, float4: 700, float8: 701,
  date: 1082, time: 1083, timestamp: 1114, timestamptz: 1184, timetz: 1266, numeric: 1700, jsonb: 3802,
};
const BOX_ARRAY = 1020;
/* Where a statement asks for the binary form, and what it asks for with raw() */
const BINARY = new Set([TYPE.bool, TYPE.int4, TYPE.float4, TYPE.float8, TYPE.timestamp, TYPE.timestamptz, TYPE.bytea,
  1007, 1021, 1005, 1022]);
const BINARY_RAW = new Set([TYPE.bool, TYPE.int4, TYPE.float4, TYPE.float8, TYPE.timestamp, TYPE.timestamptz, TYPE.bytea,
  1007, 1021, TYPE.numeric, TYPE.time]);
function isBinary(type, raw, bigint) {
  return (raw ? BINARY_RAW : BINARY).has(type) || (type === TYPE.int8 && bigint && !raw);
}

/* A value that this file cannot read. The connection goes on: only the query fails (connection.js) */
class Undecodable {
  constructor(code) {
    this.code = code;
  }
}

/* The bytes that the readers below take their values from: those of one read of the socket, or one whole message */
let bytes, view, limit = 0;
/* A part of them as a string of one character a byte, which short ASCII strings are cut out of */
const WINDOW = 1 << 15;
let chars = '', charsStart = 0, charsEnd = 0;
function readFrom(buffer, dataView, end) {
  bytes = buffer;
  view = dataView;
  limit = end;
  chars = '';
  charsStart = charsEnd = 0;
}

function cut(p, e) {
  if (p < charsStart || e > charsEnd) {
    charsStart = p;
    charsEnd = Math.min(limit, p + WINDOW);
    chars = bytes.latin1Slice(charsStart, charsEnd);
  }
  return chars.slice(p - charsStart, e - charsStart);
}

/* V8 copies a slice shorter than 13 characters. A longer one would keep the whole window alive */
const COPIED = 13;
function string(p, e) {
  if (e - p >= COPIED) return bytes.utf8Slice(p, e);
  for (let i = p; i < e; i++) {
    if (bytes[i] > 127) return bytes.utf8Slice(p, e);
  }
  return cut(p, e);
}
/* of a type whose text is ASCII */
function ascii(p, e) {
  return e - p >= COPIED ? bytes.latin1Slice(p, e) : cut(p, e);
}

function int(p, e) {
  const negative = bytes[p] === 45;
  let i = negative ? p + 1 : p, value = 0;
  if (i === e || e - i > 10) throw new Undecodable('INVALID_CHARACTER');
  for (; i < e; i++) {
    const digit = bytes[i] - 48;
    if (digit < 0 || digit > 9) throw new Undecodable('INVALID_CHARACTER');
    value = value * 10 + digit;
  }
  return negative ? -value : value;
}
function number(text) {
  const value = Number(text);
  if (value !== value && text !== 'NaN') throw new Undecodable('INVALID_CHARACTER');
  return value;
}

/* The same of a float. As a whole number and as a power of ten, up to 15 digits are exact, so that their quotient is
 * rounded once, as Number() does it. It gets the longer ones, those with an exponent, and what is no number */
function decimal(p, e) {
  const negative = bytes[p] === 45;
  const start = negative ? p + 1 : p;
  /* longer, or with an exponent of two digits */
  if (e - start > 15 || e - start < 1 || bytes[e - 4] === 101) return number(ascii(p, e));
  let value = 0, scale = 0;
  for (let i = start; i < e; i++) {
    const digit = bytes[i] - 48;
    if (digit >= 0 && digit <= 9) {
      value = value * 10 + digit;
      scale *= 10;
    } else if (digit === -2 && scale === 0 && e - start > 1) scale = 1;
    else return number(ascii(p, e));
  }
  if (scale !== 0) value /= scale;
  return negative ? -value : value;
}

/* Its own memory, not a view of the bytes of the socket, but for a value that is most of a message */
function buffer(p, e) {
  if (limit === bytes.length && (e - p) * 2 > limit && limit > 65536) return bytes.subarray(p, e);
  const copy = Buffer.allocUnsafe(e - p);
  if (e - p > 48) bytes.copy(copy, 0, p, e);
  else for (let i = p; i < e; i++) copy[i - p] = bytes[i];
  return copy;
}
function bytea(text) {
  if (!text.startsWith('\\x')) throw new Undecodable('UNSUPPORTED_BYTEA_FORMAT');
  const value = Buffer.from(text.slice(2), 'hex');
  if (value.length * 2 !== text.length - 2) throw new Undecodable('INVALID_BYTE_SEQUENCE');
  return value;
}
/* The same without a string in between, for the short ones */
function shortBytea(p, e) {
  if (e - p > 66 || e - p < 2 || (e - p) % 2 !== 0 || bytes[p] !== 92 || bytes[p + 1] !== 120) return bytea(bytes.latin1Slice(p, e));
  const value = Buffer.allocUnsafe((e - p) / 2 - 1);
  for (let i = 0, at = p + 2; i < value.length; i++, at += 2) {
    const high = nibble(bytes[at]), low = nibble(bytes[at + 1]);
    if (high < 0 || low < 0) throw new Undecodable('INVALID_BYTE_SEQUENCE');
    value[i] = high << 4 | low;
  }
  return value;
}
function nibble(c) {
  return c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
}

/* Microseconds since 2000, as milliseconds since 1970 rounded down. A double cannot hold all of the 64 bits */
function timestamp(p) {
  const high = view.getInt32(p), low = view.getUint32(p + 4);
  if (high === 0x7fffffff && low === 0xffffffff) return Infinity;
  if (high === -0x80000000 && low === 0) return -Infinity;
  /* 2^32 is 4294967 * 1000 + 296 */
  return new Date(high * 4294967 + Math.floor((high * 296 + low) / 1000) + 946684800000);
}

function digits(text, start, end) {
  let value = start < end ? 0 : NaN;
  for (let i = start; i < end; i++) {
    const digit = text.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return NaN;
    value = value * 10 + digit;
  }
  return value;
}
/* Two digits at `p` as a number, NaN where they are none */
function pair(p) {
  const tens = bytes[p] - 48, ones = bytes[p + 1] - 48;
  return tens >= 0 && tens <= 9 && ones >= 0 && ones <= 9 ? tens * 10 + ones : NaN;
}
/* What dateTime() makes of the bytes, for nearly all that a server sends: a year of four digits, and a zone, if any, of
 * hours, minutes and seconds. Undefined for the rest */
function commonDateTime(p, e) {
  let year = pair(p) * 100 + pair(p + 2), month = pair(p + 5);
  const day = pair(p + 8);
  if (e - p < 10 || bytes[p + 4] !== 45 || bytes[p + 7] !== 45 || !(month >= 1 && month <= 12)) return undefined;
  let time = 0, at = p + 10;
  if (at < e) {
    if (e - at < 9 || bytes[at] !== 32 || bytes[at + 3] !== 58 || bytes[at + 6] !== 58) return undefined;
    time = pair(at + 1) * 3600000 + pair(at + 4) * 60000 + pair(at + 7) * 1000;
    if (time >= 86400000) return undefined;
    at += 9;
    if (at < e && bytes[at] === 46) {
      const start = ++at;
      for (let unit = 100; at < e && bytes[at] >= 48 && bytes[at] <= 57; at++, unit = Math.floor(unit / 10)) time += (bytes[at] - 48) * unit;
      if (at === start || at - start > 6) return undefined;
    }
    if (at < e) {
      const direction = bytes[at] === 45 ? 1 : bytes[at] === 43 ? -1 : 0;
      const hours = pair(at + 1);
      if (direction === 0 || !(hours >= 0)) return undefined;
      let offset = hours * 3600000;
      if (e - at === 6 || e - at === 9) {
        const minutes = pair(at + 4), seconds = e - at === 9 ? pair(at + 7) : 0;
        if (bytes[at + 3] !== 58 || !(minutes >= 0 && minutes <= 59) || !(seconds >= 0 && seconds <= 59)
          || (e - at === 9 && bytes[at + 6] !== 58)) return undefined;
        offset += minutes * 60000 + seconds * 1000;
      } else if (e - at !== 3) return undefined;
      time += direction * offset;
    }
  }
  /* the days since 1970, of years that begin in March: then the day that comes every four years is the last one */
  if (month <= 2) {
    year--;
    month += 12;
  }
  const days = year * 365 + Math.floor(year / 4) - Math.floor(year / 100) + Math.floor(year / 400)
    + Math.floor((153 * (month - 3) + 2) / 5) + day - 719469;
  time += days * 86400000;
  return time === time ? new Date(time) : undefined;
}
/* The ISO output of the server, `1999-01-08 04:05:06.789+01:30`: a date alone, and a time without a zone, in UTC. What
 * another DateStyle prints is an Invalid Date */
function dateTime(text) {
  if (text === 'infinity') return Infinity;
  if (text === '-infinity') return -Infinity;
  return new Date(milliseconds(text));
}
function milliseconds(text) {
  let end = text.length;
  const isBC = text.endsWith(' BC');
  if (isBC) end -= 3;
  const dash = text.indexOf('-');
  if (dash < 4 || dash > 7 || text.charCodeAt(dash + 3) !== 45) return NaN;
  const year = digits(text, 0, dash);
  const month = digits(text, dash + 1, dash + 3), day = digits(text, dash + 4, dash + 6);
  let at = dash + 6, hour = 0, minute = 0, second = 0, fraction = 0;
  if (at > end) return NaN;
  if (at < end) {
    if (end < at + 9 || text[at] !== ' ' || text[at + 3] !== ':' || text[at + 6] !== ':') return NaN;
    hour = digits(text, at + 1, at + 3);
    minute = digits(text, at + 4, at + 6);
    second = digits(text, at + 7, at + 9);
    at += 9;
    if (at < end && text[at] === '.') {
      const start = ++at;
      while (at < end && text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57) at++;
      if (at === start || at - start > 6) return NaN;
      fraction = Math.floor(Number(text.slice(start, at).padEnd(6, '0')) / 1000);
    }
  }
  let offset = 0;
  if (at < end) {
    const zone = /^([+-])(\d\d)(?::([0-5]\d)(?::([0-5]\d))?)?$/.exec(text.slice(at, end));
    if (zone === null) return NaN;
    offset = (Number(zone[2]) * 3600 + Number(zone[3] || 0) * 60 + Number(zone[4] || 0)) * (zone[1] === '-' ? -1000 : 1000);
  }
  /* Date.UTC() takes the years 0 to 99 for 1900 to 1999 */
  const date = new Date(Date.UTC(2000, 0, 1, hour, minute, second, fraction));
  date.setUTCFullYear(isBC ? 1 - year : year, month - 1, day);
  return date.getTime() - offset;
}

/* Of the elements of an array, and of what comes as text */
function fromText(type, text, bigint) {
  switch (type) {
    case TYPE.int2:
    case TYPE.int4:
    case TYPE.oid:
    case TYPE.xid:
    case TYPE.cid:
    case TYPE.float4:
    case TYPE.float8:
      return number(text);
    case TYPE.int8:
      return bigint ? BigInt(text) : text;
    case TYPE.bool:
      return text.charCodeAt(0) === 116;
    case TYPE.json:
    case TYPE.jsonb:
      return text === '' ? null : JSON.parse(text);
    case TYPE.date:
    case TYPE.timestamp:
    case TYPE.timestamptz:
      return text === '' ? null : dateTime(text);
    case TYPE.bytea:
      return bytea(text);
    default:
      return ELEMENTS.has(type) ? parseArray(type, text, bigint) : text;
  }
}

/* {1,NULL,"a \"b\"",{...}}, [0:1]={...} */
let arrayAt = 0;
function parseArrayLevel(text, element, delimiter, bigint, depth) {
  if (depth > 6 || text.charCodeAt(arrayAt++) !== 123) throw new Undecodable('UNSUPPORTED_ARRAY_FORMAT');
  const values = [];
  if (text.charCodeAt(arrayAt) === 125) {
    arrayAt++;
    return values;
  }
  const { length } = text;
  for (;;) {
    const ch = text.charCodeAt(arrayAt);
    if (ch === 123) {
      values.push(parseArrayLevel(text, element, delimiter, bigint, depth + 1));
    } else if (ch === 34) {
      let start = ++arrayAt, value = '';
      for (; text.charCodeAt(arrayAt) !== 34; arrayAt++) {
        if (arrayAt >= length) throw new Undecodable('UNSUPPORTED_ARRAY_FORMAT');
        if (text.charCodeAt(arrayAt) === 92) {
          value += text.slice(start, arrayAt);
          start = ++arrayAt;
        }
      }
      values.push(fromText(element, value + text.slice(start, arrayAt++), bigint));
    } else {
      const start = arrayAt;
      while (arrayAt < length) {
        const c = text.charCodeAt(arrayAt);
        if (c === delimiter || c === 125) break;
        arrayAt++;
      }
      if (arrayAt === start) throw new Undecodable('UNSUPPORTED_ARRAY_FORMAT');
      const value = text.slice(start, arrayAt);
      values.push(value === 'NULL' ? null : fromText(element, value, bigint));
    }
    const next = text.charCodeAt(arrayAt++);
    if (next === 125) return values;
    if (next !== delimiter) throw new Undecodable('UNSUPPORTED_ARRAY_FORMAT');
  }
}

function parseArray(type, text, bigint) {
  const element = ELEMENTS.get(type), delimiter = type === BOX_ARRAY ? 59 : 44;
  const savedAt = arrayAt;
  arrayAt = text.charCodeAt(0) === 91 ? text.indexOf('=') + 1 : 0;
  try {
    const array = parseArrayLevel(text, element, delimiter, bigint, 1);
    if (arrayAt !== text.length) throw new Undecodable('UNSUPPORTED_ARRAY_FORMAT');
    return array;
  } finally {
    arrayAt = savedAt;
  }
}

let binArrayAt = 0;
function readBinaryArrayLevel(dimensions, lengths, size, read, e, depth) {
  const values = [];
  if (depth === dimensions) return values;
  const count = lengths[depth];
  if (count > (e - binArrayAt) / 4) throw new Undecodable('INVALID_BINARY_DATA');
  for (let i = 0; i < count; i++) {
    if (depth + 1 < dimensions) {
      values.push(readBinaryArrayLevel(dimensions, lengths, size, read, e, depth + 1));
      continue;
    }
    const length = binArrayAt + 4 <= e ? view.getInt32(binArrayAt) : 0;
    binArrayAt += 4;
    if (length === -1) {
      values.push(null);
      continue;
    }
    if (length !== size || binArrayAt + size > e) throw new Undecodable('INVALID_BINARY_DATA');
    values.push(read(binArrayAt));
    binArrayAt += size;
  }
  return values;
}

/* What array_send() of the server writes, for int2, int4, float4 and float8 */
function binaryArray(type) {
  const element = ELEMENTS.get(type);
  const size = element === TYPE.int2 ? 2 : element === TYPE.float8 ? 8 : 4;
  const Typed = element === TYPE.int4 ? Int32Array : element === TYPE.float4 ? Float32Array : null;
  const isInt4 = element === TYPE.int4;
  const read = element === TYPE.int2 ? p => view.getInt16(p) : isInt4 ? p => view.getInt32(p)
    : element === TYPE.float4 ? p => view.getFloat32(p) : p => view.getFloat64(p);
  return (p, e) => {
    if (e - p < 12) throw new Undecodable('INVALID_BINARY_DATA');
    const dimensions = view.getUint32(p);
    if (dimensions > 6 || view.getUint32(p + 8) !== element || e - p < 12 + dimensions * 8) throw new Undecodable('INVALID_BINARY_DATA');
    /* one dimension without a NULL is a typed array */
    if (Typed !== null && dimensions <= 1) {
      if (dimensions === 0) {
        if (e - p !== 12) throw new Undecodable('INVALID_BINARY_DATA');
        return new Typed(0);
      }
      const len0 = view.getInt32(p + 12);
      if (len0 <= 0) throw new Undecodable('INVALID_BINARY_DATA');
      const at = p + 20;
      if (e - at === len0 * 8) {
        const values = new Typed(len0);
        let i = 0;
        if (isInt4) {
          for (; i < len0 && view.getInt32(at + i * 8) === 4; i++) values[i] = view.getInt32(at + i * 8 + 4);
        } else {
          for (; i < len0 && view.getInt32(at + i * 8) === 4; i++) values[i] = view.getFloat32(at + i * 8 + 4);
        }
        if (i === len0) return values;
      }
    }
    const lengths = new Array(dimensions);
    for (let i = 0; i < dimensions; i++) {
      const length = view.getInt32(p + 12 + i * 8);
      if (length <= 0) throw new Undecodable('INVALID_BINARY_DATA');
      lengths[i] = length;
    }
    binArrayAt = p + 12 + dimensions * 8;
    const array = readBinaryArrayLevel(dimensions, lengths, size, read, e, 0);
    if (binArrayAt !== e) throw new Undecodable('INVALID_BINARY_DATA');
    return array;
  };
}

/* The function that reads a value of a column from `p` to `e` */
function readerOf(type, binary, bigint) {
  if (binary) {
    const sized = (size, code, read) => (p, e) => {
      if (e - p !== size) throw new Undecodable(code);
      return read(p);
    };
    if (type === TYPE.int8 && bigint) return sized(8, 'INVALID_BINARY_DATA', p => view.getBigInt64(p));
    switch (type) {
      case TYPE.bool:
        return p => bytes[p] === 1;
      case TYPE.int4:
        return sized(4, 'UNSUPPORTED_INTEGER_SIZE', p => view.getInt32(p));
      case TYPE.float4:
        return sized(4, 'INVALID_BINARY_DATA', p => view.getFloat32(p));
      case TYPE.float8:
        return sized(8, 'INVALID_BINARY_DATA', p => view.getFloat64(p));
      case TYPE.timestamp:
      case TYPE.timestamptz:
        return sized(8, 'INVALID_BINARY_DATA', timestamp);
      case TYPE.bytea:
        return buffer;
      case 18: case 19: case 25: case 1042: case 1043:
        return string;
      case TYPE.json:
        return (p, e) => p === e ? null : JSON.parse(bytes.utf8Slice(p, e));
      case 1005: case 1007: case 1021: case 1022:
        return binaryArray(type);
      default:
        return () => {
          throw new Undecodable('UNKNOWN_FORMAT_CODE');
        };
    }
  }
  switch (type) {
    case TYPE.int2:
    case TYPE.int4:
    case TYPE.oid:
    case TYPE.xid:
    case TYPE.cid:
      return int;
    case TYPE.float4:
    case TYPE.float8:
      return decimal;
    case TYPE.int8:
      return bigint ? (p, e) => BigInt(ascii(p, e)) : ascii;
    case TYPE.numeric:
    case 2950: /* uuid */
      return ascii;
    case TYPE.bool:
      return p => bytes[p] === 116;
    case TYPE.json:
    case TYPE.jsonb:
      return (p, e) => p === e ? null : JSON.parse(bytes.utf8Slice(p, e));
    case TYPE.date:
    case TYPE.timestamp:
    case TYPE.timestamptz:
      return (p, e) => p === e ? null : commonDateTime(p, e) ?? dateTime(ascii(p, e));
    case TYPE.bytea:
      return shortBytea;
    default:
      return ELEMENTS.has(type) ? (p, e) => parseArray(type, bytes.utf8Slice(p, e), bigint) : string;
  }
}

/* The message that starts at `pos` is a DataRow: 'D', its length, the number of values, and for each its length, -1 for
 * NULL, and its bytes. Both functions below read the rows that follow one another from `pos`, as many as are whole,
 * into `rows`, and return where they stopped: at what is no DataRow or not whole, or at a row that does not add up,
 * which readRow() is for. A value that cannot be read throws, with the rows before it in `rows` */
const MALFORMED = -1;

/* Any row, of a statement that has run a few times, or where a program may not make code */
function readRow(columns, isObjects, pos, next) {
  let at = pos + 5;
  if (next - at < 2) return MALFORMED;
  const count = view.getUint16(at);
  at += 2;
  const row = isObjects ? {} : new Array(columns.length).fill(null);
  let failure;
  /* a row that is too short ends with NULLs, and of one that is too long one value is dropped */
  for (let i = 0; i < columns.length || i < count && i === columns.length; i++) {
    let value = null;
    if (i < count) {
      if (next - at < 4) return MALFORMED;
      const length = view.getInt32(at);
      at += 4;
      if (length !== -1) {
        if (length < 0 || length > next - at) return MALFORMED;
        if (failure === undefined && i < columns.length) {
          try {
            value = columns[i].read(at, at + length);
          } catch (err) {
            failure = { err };
          }
        }
        at += length;
      }
    }
    if (i === columns.length) break;
    if (!isObjects) row[i] = value;
    else if (columns[i].isHidden) continue;
    else if (columns[i].name === '__proto__') Object.defineProperty(row, '__proto__', { value, writable: true, enumerable: true, configurable: true });
    else row[columns[i].name] = value;
  }
  if (failure !== undefined) throw failure.err;
  return at === next ? row : MALFORMED;
}

function readRows(columns, isObjects, pos, end, rows) {
  while (end - pos >= 5 && bytes[pos] === 68) {
    const next = pos + 1 + view.getInt32(pos + 1);
    if (next > end || next < pos + 5) break;
    const row = readRow(columns, isObjects, pos, next);
    if (row === MALFORMED) break;
    rows.push(row);
    pos = next;
  }
  return pos;
}

/* The same for one list of columns as one function without loops over them, which V8 compiles into twice as fast a one,
 * and which makes every row of one shape. The names of the columns are the only foreign text in it, as JSON strings */
function compile(columns, isObjects) {
  const names = [], values = [];
  let body = '';
  columns.forEach(({ read, name, type, binary }, i) => {
    let value = `r${i}(p, e)`;
    if (binary && type === TYPE.int4) value = `n === 4 ? view.getInt32(p) : ${value}`;
    else if (binary && type === TYPE.float8) value = `n === 8 ? view.getFloat64(p) : ${value}`;
    else if (binary && type === TYPE.float4) value = `n === 4 ? view.getFloat32(p) : ${value}`;
    body += `
    if (next - p < 4) return pos;
    n = view.getInt32(p); p += 4;
    let v${i} = null;
    if (n !== -1) {
      e = p + n;
      if (n < 0 || e > next) return pos;
      v${i} = ${value};
      p = e;
    }`;
    names.push(`r${i}`);
    values.push(read);
  });
  /* V8 counts for a literal how many of its objects live on, and has them all made in the old generation once many did:
   * that costs a full collection every few results. So none makes a row. An object is made by a constructor, and is
   * what a literal would make, but for names that Object.prototype has, which an assignment could run into */
  const all = columns.map((_, i) => `v${i}`).join(', ');
  const isLiteral = columns.some(({ name }) => name in Object.prototype);
  const cells = [];
  columns.forEach(({ name, isHidden }, i) => {
    if (isHidden) return;
    const key = JSON.stringify(name);
    cells.push(isLiteral ? `${name === '__proto__' ? `[${key}]` : key}: v${i}` : `this[${key}] = v${i};`);
  });
  let make = '', row = `{ ${cells.join(', ')} }`;
  if (!isObjects) {
    make = 'const row = (...cells) => cells;';
    row = `row(${all})`;
  } else if (!isLiteral) {
    make = `function Row(${all}) { ${cells.join(' ')} } Row.prototype = Object.prototype;`;
    row = `new Row(${all})`;
  }
  return new Function(...names, `${make}
return (bytes, view, pos, end, rows) => {
  while (end - pos >= 7 && bytes[pos] === 68) {
    const next = pos + 1 + view.getInt32(pos + 1);
    if (next > end || next < pos + 7 || view.getUint16(pos + 5) !== ${columns.length}) return pos;
    let p = pos + 7, n = 0, e = 0;${body}
    if (p !== next) return pos;
    rows[rows.length] = ${row};
    pos = next;
  }
  return pos;
}`)(...values);
}

/* Compiling costs as much as reading some tens of rows does without */
const ROWS_BEFORE_COMPILING = 50;
/* Nor is it worth it for a row of very many columns: V8 does not optimize a function that long */
const MAX_COMPILED_COLUMNS = 400;
let mayCompile = true;

/* Reads the rows of one list of columns. `rows` are counted over all the queries of a process that get the same */
class Decoder {
  constructor(fields, mode, isAsked, bigint) {
    const raw = mode === 2;
    this.isObjects = mode === 0;
    /* of two columns with the same name the last is the one that counts, in its place */
    const last = new Map(fields.map(({ name }, i) => [name, i]));
    this.columns = fields.map(({ name, type, binary }, i) => {
      const oid = type > 32767 ? 25 : type;
      const isBin = binary || (isAsked && isBinary(oid, raw, bigint));
      return { name, isHidden: last.get(name) !== i, type: oid, binary: isBin && !raw, read: raw ? buffer : readerOf(oid, isBin, bigint) };
    });
    this.count = 0;
    this.compiled = null;
  }

  read(pos, end, rows) {
    if (this.compiled !== null) return this.compiled(bytes, view, pos, end, rows);
    const before = rows.length;
    pos = readRows(this.columns, this.isObjects, pos, end, rows);
    this.count += rows.length - before;
    if (this.count > ROWS_BEFORE_COMPILING && mayCompile && this.columns.length <= MAX_COMPILED_COLUMNS) {
      try {
        this.compiled = compile(this.columns, this.isObjects);
      } catch {
        mayCompile = false; /* --disallow-code-generation-from-strings */
      }
    }
    return pos;
  }

  /* The one row from `pos` to `next`, MALFORMED where the message does not add up */
  readOne(pos, next) {
    return readRow(this.columns, this.isObjects, pos, next);
  }
}

/* Statements that return the same columns, on whatever connection, share a decoder */
const MAX_DECODERS = 500;
/* Of so many columns together: a result can have 1,664 of them, of which 500 decoders would hold 100 MB */
const MAX_COLUMNS = 32768;
const decoders = new Map();
let columnsKept = 0;
function decoderOf(fields, mode, isAsked, bigint) {
  let key = `${mode}${isAsked ? 'b' : 't'}${bigint ? 'n' : ''}`;
  for (const { name, type, binary } of fields) key += `${binary ? ';' : ','}${type}${JSON.stringify(name)}`;
  let decoder = decoders.get(key);
  if (decoder === undefined) {
    columnsKept += fields.length;
    for (const [oldest, { columns }] of decoders) {
      if (decoders.size < MAX_DECODERS && columnsKept <= MAX_COLUMNS) break;
      decoders.delete(oldest);
      columnsKept -= columns.length;
    }
    decoders.set(key, decoder = new Decoder(fields, mode, isAsked, bigint));
  }
  return decoder;
}

module.exports = { TYPE, ELEMENTS, BOX_ARRAY, MALFORMED, Undecodable, isBinary, readFrom, decoderOf, MAX_COLUMNS };
