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

/* What sql`...` returns: a promise that starts its query once somebody waits for it (Query), what is known of that
 * query until it is over (Request), and its result (SQLResultArray) */

const { postgresError, invalidArgValue, withCode } = require('./errors.js');
const { buildText, setFragmentOf } = require('./text.js');

const { then } = Promise.prototype;
const noop = () => {};

const FLAG = {
  ownTransaction: 1, /* BEGIN is allowed: the connection is the caller's */
  unsafe: 2,
  bigint: 4,
  simple: 8, /* the simple protocol: one message with the text, which may be several statements */
  name: 16, /* sql('name'), which only a fragment is */
  internal: 32, /* of begin() and savepoint() themselves: what cancels the queries of a scope leaves them alone */
  file: 64, /* the text is still the path of its file */
  copy: 128,
};
const MODE = { objects: 0, values: 1, raw: 2 };
const ACTIVE = 1, CANCELLED = 2, FAILED = 4, STARTED = 8, SUCCEEDED = 16;

/* The rows, and what the server said of them. The description of the columns is made when somebody reads it */
class SQLResultArray extends Array {
  count = null;
  command = null;
  lastInsertRowid = null;
  affectedRows = null;
  #source = null;

  static [Symbol.toStringTag] = 'SQLResults';
  /* map(), filter() and slice() give a plain array */
  static get [Symbol.species]() {
    return Array;
  }

  get statement() {
    return this.#source === null ? null : this.#source.description();
  }
  set statement(value) {
    this.#source = { description: () => value };
  }
  get columns() {
    return this.statement?.columns ?? null;
  }
  static describe(result, source) {
    result.#source = source;
  }
  static isResult(array) {
    return #source in array;
  }
}

/* A query on its way. `client` has the pool; `query` is the promise, undefined for what listen() runs */
class Request {
  constructor(strings, values, flags, client, owner, resolve, reject) {
    this.strings = strings;
    this.values = values;
    this.flags = flags;
    /* what goes to the server, made once it starts. A query can still become a fragment of another after it has run */
    this.text = '';
    this.parameters = values;
    this.isSimple = false;
    this.client = client;
    /* who runs it, the client itself or a scope (index.js), and who is told when it is over */
    this.owner = owner;
    this.keeper = null;
    this.query = undefined;
    this.resolve = resolve;
    this.reject = reject;
    this.status = 0;
    this.mode = MODE.objects;
    /* it waits for a connection */
    this.waiting = false;
    /* nobody has to handle its failure, see quiet() */
    this.isQuiet = false;
    this.copy = null;
    this.rows = null;
    this.results = null;
    /* connection.js */
    this.connection = null;
    this.next = null;
    this.statement = null;
    this.phase = 0;
    this.binary = false;
    this.described = false;
    this.staged = null;
    this.discard = false;
    this.error = undefined;
    this.cancelWanted = false;
    this.retried = false;
  }

  /* Somebody waits for it */
  start() {
    if (this.status & (STARTED | FAILED)) return;
    const { flags } = this;
    if (flags & FLAG.name) return this.fail(notTagged(this.client));
    if (this.status & CANCELLED) {
      this.quiet();
      return this.fail(cancelledOn(this.client));
    }
    this.status |= STARTED;
    if (flags & FLAG.file) return this.readFile();
    if (this.build(this.strings)) this.dispatch();
  }

