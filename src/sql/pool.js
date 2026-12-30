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

/* The connections of one client, and who gets them. Queries share connections, as evenly as they can; a reservation or
 * a transaction has one for itself */

const { AsyncLocalStorage } = require('async_hooks');
const { performance } = require('perf_hooks');
const { isPromise } = require('util').types;
const { postgresError, invalidArgValue } = require('./errors.js');
const { Request, ACTIVE } = require('./query.js');
const { Connection, invoke } = require('./connection.js');

/* The sockets outlive the call that made them dial: they do not run in its context, nor keep it */
const inNoContext = AsyncLocalStorage.snapshot();

const connectionClosed = () => postgresError('CONNECTION_CLOSED', 'Connection closed');

/* Dials, with the password that the options have or make. The server made what it compares with from the prepared
 * password (RFC 4013), or from the password as it is where it refused to prepare that. Which, only the server knows: where
 * the two differ and it refuses one, the other is tried. `isPrepared` is the one to begin with.
 * A subclass has opened(), ended(error), and retiring() */
class Dialer {
  constructor(settings, isPrepared) {
    this.settings = settings;
    this.isPrepared = isPrepared;
    /* whether the other form is another one and was not tried. Undefined until the password is known */
    this.hasOther = undefined;
    this.connection = null;
    this.isOpen = false;
    this.isOver = false;
  }

  dial() {
    try {
      let { password } = this.settings;
      if (typeof password === 'function') password = password();
      if (isPromise(password)) password.then(made => this.connect(made), error => this.closed(error));
      else this.connect(password);
    } catch (error) {
      this.failLater(error);
    }
  }
  connect(made) {
    if (this.isOver) return;
    try {
      const password = String(made || '');
      const prepared = /^[ -~]*$/.test(password) ? password : require('./auth.js').saslprep(password);
      this.hasOther ??= prepared !== password;
      this.connection = inNoContext(() => new Connection(this.settings, password, this.isPrepared ? prepared : password, this));
    } catch (error) {
      this.failLater(error);
    }
  }
  /* Nothing was dialed. Whoever called is not through yet */
  failLater(error) {
    queueMicrotask(() => this.closed(error));
  }

  connected() {
    if (this.isOver) return this.connection?.close();
    this.isOpen = true;
    this.opened();
  }
  closed(error) {
    if (this.isOver) return;
    const { connection } = this;
    this.connection = null;
    if (!this.isOpen) {
      if (connection?.isSASL && this.pool) this.pool.scramCache = null;
      if (this.hasOther && error?.errno === '28P01' && connection?.isSASL) {
        this.hasOther = false;
        this.isPrepared = !this.isPrepared;
        return this.dial();
      }
      if (this.willRetry(error)) return;
    }
    this.isOver = true;
    /* a password function can throw anything */
    this.ended(error || connectionClosed());
  }
  willRetry() {
    return false;
  }
}

const RESERVED = 1, RETIRING = 2;

class PooledConnection extends Dialer {
  constructor(pool) {
    super(pool.settings, pool.isPrepared === true);
    this.pool = pool;
    this.flags = 0;
    /* how many queries it has, 1 for a reservation */
    this.load = 0;
    /* the reservation or transaction that has it */
    this.scope = null;
    this.dialedAt = performance.now();
    this.attempts = 0;
    this.retryTimer = null;
  }

  opened() {
    this.pool.opened(this);
  }
  ended(error) {
    this.flags = 0;
    this.pool.ended(this, error);
  }
  /* Its maxLifetime is over, and it is busy: it closes when it is not */
  retiring() {
    this.flags |= RETIRING;
    this.pool.ready.delete(this);
  }
  retire() {
    this.retiring();
    if (this.load === 0) this.connection.close();
  }

