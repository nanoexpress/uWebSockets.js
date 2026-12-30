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

/* The error classes of SQL, and the errors node makes for a wrong argument */

const { inspect } = require('util');

class SQLError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SQLError';
  }
}

/* In the order they become properties. All are strings, as the server sends them; errno is the SQLSTATE */
const FIELDS = ['errno', 'detail', 'hint', 'severity', 'position', 'internalPosition', 'internalQuery', 'where', 'schema',
  'table', 'column', 'dataType', 'constraint', 'file', 'line', 'routine'];

class PostgresError extends SQLError {
  constructor(message, options) {
    super(message);
    this.name = 'PostgresError';
    this.code = options.code;
    for (let i = 0; i < FIELDS.length; i++) {
      const field = FIELDS[i];
      if (options[field] !== undefined) this[field] = options[field];
    }
  }
}

/* The errors of SQLite (sqlite.js) */
class SQLiteError extends SQLError {
  constructor(message, { code, errno, byteOffset }) {
    super(message);
    this.name = 'SQLiteError';
    this.code = code;
    this.errno = errno;
    if (byteOffset !== undefined) this.byteOffset = byteOffset;
  }
}

/* Nothing here throws it. It is there for code that asks `instanceof` */
class MySQLError extends SQLError {
  constructor(message, { code, errno, sqlState }) {
    super(message);
    this.name = 'MySQLError';
    this.code = code;
    if (errno !== undefined) this.errno = errno;
    if (sqlState !== undefined) this.sqlState = sqlState;
  }
}

/* An error that the client itself makes. `code` without its ERR_POSTGRES_ */
function postgresError(code, message, hint) {
  return new PostgresError(message, { code: 'ERR_POSTGRES_' + code, hint });
}

function withCode(error, code) {
  error.code = code;
  return error;
}

function shown(value) {
  const text = inspect(value);
  return text.length > 128 ? text.slice(0, 128) + '...' : text;
}

function invalidArgValue(name, value, reason) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return withCode(new TypeError(`The ${kind} '${name}' ${reason}. Received ${shown(value)}`), 'ERR_INVALID_ARG_VALUE');
}

/* What node says of a value of the wrong type */
function received(value) {
  if (value == null) return String(value);
  if (typeof value === 'function') return `function ${value.name}`;
  if (typeof value === 'object') {
    return value.constructor?.name ? `an instance of ${value.constructor.name}` : inspect(value, { depth: -1 });
  }
  let text = inspect(value, { colors: false });
  if (text.length > 28) text = text.slice(0, 25) + '...';
  return `type ${typeof value} (${text})`;
}

function invalidArgType(name, expected, value) {
  const kind = name.includes('.') ? 'property' : 'argument';
  return withCode(new TypeError(`The "${name}" ${kind} must be ${expected}. Received ${received(value)}`), 'ERR_INVALID_ARG_TYPE');
}

module.exports = {
  SQLError, PostgresError, SQLiteError, MySQLError, postgresError, withCode, received, invalidArgValue, invalidArgType,
};
