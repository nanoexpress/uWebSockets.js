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

/* What has a connection for itself: a reservation (reserve()), a transaction (begin()) in one of them or on its own, and
 * the savepoints of a transaction, which nest. The queries of one run in order on its connection, until it is over */

const { AsyncLocalStorage } = require('async_hooks');
const { postgresError, invalidArgValue, invalidArgType } = require('./errors.js');
const { Query, SQLResultArray, FLAG } = require('./query.js');
const { runOn, closeTimeout } = require('./pool.js');

const noop = () => {};

const RESERVATION = 'reservation', TRANSACTION = 'transaction', SAVEPOINT = 'savepoint';

const connectionClosed = pool => pool.error('CONNECTION_CLOSED', 'Connection closed');
const invalidState = (pool, message) => pool.error('INVALID_TRANSACTION_STATE', message);

/* What the end of a scope fails with when the one around it ended first. Nobody outside sees it */
const NOTHING_TO_END = Symbol('nothing to end');

/* Has no reference to its handle, the function that the program has: that a reservation was dropped shows by the handle
 * being collected */
class Scope {
  constructor(client, kind, parent, connection) {
    this.client = client;
    this.flags = client.flags | FLAG.ownTransaction;
    this.kind = kind;
    /* null for one that has its connection from the pool */
    this.parent = parent;
    /* null once it is over */
    this.connection = connection;
    /* whether the queries of the program run. Not after release() or close(), nor once its COMMIT or ROLLBACK is sent */
    this.isOpen = true;
    /* why not, where it is not that it has ended */
    this.error = null;
    this.running = new Set();
    this.children = new Set();
    this.whenIdle = null;

    /* of a transaction and a savepoint */
    this.statements = null;
    this.isDistributed = false;
    this.savepoints = 0;
    /* what runs it, for one that waits for the transaction before it on the same reservation */
    this.start = null;
    this.resolve = this.reject = null;
    /* what the callback threw */
    this.failure = null;
    /* the promise of its end, and whether only the answer to that says how it went */
    this.ending = null;
    this.isAnswerDue = false;
  }

  /* A query of the program. Not in a transaction that a statement of the program has ended, which SQLite tells */
  run(request) {
    if (this.isOpen && (this.kind === RESERVATION || this.client.pool.isInTransaction?.(this.connection) !== false)) {
      return this.runNow(request);
    }
    request.quiet();
    request.fail(this.refusal());
  }
  runNow(request) {
    this.running.add(request);
    request.keptBy(this);
    runOn(this.connection, request);
  }
  settled(request) {
    this.running.delete(request);
    this.checkIdle();
  }

  get isIdle() {
    return this.running.size === 0 && this.children.size === 0;
  }
  checkIdle() {
    const { whenIdle } = this;
    if (whenIdle === null || !this.isIdle) return;
    this.whenIdle = null;
    whenIdle();
  }

  refusal() {
    for (let scope = this; scope !== null; scope = scope.parent) {
      if (scope.error !== null) return scope.error;
    }
    const { pool } = this.client;
    return this.kind === RESERVATION ? connectionClosed(pool)
      : invalidState(pool, 'cannot run a query after its transaction or savepoint ended');
  }

  /* A savepoint is a part of its transaction. A transaction is no part of its reservation */
  get parts() {
    return this.kind === RESERVATION ? [] : this.children;
  }
  shut() {
    this.isOpen = false;
    for (const part of this.parts) part.shut();
  }

  /* A statement of begin() or savepoint() itself. `run` gets the request */
  send(text, run) {
    return new Query(text, [], this.flags | FLAG.unsafe | FLAG.simple | FLAG.internal, this.client, { run });
  }
  sendOwn(text) {
    return this.send(text, request => {
      if (this.connection === null) request.fail(this.refusal());
      else this.runNow(request);
    });
  }
  /* The first statement of the end. What the program has started before is in front of it, what it starts now is refused.
   * A COMMIT of SQLite that failed leaves the transaction open, which nobody else may have */
  sendEnd(text, isCommit) {
    return this.send(text, request => {
      const { connection } = this;
      if (connection === null) return request.fail(NOTHING_TO_END);
      this.shut();
      this.dropChildren(null);
      this.runNow(request);
      if (isCommit && this.kind === TRANSACTION && this.client.pool.isInTransaction?.(connection) === true) {
        this.sendOwn(this.statements.rollback).then(undefined, noop);
      }
    });
  }

