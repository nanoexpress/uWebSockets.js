'use strict';

/* Values and errors as text, with everything in which two engines could differ */

const { SQLiteError } = require('..');

const { getPrototypeOf } = Object;

function nameOfPrototype(value) {
  const prototype = getPrototypeOf(value);
  if (prototype === null) return 'null';
  return prototype === Object.prototype ? '' : prototype.constructor?.name ?? '?';
}

/* Blobs of up to 8 KiB share a buffer on Node.js. A line of api.js tells so, and kept.js why. Anything else has one of its length */
const isShared = (array) => array.buffer.byteLength === 65536 && array.byteLength <= 8192;

function show(value) {
  switch (typeof value) {
    case 'number': return Object.is(value, -0) ? '-0' : String(value);
    case 'bigint': return `${value}n`;
    case 'string': return JSON.stringify(value);
    case 'function': return `function ${value.name}`;
    case 'object': break;
    default: return String(value);
  }
  if (value === null) return 'null';
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return `${nameOfPrototype(value)}<${bytes.toString('hex')}>${(value.byteOffset === 0 && value.buffer.byteLength === value.byteLength) || isShared(value) ? '' : ' of a larger buffer'}`;
  }
  if (Array.isArray(value)) return `[${Array.from(value, show).join(', ')}]`;
  if (value instanceof Error) return showError(value);
  return `${nameOfPrototype(value)}{${Reflect.ownKeys(value).map((key) => `${String(key)}: ${show(value[key])}`).join(', ')}}`;
}

function showError(error) {
  if (!(error instanceof Error)) return `thrown ${show(error)}`;
  const own = Object.keys(error).map((key) => ` ${key}=${show(error[key])}`).join('');
  return `${nameOfPrototype(error)} ${error.name}${error instanceof SQLiteError ? ' (SQLiteError)' : ''}: ${error.message}${own}`;
}

/* What a call returns or throws */
function outcome(fn) {
  try {
    return show(fn());
  } catch (error) {
    return `throws ${showError(error)}`;
  }
}

module.exports = { show, showError, outcome };
