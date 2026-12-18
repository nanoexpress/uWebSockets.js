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

/* SQL and sql: the PostgreSQL and SQLite client of Bun for Node.js, all of it in JavaScript on node:net and, for SQLite,
 * the package @nanoexpress/sqlite. Of the files below only the errors and text.js are loaded before the first client is
 * made: `import` reads every export of the package, sql too.
 *
 *   client.js      what a client and its reservations, transactions and savepoints are to a program
 *   options.js     the address, the options and the environment -> the settings of a client
 *   text.js        a template and its values -> the text of the query and its parameters
 *   query.js       the promise of a query, and its result
 *   pool.js        the connections, and which one a query gets
 *   scope.js       reservations, transactions, savepoints
 *   connection.js  one session with the server. encode.js, decode.js, auth.js and transport.js are its parts
 *   sqlite.js      what pool.js and connection.js are to PostgreSQL, for an SQLite database
 *   listen.js, copy.js   loaded when they are used */

const { SQLError, PostgresError, SQLiteError, MySQLError } = require('./errors.js');
const { transforms } = require('./text.js');

function SQL(address, options = {}) {
  if (new.target !== undefined && new.target.prototype !== SQL.prototype) {
    throw new TypeError('SQL cannot be subclassed. Its methods are own properties of the client, so a subclass cannot override them. Wrap the client instead.');
  }
  return require('./client.js').makeClient(address, options);
}
/* a client is a function */
Object.defineProperty(SQL, 'prototype', {
  value: Object.create(Function.prototype, { constructor: { value: SQL, writable: true, configurable: true } }),
  writable: false,
});
Object.assign(SQL, { SQLError, PostgresError, SQLiteError, MySQLError }, transforms);

/* The client that the environment describes (DATABASE_URL, PGHOST and so on), made when it is first used */
let first = null;
const client = () => first ??= SQL();
const sql = function sql(strings, options) {
  if (new.target) return SQL(strings, options);
  return client()(...arguments);
};
for (const name of ['unsafe', 'file', 'notify', 'commitDistributed', 'rollbackDistributed', 'reserve', 'listen', 'array',
  'json', 'connect', 'flush', 'begin', 'transaction', 'beginDistributed', 'distributed', 'close', 'end']) {
  sql[name] = (...args) => client()[name](...args);
}
Object.defineProperty(sql, 'options', { get: () => client().options });
Object.defineProperty(sql, Symbol.asyncDispose, { get: () => client()[Symbol.asyncDispose] });
Object.setPrototypeOf(sql, SQL.prototype);

module.exports = { SQL, sql };