  /* Stops what still runs. With a `reason`, of a close() that takes the connection away, the queries fail with that now */
  cancelRunning(reason) {
    for (const request of this.running) {
      if (request.flags & FLAG.internal) continue;
      if (reason !== undefined) request.fail(reason);
      request.cancel();
    }
    for (const child of this.children) child.cancelRunning(reason);
  }

  /* The streams of COPY that are open when the scope `ended` is over would hold the connection for ever */
  abandonCopies(ended, requests = []) {
    for (const request of this.running) {
      if (request.copy === null) continue;
      request.copy.abandon(`the ${ended.kind} ended before the COPY stream did`);
      requests.push(request);
    }
    for (const part of this.parts) part.abandonCopies(ended, requests);
    return requests;
  }

  /* ---- Over ---- */

  /* In order: the end is answered, or release() was called. The connection goes back to where it came from */
  leave() {
    const { connection, parent } = this;
    if (connection === null) return;
    this.connection = null;
    this.isOpen = false;
    this.dropChildren(null);
    if (parent === null) return this.giveBack(connection);
    parent.children.delete(this);
    if (parent.kind === RESERVATION) {
      /* the transactions of a reservation run one after the other: the oldest that is left has not started */
      const [next] = parent.children;
      if (next !== undefined) {
        const { start } = next;
        next.start = null;
        start();
      }
    }
    parent.checkIdle();
  }
  giveBack(connection) {
    connection.scope = null;
    if (this.kind === RESERVATION) dropped.unregister(this);
    this.client.pool.release(connection);
  }

  /* Out of order: the connection is lost (`error`), or the scope around it is over. There is nobody to tell the server */
  drop(error) {
    if (this.connection === null) return;
    this.connection = null;
    this.isOpen = false;
    this.error ??= error;
    if (error !== null) {
      for (const request of this.running) request.fail(error);
    }
    this.dropChildren(error);
    /* a savepoint is settled when its callback is */
    if (this.kind === TRANSACTION && !this.isAnswerDue) {
      const { failure } = this;
      this.settle(false, failure !== null && error !== null ? withCause(error, failure.error) : this.refusal());
    }
    const { whenIdle } = this;
    this.whenIdle = null;
    whenIdle?.();
  }
  dropChildren(error) {
    for (const child of this.children) child.drop(error);
    this.children.clear();
  }
  /* The pool says that the connection is closed */
  lost(error) {
    const { connection } = this;
    if (connection === null) return;
    this.drop(error);
    this.giveBack(connection);
  }

  /* ---- Transactions and savepoints ---- */

  /* Only the first counts. A query that outlives the scope keeps the scope, which lets go of the promise */
  settle(isDone, value) {
    const settler = isDone ? this.resolve : this.reject;
    this.resolve = this.reject = this.failure = null;
    settler?.(value);
  }

  /* Waits until nothing runs any more, `ms` at the most */
  idleWithin(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms).unref();
      this.whenIdle = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /* With `grace`, of a close(), it waits that long for what runs and stops the rest */
  finish(isCommit, grace) {
    return this.ending ??= this.end(isCommit, grace);
  }
  async end(isCommit, grace) {
    try {
      if (grace !== undefined) {
        if (grace > 0 && !this.isIdle) await this.idleWithin(grace);
        this.cancelRunning();
      }
      if (this.connection === null) throw NOTHING_TO_END;
      /* a statement of the program ended it */
      if (!isCommit && this.client.pool.isInTransaction?.(this.connection) === false) return undefined;
      const { commit, rollback } = this.statements;
      try {
        return await this.sendEnd(isCommit ? commit : rollback, isCommit);
      } catch (error) {
        /* a savepoint whose RELEASE failed is still there */
        if (isCommit && this.kind === SAVEPOINT && this.connection !== null) await this.sendOwn(rollback).catch(noop);
        throw error;
      }
    } finally {
      this.leave();
    }
  }

