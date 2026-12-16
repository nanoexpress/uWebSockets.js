'use strict';

/* The addon, its errors, and the numbers it shares with JavaScript */

const { constants: { dlopen } } = require('node:os');
const { inspect } = require('node:util');

const { defineProperty } = Object;

function load() {
  const { platform, arch, versions } = process;
  /* Linux has a binary for glibc and one for musl libc (Alpine). Only a Node.js for glibc has RTLD_DEEPBIND */
  const libc = platform === 'linux' && !('RTLD_DEEPBIND' in dlopen) ? '_musl' : '';
  try {
    return require(`../dist/sqlite_${platform}_${arch}${libc}_${versions.modules}.node`);
  } catch (cause) {
    const { name } = require('../package.json');
    throw new Error(`${name} has no binary that loads here: Node.js ${versions.node} on ${platform} ${arch}${libc && ' (musl libc)'}. It is built for Node.js 22, 24 and 26 on Linux, macOS (x64 and arm64) and Windows (x64), on Linux and macOS for x64 processors with AVX2.\n\n${cause}`, { cause });
  }
}

const binding = load();

/* Makes an SQLiteError of an Error */
function describeError(error, code, errno, byteOffset) {
  defineProperty(error, 'name', { value: 'SQLiteError', writable: true, configurable: true });
  if (code !== undefined) defineProperty(error, 'code', { value: code, enumerable: true });
  defineProperty(error, 'errno', { value: errno, enumerable: true });
  defineProperty(error, 'byteOffset', { value: byteOffset, enumerable: true });
}

/* The error that Node.js and Bun have for it */
function createNulError(name, value) {
  const error = new TypeError(`The argument '${name}' must be a string without null bytes. Received ${inspect(value)}`);
  return defineProperty(error, 'code', { value: 'ERR_INVALID_ARG_VALUE', writable: true, configurable: true });
}

module.exports = {
  binding,
  describeError,
  createNulError,

  /* What a native method has to tell beside its result, by these indexes (src/Connection.h) */
  state: binding.state,
  CHANGES: 0, RUN: 1, RESHAPED: 2, COLUMNS: 3, HAS_MORE: 4, PARAMETERS: 5, SHARED_BLOBS: 6, IS_MADE: 7,

  /* What a column of the row has that an iteration is on (src/Connection.h) */
  NOTHING: 0, INTEGER: 1, NUMBER: 2, RETURNED: 3, OTHER: 4,

  /* Flags of a statement (src/Connection.h) */
  SAFE_INTEGERS: 1, STRICT: 2, OWNED_BY_DATABASE: 4,
};