  /* A server that hangs up in the login is most often one that is starting, or a proxy that is up before it. It is
   * tried again as long as somebody waits. One that is not there at all is an error at once, for who probes for it, and
   * so is whatever the server says */
  willRetry(error) {
    if (error?.code !== 'ERR_POSTGRES_CONNECTION_FAILED' || !this.mayRetry()) return false;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.mayRetry()) return this.dial();
      this.isOver = true;
      this.ended(error);
    }, Math.min(20 * 2 ** ++this.attempts, 1000));
    return true;
  }
  mayRetry() {
    const { pool, settings: { connectionTimeout = 30000 } } = this;
    return !pool.isClosed && pool.first !== null && performance.now() - this.dialedAt < connectionTimeout;
  }

  destroy() {
    clearTimeout(this.retryTimer);
    this.connection?.close();
    /* it waited for a password, or to try again */
    if (!this.isOver) {
      this.isOver = true;
      this.ended(connectionClosed());
    }
  }

  /* A query is over (Request.keptBy()) */
  settled() {
    this.pool.release(this);
  }
}

/* In line for a connection, between the queries. `done(error, connection)` is called once */
class Waiter {
  constructor(isReservation, done) {
    this.isReservation = isReservation;
    this.done = done;
    this.next = null;
  }
}

class Pool {
  constructor(settings) {
    this.settings = settings;
    /* all that are dialed or open */
    this.connections = [];
    /* the open ones that take more queries */
    this.ready = new Set();
    /* Requests and Waiters, the oldest first, and how many */
    this.first = null;
    this.last = null;
    this.waiting = 0;
    /* queries and reservations that have a connection */
    this.running = 0;
    /* Only the WeakMap key lives here. Drop it on a failed login or close. */
    this.scramCache = null;
    /* which form of the password logged in last, undefined before the first time (Dialer) */
    this.isPrepared = undefined;
    /* one login finds that out, and nothing else is dialed meanwhile */
    this.isHeld = false;
    /* the most connections it had open since a dial failed, when that was, and how often it has asked for one more since
     * the last login */
    this.most = 0;
    this.refusedAt = -Infinity;
    this.tries = 0;

    this.closing = null;
    this.isGone = false;
    /* close({ timeout: 0 }): the caller gave up on what waits */
    this.isGivenUp = false;
    this.closeTimers = [];
    this.listener = null;
    this.inContext = settings.onconnect || settings.onclose ? AsyncLocalStorage.snapshot() : null;
  }

  /* An error that the client itself makes, as the SQLite one makes its own */
  error(code, message) {
    return postgresError(code, message);
  }

  get isClosed() {
    return this.closing !== null;
  }
  get isConnected() {
    return this.connections.some(({ isOpen }) => isOpen);
  }
  flush() {
    for (const { connection, isOpen } of this.connections) {
      if (isOpen) connection.flush();
    }
  }

  /* onconnect and onclose run in the context that the client was made in */
  tell(callback, error) {
    if (callback) invoke(() => this.inContext(() => callback.call(this.settings, error)));
  }

  /* ---- In line ---- */

  run(request) {
    if (this.isClosed) return request.fail(connectionClosed());
    request.waiting = true;
    this.add(request);
  }
  wait(isReservation, done) {
    const waiter = new Waiter(isReservation, done);
    if (this.isClosed) done(connectionClosed(), null);
    else this.add(waiter);
    return waiter;
  }
  add(waiter) {
    waiter.next = null;
    if (this.last === null) this.first = waiter;
    else this.last.next = waiter;
    this.last = waiter;
    this.waiting++;
    if (this.ready.size > 0) this.serve();
    if (this.first !== null) this.dial(this.ready.size === 0);
  }
  remove(waiter, before) {
    if (before === null) this.first = waiter.next;
    else before.next = waiter.next;
    if (this.last === waiter) this.last = before;
    waiter.next = null;
    this.waiting--;
  }
  /* False for one that does not wait any more */
  giveUp(waiter) {
    for (let before = null, other = this.first; other !== null; before = other, other = other.next) {
      if (other === waiter) {
        this.remove(waiter, before);
        /* those behind it may have waited for it */
        this.serve();
        this.closeIfDone();
        return true;
      }
    }
    return false;
  }
  refuseAll(error) {
    let waiter = this.first;
    this.first = this.last = null;
    this.waiting = 0;
    while (waiter !== null) {
      const { next } = waiter;
      waiter.next = null;
      if (waiter instanceof Request) {
        waiter.waiting = false;
        if (this.isGivenUp) waiter.quiet();
        waiter.fail(error);
      } else {
        waiter.done(error, null);
      }
      waiter = next;
    }
  }

