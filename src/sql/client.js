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

/* What a client and its reservations, transactions and savepoints are to a program: functions with methods, made here
 * (makeHandle()) */

/* which loads this file once it is loaded itself */
const { SQL } = require('./index.js');
const { invalidArgValue, invalidArgType } = require('./errors.js');
const { parseOptions } = require('./options.js');
const { SQLHelper } = require('./text.js');
const { Query, FLAG } = require('./query.js');
const { Pool } = require('./pool.js');
const { Scope, begin, reserve, checkName, setMakeHandle, RESERVATION } = require('./scope.js');
const { array, json } = require('./parameters.js');

/* Where the queries of a handle run. A Scope is the other one */
class Client {
  constructor(options) {
    this.client = this;
    this.options = options;
    this.isSQLite = options.adapter === 'sqlite';
    this.pool = this.isSQLite ? new (require('./sqlite.js').SQLitePool)(options) : new Pool(options);
    this.flags = options.bigint ? FLAG.bigint : 0;
  }
  run(request) {
    this.pool.run(request);
  }
}

/* sql`...`, sql(object, ...columns), sql([...]) and sql('name') */
function tag(target, strings, values) {
  if (Array.isArray(strings)) {
    if (!isTemplate(strings)) return new SQLHelper(strings, values);
  } else if (typeof strings === 'object' && !(strings instanceof Query) && !(strings instanceof SQLHelper)) {
    return new SQLHelper([strings], values);
  }
  return new Query(strings, values, target.flags, target.client, target);
}

/* A `raw` that came in as JSON is enumerable, which the one of a template is not: nobody else's array becomes a query */
function isTemplate(strings) {
  if (!Array.isArray(strings.raw) || !Object.hasOwn(strings, 'raw')) return false;
  if (Object.prototype.propertyIsEnumerable.call(strings, 'raw')) {
    throw invalidArgValue('strings', strings, 'has an enumerable \'raw\' property, so it is not a template object. Use sql.unsafe(), or define \'raw\' with Object.defineProperty()');
  }
  return true;
}

function unsafe(target, text, values, flags = 0) {
  flags |= target.flags | FLAG.unsafe;
  if (values == null) values = [];
  else if (Array.isArray(values)) values = values.slice();
  /* without values it can be several statements */
  if (Array.isArray(values) && values.length === 0) flags |= FLAG.simple;
  return new Query(text, values, flags, target.client, target);
}

function checkChannel(channel) {
  if (typeof channel !== 'string' || channel.length === 0) throw invalidArgValue('channel', channel, 'must be a non-empty string');
  if (channel.includes('\0')) throw invalidArgValue('channel', channel, 'must not contain null bytes');
  /* the server cuts a longer name off, and notifies under that one */
  if (Buffer.byteLength(channel) > 63) throw invalidArgValue('channel', channel, 'must be at most 63 bytes');
}

const notListening = () => new Error('LISTEN/NOTIFY is not supported by this adapter (PostgreSQL only)');

async function listen({ pool, isSQLite }, channel, onnotify, onlisten) {
  checkChannel(channel);
  if (typeof onnotify !== 'function') throw invalidArgType('onnotify', 'of type function', onnotify);
  if (onlisten !== undefined && typeof onlisten !== 'function') throw invalidArgType('onlisten', 'of type function', onlisten);
  if (isSQLite) throw notListening();
  if (pool.isClosed) throw closed(pool);
  pool.listener ??= new (require('./listen.js').Listener)(pool);
  return pool.listener.listen(channel, onnotify, onlisten);
}

/* Sent whether somebody waits for it or not */
function notify(target, channel, payload = '') {
  checkChannel(channel);
  if (typeof payload !== 'string') throw invalidArgType('payload', 'of type string', payload);
  if (target.client.isSQLite) return Promise.reject(notListening());
  return unsafe(target, 'SELECT pg_notify($1, $2)', [channel, payload]).execute();
}

async function finishDistributed(target, command, name) {
  if (target.client.isSQLite) throw new Error('SQLite doesn\'t support distributed transactions.');
  checkName(name);
  return await unsafe(target, `${command} PREPARED '${name}'`);
}

const closed = pool => pool.error('CONNECTION_CLOSED', 'Connection closed');

function connect({ pool }, handle) {
  if (pool.isClosed) return Promise.reject(closed(pool));
  if (pool.isConnected) return Promise.resolve(handle);
  return new Promise((resolve, reject) => {
    pool.wait(false, (error, connection) => {
      if (error) return reject(error);
      pool.release(connection);
      resolve(handle);
    });
  });
}

/* The function that a program calls: the client itself, or what reserve(), begin() and savepoint() give */
function makeHandle(target) {
  const { client } = target;
  const sql = (strings, ...values) => tag(target, strings, values);
  const isClient = target === client;
  const isReservation = !isClient && target.kind === RESERVATION;
  Object.assign(sql, {
    unsafe: (text, values) => unsafe(target, text, values),
    file: (path, values) => unsafe(target, path, values, FLAG.file),
    notify: (channel, payload) => notify(target, channel, payload),
    commitDistributed: name => finishDistributed(target, 'COMMIT', name),
    rollbackDistributed: name => finishDistributed(target, 'ROLLBACK', name),
    reserve: options => reserve(client, options),
    listen: (channel, onnotify, onlisten) => listen(client, channel, onnotify, onlisten),
    array: client.isSQLite ? sqliteArray : array,
    json: client.isSQLite ? sqliteJson : json,
    options: client.options,
  });
  if (isClient) {
    sql.connect = () => connect(client, sql);
    sql.flush = () => client.pool.flush();
  } else {
    sql.connect = () => target.connection === null ? Promise.reject(closed(client.pool)) : Promise.resolve(sql);
    sql.flush = () => {
      if (target.connection === null) throw closed(client.pool);
      target.connection.connection.flush();
    };
  }
  if (isClient || isReservation) {
    sql.begin = sql.transaction = (options, callback) => begin(target, false, options, callback);
    sql.beginDistributed = sql.distributed = (name, callback) => begin(target, true, name, callback);
  } else {
    sql.begin = sql.transaction = () => target.refuseBegin('begin');
    sql.beginDistributed = sql.distributed = () => target.refuseBegin('beginDistributed');
    sql.savepoint = (name, callback) => target.savepoint(name, callback);
  }
  const close = isClient ? async options => client.pool.close(options)
    : isReservation ? options => target.closeReservation(options) : options => target.closeTransaction(options);
  sql.close = sql.end = close;
  if (isReservation) sql.release = sql[Symbol.dispose] = sql[Symbol.asyncDispose] = () => target.release();
  else sql[Symbol.asyncDispose] = () => close();
  return Object.setPrototypeOf(sql, SQL.prototype);
}
setMakeHandle(makeHandle);

/* SQLite has no arrays, and keeps JSON as text */
function sqliteArray() {
  throw new Error('SQLite doesn\'t support arrays');
}
function sqliteJson(value) {
  return JSON.stringify(value);
}

module.exports = { makeClient: (address, options) => makeHandle(new Client(parseOptions(address, options))) };