  async runCallback(callback) {
    const { parent, statements } = this;
    try {
      /* a SAVEPOINT is a statement of the scope that savepoint() was called on */
      await (this.kind === SAVEPOINT ? parent.send(statements.begin, request => parent.run(request)) : this.sendOwn(statements.begin));
    } catch (error) {
      this.leave();
      return this.settle(false, error);
    }
    /* close() came first, or the connection is lost */
    if (!this.isOpen) {
      if (this.ending === null && this.connection !== null) await this.finish(false, undefined).catch(noop);
      return this.settle(false, this.refusal());
    }

    let result;
    try {
      result = await callback(makeHandle(this));
      /* Promise.all() would make a plain array of a result, which is one too */
      if (Array.isArray(result) && !SQLResultArray.isResult(result)) result = await Promise.all(result);
    } catch (error) {
      this.failure = { error };
    }
    const copies = this.abandonCopies(this);
    if (copies.length > 0) this.shut();
    for (const { query } of copies) {
      try {
        await query;
      } catch (error) {
        this.failure ??= { error };
      }
    }

    const { failure } = this;
    if (this.ending !== null || this.connection === null) {
      await this.ending?.catch(noop);
      return this.settle(false, failure !== null ? failure.error : this.refusal());
    }
    this.isAnswerDue = true;
    let answer;
    try {
      answer = await this.finish(failure === null, undefined);
    } catch (error) {
      const isOver = error === NOTHING_TO_END;
      if (failure === null) return this.settle(false, isOver ? this.refusal() : error);
      return this.settle(false, isOver ? failure.error : withCause(error, failure.error));
    }
    if (failure !== null) return this.settle(false, failure.error);
    /* which is how the server answers the COMMIT of a transaction in which a statement failed */
    if (this.kind === TRANSACTION && answer.command === 'ROLLBACK') {
      return this.settle(false, postgresError('COMMIT_ROLLED_BACK',
        'COMMIT was rolled back by the server because the transaction was already aborted'));
    }
    this.settle(true, result);
  }

  get transaction() {
    return this.kind === SAVEPOINT ? this.parent.transaction : this;
  }

  /* savepoint(fn), savepoint(name, fn) and savepoint(fn, name) */
  savepoint(first, second) {
    let callback = first, name = second;
    if (typeof second === 'function') {
      callback = second;
      name = typeof first === 'function' ? '' : first;
    }
    if (name) name = String(name).replace(/\W/g, '_');
    const { transaction } = this;
    if (transaction.isDistributed) {
      return Promise.reject(invalidState(this.client.pool, 'cannot call savepoint inside a distributed transaction'));
    }
    if (!this.isOpen) return Promise.reject(this.refusal());
    if (typeof callback !== 'function') return Promise.reject(invalidArgValue('fn', callback, 'must be a function'));
    const id = `s${transaction.savepoints++}${name ? `_${name}` : ''}`;
    const scope = new Scope(this.client, SAVEPOINT, this, this.connection);
    scope.statements = { begin: `SAVEPOINT ${id}`, commit: `RELEASE SAVEPOINT ${id}`, rollback: `ROLLBACK TO SAVEPOINT ${id}` };
    this.children.add(scope);
    return scope.promise(() => scope.runCallback(callback));
  }
  promise(start) {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      start();
    });
  }

  refuseBegin(method) {
    throw invalidState(this.client.pool, this.transaction.isDistributed ? `cannot call ${method} inside a distributed transaction`
      : `cannot call ${method} inside a transaction use savepoint() instead`);
  }

  /* close() on a transaction or any savepoint in it rolls the transaction back */
  async closeTransaction(options) {
    const grace = closeTimeout(options) ?? 0;
    if (this.connection === null) return;
    const { transaction } = this;
    if (transaction.ending !== null) {
      await transaction.ending.catch(noop);
      return;
    }
    transaction.shut();
    transaction.error = connectionClosed(this.client.pool);
    try {
      await transaction.finish(false, grace);
    } catch (error) {
      if (error !== NOTHING_TO_END) throw error;
    }
  }

  /* ---- Reservations ---- */

  /* Does not wait until the connection is back: the callback of a transaction that it waits for may have called it */
  release() {
    if (this.isOpen) {
      this.isOpen = false;
      if (this.isIdle) {
        this.leave();
      } else {
        this.whenIdle = () => this.leave();
        this.abandonCopies(this);
      }
    }
    return Promise.resolve();
  }

  async closeReservation(options) {
    const grace = closeTimeout(options) ?? 0;
    if (this.isOpen) {
      this.isOpen = false;
      this.ending = this.endReservation(grace);
    }
    await this.ending;
  }
  async endReservation(grace) {
    if (grace > 0 && !this.isIdle) await this.idleWithin(grace);
    const { connection } = this;
    if (connection === null) return;
    this.cancelRunning(connectionClosed(this.client.pool));
    /* lost() gives it back */
    connection.connection.close();
  }
}

/* All that a lost connection had fails with one and the same error, so the cause goes on a copy of it */
function withCause(error, cause) {
  if (!(error instanceof Error) || 'cause' in error) return error;
  const copy = Object.setPrototypeOf(new Error(error.message, { cause }), Object.getPrototypeOf(error));
  return Object.assign(copy, error);
}