  /* The ready connection with the fewest queries, if fewer than `limit`. The `setAside` that will be idle first are left
   * to the reservations that wait in front */
  leastBusy(limit, setAside) {
    let found;
    if (setAside === 0) {
      for (const connection of this.ready) {
        if (found === undefined || connection.load < found.load) {
          found = connection;
          if (found.load === 0) break;
        }
      }
    } else {
      found = [...this.ready].sort((a, b) => a.load - b.load)[setAside];
    }
    return found !== undefined && found.load < limit ? found : null;
  }

  serve() {
    while (this.serveNext());
  }
  /* The oldest one that can have a connection now. All is counted before it is called, for it can call back */
  serveNext() {
    let ahead = 0;
    /* with as many reservations in front as there are connections, nobody can */
    for (let before = null, waiter = this.first; waiter !== null && ahead < this.connections.length; before = waiter, waiter = waiter.next) {
      const isReservation = waiter instanceof Waiter && waiter.isReservation;
      let connection = null;
      if (isReservation) {
        if (ahead++ === 0) connection = this.leastBusy(1, 0);
        if (connection === null) continue;
      } else {
        /* An even share for each of the `max` connections. A dial on its way is for a reservation in front, and one
         * connection is to run dry for each without */
        connection = this.leastBusy(Math.ceil((this.waiting + this.running) / this.settings.max),
          ahead === 0 ? 0 : Math.max(ahead - this.dialing, 0));
        if (connection === null) return false;
      }
      this.remove(waiter, before);
      connection.load++;
      this.running++;
      if (waiter instanceof Request) {
        waiter.waiting = false;
        waiter.keptBy(connection);
        runOn(connection, waiter);
      } else {
        if (isReservation) {
          connection.flags |= RESERVED;
          this.ready.delete(connection);
          connection.connection.hold(true);
        }
        waiter.done(null, connection);
      }
      return true;
    }
    return false;
  }

  /* A query or a reservation is over */
  release(connection) {
    connection.load--;
    this.running--;
    const wasReserved = connection.flags & RESERVED;
    if (wasReserved) {
      connection.flags &= ~RESERVED;
      /* which can be its end */
      connection.connection.hold(false);
    }
    if (this.closeIfDone() || connection.isOver) return;
    /* With one connection a transaction by hand is in order (Request.build()) */
    if ((wasReserved || this.settings.max !== 1) && connection.connection.inTransaction) {
      /* Nobody gets the transaction that it was left in. What is written behind already may end it */
      this.ready.delete(connection);
      if (connection.load === 0) connection.retire();
      return;
    }
    if (connection.flags & RETIRING) return connection.retire();
    this.ready.add(connection);
    if (this.first !== null) this.serve();
  }

  /* ---- Dialing ---- */

  get dialing() {
    let dialing = 0;
    for (const { isOpen } of this.connections) {
      if (!isOpen) dialing++;
    }
    return dialing;
  }