  /* Makes the text of `strings`. False where that failed the query */
  build(strings) {
    const { client } = this;
    try {
      this.text = buildText(strings, this.values, client.options.transform, this, client.isSQLite);
      /* SQLite takes named parameters, an object, and a text of several statements with parameters */
      if (client.isSQLite) return true;
      if (!(this.flags & FLAG.ownTransaction) && this.client.options.max !== 1 && startsTransaction(this.text)) {
        throw postgresError('UNSAFE_TRANSACTION', 'Only use sql.begin, sql.reserved or max: 1');
      }
      this.isSimple = (this.flags & FLAG.simple) !== 0;
      /* parts.map(sql.unsafe) passes the index 0 */
      if (!this.parameters) {
        this.parameters = [];
        this.isSimple = true;
      } else if (!Array.isArray(this.parameters)) {
        throw new Error('values must be an array');
      } else if (this.isSimple && this.parameters.length > 0) {
        throw withCode(new TypeError('simple query cannot have parameters'), 'ERR_INVALID_ARG_TYPE');
      }
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  dispatch() {
    try {
      this.owner.run(this);
    } catch (err) {
      this.fail(err);
    }
  }

  readFile() {
    require('fs').promises.readFile(this.strings, 'utf8').then(text => {
      if (this.status & FAILED) return;
      /* the mark of the byte order is no part of the text */
      if (this.build(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)) this.dispatch();
    }, err => this.fail(err));
  }

  /* A query that is only started, sql`...`.execute(), does not end the process when it fails once it has got to a
   * connection. What the caller makes of it with then() is a promise like any other */
  quiet() {
    this.isQuiet = true;
  }

  /* `keeper` is told in a microtask once the query is over, before whoever waits for the query */
  keptBy(keeper) {
    this.quiet();
    this.keeper = keeper;
  }

  settle() {
    this.status &= ~ACTIVE;
    if (this.keeper !== null && settled.push(this) === 1) then.call(resolved, tellKeepers);
  }

  succeed() {
    this.status |= SUCCEEDED;
    this.settle();
    this.resolve(this.results);
  }

  fail(err) {
    if (this.status & (FAILED | SUCCEEDED)) return;
    this.status |= FAILED;
    this.settle();
    this.reject(err);
    if (this.isQuiet && this.query !== undefined) then.call(this.query, undefined, noop);
  }

  /* One result of several: a text of several statements has one for each */
  addResult(result) {
    if (this.results === null) this.results = result;
    else if (SQLResultArray.isResult(this.results)) this.results = [this.results, result];
    else this.results.push(result);
  }

  cancel() {
    if (this.status & CANCELLED) return;
    const wasStarted = this.status & STARTED;
    this.status |= CANCELLED;
    this.copy?.abandon('Query cancelled');
    if (this.waiting) {
      this.waiting = false;
      this.client.pool.giveUp(this);
      this.fail(cancelledOn(this.client));
    } else if (this.connection !== null) {
      this.connection.cancel(this);
    } else if (wasStarted) {
      this.fail(cancelledOn(this.client));
    }
  }
}

const resolved = Promise.resolve();
let settled = [];
function tellKeepers() {
  const requests = settled;
  settled = [];
  for (const request of requests) request.keeper.settled(request);
}

function notTagged(client) {
  return client.pool.error('NOT_TAGGED_CALL', 'Query not called as a tagged template literal');
}
function cancelled(hint) {
  return postgresError('QUERY_CANCELLED', 'Query cancelled', hint);
}
function cancelledOn(client) {
  return client.pool.error('QUERY_CANCELLED', 'Query cancelled');
}

/* Comments first. Every character has one way to match, so a miss costs one pass */
const transactionStart = /^\s*(?:(?:--[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)\s*)*(?:begin|start\s+transaction)\b/i;
/* A last text kept for the next query is not worth holding when it is large */
const MAX_CACHED_TEXT = 64 * 1024;
let lastChecked = '', lastStarts = false;
function startsTransaction(text) {
  if (text.length > MAX_CACHED_TEXT) return transactionStart.test(text);
  if (text !== lastChecked) {
    lastChecked = text;
    lastStarts = transactionStart.test(text);
  }
  return lastStarts;
}

let requestOf;

class Query extends Promise {
  /* util.inspect() and Object.keys() of a query have nothing to show. A property with a symbol is slower: Node 22 compiles
   * this constructor again and again then, and keeps none of it */
  #request;
  static {
    requestOf = query => query.#request;
  }

  constructor(strings, values, flags, client, owner) {
    let resolve, reject;
    super((a, b) => {
      resolve = a;
      reject = b;
    });
    if (typeof strings === 'string' && !(flags & FLAG.unsafe)) {
      if (strings.includes('\0')) throw invalidArgValue('name', strings, 'must not contain null bytes');
      flags |= FLAG.name;
    }
    const request = this.#request = new Request(strings, values, flags, client, owner, resolve, reject);
    request.query = this;
  }

  get active() {
    return (this.#request.status & ACTIVE) !== 0;
  }
  get cancelled() {
    return (this.#request.status & CANCELLED) !== 0;
  }

  cancel() {
    this.#request.cancel();
    return this;
  }
  execute() {
    this.#request.start();
    return this;
  }
  async run() {
    startTagged(this.#request);
    return this;
  }

  raw() {
    this.#request.mode = MODE.raw;
    return this;
  }
  values() {
    this.#request.mode = MODE.values;
    return this;
  }
  simple() {
    this.#request.flags |= FLAG.simple;
    return this;
  }
  readable() {
    return copyStream(this, false);
  }
  writable() {
    return copyStream(this, true);
  }

  then(onFulfilled, onRejected) {
    this.#request.start();
    return super.then(onFulfilled, onRejected);
  }
  catch(onRejected) {
    startTagged(this.#request);
    return super.catch(onRejected);
  }
  finally(onFinally) {
    startTagged(this.#request);
    if (typeof onFinally !== 'function') return super.finally(onFinally);
    /* Once `onFinally` is through, the failure that passes on is the query's, which nobody has to handle (quiet()) */
    const result = super.finally(() => then.call(Promise.resolve(onFinally()), () => {
      then.call(result, undefined, noop);
    }));
    return result;
  }

  static get [Symbol.species]() {
    return Promise;
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    const { status } = this.#request;
    const words = [];
    if (status & ACTIVE) words.push('active');
    if (status & CANCELLED) words.push('cancelled');
    if (status & STARTED) words.push('executed');
    if (status & FAILED) words.push('error');
    return `Query { ${words.join(' ')} }`;
  }
}

function startTagged(request) {
  if (request.flags & FLAG.name) throw notTagged(request.client);
  request.start();
}

/* The server takes no parameters in a COPY, so nothing is lost with the simple protocol */
function copyStream(query, writable) {
  const request = requestOf(query);
  if (request.flags & FLAG.name) throw notTagged(request.client);
  if (request.client.isSQLite) throw new Error('readable() and writable() are not supported by this adapter (PostgreSQL only)');
  if (request.status & STARTED) {
    throw withCode(new Error('Invalid state: readable() and writable() must be called before the query starts'), 'ERR_INVALID_STATE');
  }
  request.flags |= FLAG.simple | FLAG.copy;
  return require('./copy.js').streamOf(query, request, writable);
}

setFragmentOf(value => {
  if (!(value instanceof Query)) return undefined;
  const { strings, values, flags } = requestOf(value);
  return { strings, values, isName: (flags & FLAG.name) !== 0, isFile: (flags & FLAG.file) !== 0 };
});

module.exports = { Query, Request, SQLResultArray, FLAG, MODE, ACTIVE, FAILED, CANCELLED, cancelled };