/* begin() and beginDistributed(), of a client or a reservation */
function begin(target, isDistributed, first, second) {
  const reservation = target instanceof Scope ? target : null;
  const { pool, isSQLite } = target.client;
  if (reservation !== null ? !reservation.isOpen : pool.isClosed) return Promise.reject(connectionClosed(pool));

  let options = first, callback = second;
  if (isDistributed) {
    if (typeof first !== 'string') return Promise.reject(invalidArgValue('name', first, 'must be a string'));
  } else if (typeof first === 'function') {
    callback = first;
    options = '';
  } else if (typeof first !== 'string') {
    return Promise.reject(invalidArgValue('options', first, 'must be a string'));
  }
  if (typeof callback !== 'function') return Promise.reject(invalidArgValue('fn', callback, 'must be a function'));
  if (isSQLite) {
    if (isDistributed) return Promise.reject(new Error('This adapter doesn\'t support distributed transactions.'));
    const mode = options.toUpperCase();
    if (mode === 'READONLY' || mode === 'READ') {
      return Promise.reject(new Error(`SQLite doesn't support '${options}' transaction mode. Use DEFERRED, IMMEDIATE, or EXCLUSIVE.`));
    }
  }

  const scope = new Scope(target.client, TRANSACTION, reservation, reservation && reservation.connection);
  scope.isDistributed = isDistributed;
  if (isDistributed) {
    try {
      checkName(options);
    } catch (error) {
      return Promise.reject(error);
    }
    scope.statements = { begin: 'BEGIN', commit: `PREPARE TRANSACTION '${options}'`, rollback: 'ROLLBACK' };
  } else {
    /* they become a part of the statement */
    if (!/^[A-Za-z ,]*$/.test(options)) {
      return Promise.reject(new Error('Transaction options can only contain letters, spaces, and commas.'));
    }
    scope.statements = { begin: options ? `BEGIN ${options}` : 'BEGIN', commit: 'COMMIT', rollback: 'ROLLBACK' };
  }
  return scope.promise(() => {
    /* whoever gives up the connection starts the callback, which is to run in the context of this call */
    const start = () => scope.runCallback(callback);
    if (reservation === null) {
      let inContext = null;
      pool.wait(true, (error, connection) => {
        if (error) return scope.settle(false, error);
        scope.connection = connection;
        connection.scope = scope;
        if (inContext === null) start();
        else inContext(start);
      });
      /* it has to wait for its connection */
      if (scope.connection === null) inContext = AsyncLocalStorage.snapshot();
    } else if (reservation.children.add(scope).size === 1) {
      start();
    } else {
      const inContext = AsyncLocalStorage.snapshot();
      scope.start = () => inContext(start);
    }
  });
}

/* It goes between single quotes. Where standard_conforming_strings is off, a backslash at its end leaves the statement
 * without its last quote, which the server refuses */
function checkName(name) {
  if (typeof name !== 'string') throw new Error('Distributed transaction name must be a string.');
  if (name.includes("'")) throw new Error('Distributed transaction name cannot contain single quotes.');
}

/* A reservation whose handle the program has dropped without release() */
const dropped = new FinalizationRegistry(scope => scope.release());

/* reserve(), from the pool whatever it is called on */
function reserve(client, options) {
  const { pool } = client;
  if (pool.isClosed) return Promise.reject(connectionClosed(pool));
  if (client.isSQLite) return Promise.reject(new Error('This adapter doesn\'t support connection reservation'));
  const signal = options?.signal;
  return new Promise((resolve, reject) => {
    let waiter, listener;
    const onAbort = () => {
      /* one that has its connection by now is the caller's to release */
      if (pool.giveUp(waiter)) reject(signal.reason);
    };
    if (signal !== undefined) {
      if (!(signal instanceof AbortSignal)) return reject(invalidArgType('options.signal', 'an instance of AbortSignal', signal));
      if (signal.aborted) return reject(signal.reason);
      /* unlike addEventListener(), also when another listener stops the event */
      listener = require('events').addAbortListener(signal, onAbort);
    }
    waiter = pool.wait(true, (error, connection) => {
      listener?.[Symbol.dispose]();
      if (error) return reject(error);
      const scope = new Scope(client, RESERVATION, null, connection);
      connection.scope = scope;
      const handle = makeHandle(scope);
      dropped.register(handle, scope, scope);
      resolve(handle);
    });
    /* a password function ran meanwhile, and can have done it */
    if (signal?.aborted) onAbort();
  });
}

let makeHandle;
function setMakeHandle(make) {
  makeHandle = make;
}

module.exports = { Scope, begin, reserve, checkName, setMakeHandle, RESERVATION };