  /* With nothing ready the pool starts: it dials until it has `max`. Otherwise one for each that waits and that no dial
   * on its way is for: up to as many as it has had since a dial failed, and one more when some time has passed since,
   * which doubles with every try */
  dial(isStart) {
    const pause = Math.min(20 * 2 ** this.tries, 1000);
    const limit = isStart ? 0 : this.most + (performance.now() - this.refusedAt < pause ? 0 : 1);
    const { connections } = this;
    while (!this.isHeld && !this.isClosed && connections.length < this.settings.max
      && (isStart || (connections.length < limit && this.dialing < this.waiting))) {
      const connection = new PooledConnection(this);
      connections.push(connection);
      if (!isStart && connections.length > this.most) this.tries++;
      connection.dial();
      if (connection.hasOther && this.isPrepared === undefined) this.isHeld = true;
    }
  }

  opened(connection) {
    this.isPrepared = connection.isPrepared;
    this.most = Math.max(this.most, this.connections.length - this.dialing);
    this.tries = 0;
    this.refusedAt = -Infinity;
    this.ready.add(connection);
    if (this.isHeld) {
      this.isHeld = false;
      this.dial(true);
    }
    this.tell(this.settings.onconnect, null);
    this.serve();
    /* the server has room for more */
    if (this.first !== null) this.dial(false);
  }

  ended(connection, error) {
    const { connections } = this;
    const wasOpen = connection.isOpen;
    connection.isOpen = false;
    connections.splice(connections.indexOf(connection), 1);
    if (connections.length === 0) this.isHeld = false;
    this.ready.delete(connection);
    if (!wasOpen) {
      this.most = connections.length - this.dialing;
      this.refusedAt = performance.now();
    }
    connection.scope?.lost(error);
    if (this.isGone) {
      if (!wasOpen) return;
    } else if (this.first !== null) {
      /* They have nothing to do with a connection that was open, and get another. A dial that failed is their failure only
       * when there is nothing left to wait for */
      if (wasOpen) {
        this.serve();
        if (this.first !== null) this.dial(this.ready.size === 0);
      }
      if (connections.length === 0) this.refuseAll(error);
      this.closeIfDone();
    }
    this.tell(this.settings.onclose, error);
  }

  /* ---- The end ---- */

  closeIfDone() {
    if (this.closing !== null && this.first === null && this.running === 0) this.tearDown();
    return this.isGone;
  }
  tearDown() {
    if (this.isGone) return;
    this.isGone = true;
    this.closeTimers.forEach(clearTimeout);
    if (this.first !== null) this.refuseAll(connectionClosed());
    for (const connection of this.connections.slice()) connection.destroy();
    this.closing.resolve();
  }

  /* Lets what runs and waits finish, for `timeout` seconds. Another call can only bring the end forward */
  async close(options) {
    const timeout = closeTimeout(options);
    if (this.closing === null) {
      this.scramCache = null;
      const closing = this.closing = {};
      closing.promise = new Promise(resolve => {
        closing.resolve = resolve;
      });
      this.listener?.close();
      this.closeIfDone();
    }
    if (timeout === 0) {
      this.isGivenUp = true;
      this.tearDown();
    } else if (timeout !== undefined && !this.isGone) {
      this.closeTimers.push(setTimeout(() => this.tearDown(), timeout).unref());
    }
    return this.closing.promise;
  }
}

/* Runs `request` on a connection that it or its scope has */
function runOn(pooled, request) {
  try {
    if (pooled === null || !pooled.isOpen) throw request.client.pool.error('CONNECTION_CLOSED', 'Connection closed');
    request.status |= ACTIVE;
    pooled.connection.run(request);
  } catch (error) {
    request.fail(error);
  }
}

/* In milliseconds. Undefined without one */
function closeTimeout(options) {
  const timeout = options?.timeout;
  if (timeout == null) return undefined;
  const seconds = Number(timeout);
  if (!(seconds >= 0 && seconds <= 2 ** 31)) {
    throw invalidArgValue('options.timeout', seconds, 'must be a non-negative integer less than 2^31');
  }
  return Math.min(seconds * 1000, 2 ** 31 - 1);
}

module.exports = { Pool, Dialer, runOn, closeTimeout, connectionClosed };
