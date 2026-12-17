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

/* sql.array() and sql.json() */

const { SQLArrayParameter } = require('./text.js');
const { arrayLiteral } = require('./encode.js');
const { invalidArgValue } = require('./errors.js');

/* The names of array types by their OIDs, for sql.array(values, 1007) */
const NAMES = {
  __proto__: null,
  143: 'XML', 199: 'JSON', 629: 'LINE', 651: 'CIDR', 719: 'CIRCLE', 775: 'MACADDR8', 791: 'MONEY', 1000: 'BOOLEAN',
  1001: 'BYTEA', 1002: 'CHAR', 1003: 'NAME', 1005: 'SMALLINT', 1006: 'INT2VECTOR', 1007: 'INTEGER', 1009: 'TEXT',
  1010: 'TID', 1011: 'XID', 1012: 'CID', 1014: 'CHAR', 1015: 'VARCHAR', 1016: 'BIGINT', 1017: 'POINT', 1018: 'LSEG',
  1019: 'PATH', 1020: 'BOX', 1021: 'REAL', 1022: 'DOUBLE PRECISION', 1027: 'POLYGON', 1028: 'OID', 1034: 'ACLITEM',
  1040: 'MACADDR', 1041: 'INET', 1115: 'TIMESTAMP', 1182: 'DATE', 1183: 'TIME', 1185: 'TIMESTAMPTZ', 1187: 'INTERVAL',
  1231: 'NUMERIC', 1270: 'TIMETZ', 1561: 'BIT', 1563: 'VARBIT', 2951: 'UUID', 3802: 'JSONB', 3807: 'JSONB',
  4072: 'JSONPATH', 4073: 'JSONPATH', 10052: 'PG_DATABASE', 12052: 'PG_DATABASE',
};

/* NUMERIC(10,2), TIMESTAMP(3) WITH TIME ZONE, MYSCHEMA.MY_ENUM: words with a space or a dot between them, each of which can
 * have numbers in parentheses. The name becomes a part of the query, $1::NAME[] */
const word = '[A-Z_][A-Z0-9_]*(?:\\( *[0-9]+(?: *, *[0-9]+)* *\\))?';
const typeName = new RegExp(`^${word}(?:[ .]${word})*$`);

function nameOf(type) {
  if (typeof type === 'number') return NAMES[type];
  if (typeof type !== 'string') return undefined;
  const name = type.toUpperCase();
  if (!typeName.test(name)) throw invalidArgValue('type', type, 'must be a valid PostgreSQL type name');
  return name;
}

function array(values, type) {
  const name = nameOf(type);
  const isList = Array.isArray(values) || (ArrayBuffer.isView(values) && !(values instanceof DataView));
  return new SQLArrayParameter(
    isList ? arrayLiteral(values, name === 'JSON' || name === 'JSONB', name === 'BOX' ? ';' : ',') : values, name);
}

/* Goes to the server as the JSON text of the value, whatever it is. A string of its own would be stored as it is by a
 * parameter of another type, and as a JSON string by one of type json */
class SQLJSONParameter {
  constructor(value) {
    this.value = value;
  }
  /* JSON.stringify() asks one object for its toJSON(), so this one asks the value for its own */
  toJSON(key) {
    const { value } = this;
    return typeof value?.toJSON === 'function' ? value.toJSON(key) : value;
  }
}

module.exports = { array, json: value => new SQLJSONParameter(value) };
