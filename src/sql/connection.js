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

/* One session with the server: the login, the queries on their way, and the replies to them (the protocol 3.0, "Message
 * Flow" in the manual of PostgreSQL). Queries wait in one list, in the order they came; those at its start are written.
 * A query that the server has not seen yet is prepared: Parse with Describe goes alone, for the types of its
 * parameters say how the values are written, and its columns how the rows are read. A query that is prepared is
 * written behind those on their way (pipelining) */

const { performance } = require('perf_hooks');
const { PostgresError, postgresError } = require('./errors.js');
const { SQLResultArray, cancelled, CANCELLED } = require('./query.js');
const { Undecodable, MALFORMED, isBinary, readFrom, decoderOf, MAX_COLUMNS } = require('./decode.js');
const { Writer, typeOf, needsTypes, convert, tailOf } = require('./encode.js');
const { Transport } = require('./transport.js');
const { ownString } = require('../express/lib/cached.js');

/* The states of a connection */
const CONNECTING = 0, STARTED = 1, CONNECTED = 2, CLOSED = 3;
/* The phases of a request. UNWRITTEN: in the list. DESCRIBING: its Parse is on its way, its values are not. BOUND: they
 * are. RUNNING: the server has accepted them. ANSWERED: with a result, or more to come. OVER */
const UNWRITTEN = 1, DESCRIBING = 2, BOUND = 3, RUNNING = 4, ANSWERED = 5, OVER = 6;

/* A connection writes this much before it waits for the socket */
const FULL = 65536;
const MAX_PARAMETERS = 65535;
const MAX_DELAY = 2 ** 31 - 1;
const CANCEL_TIMEOUT = 5000;
const STILL_RUNS = 'The server has received the query and may still run it. Its result is discarded.';
const SYNC = Buffer.from([83, 0, 0, 0, 4]);
const NO_COLUMNS = tailOf([]);

function readError(code) {
  return postgresError(code, 'Failed to read data');
}

/* 1s, 1.5s, 2m30s */
function duration(ms) {
  let text = '';
  for (const [unit, name] of [[31536000000, 'y'], [604800000, 'w'], [86400000, 'd'], [3600000, 'h'], [60000, 'm']]) {
    if (ms >= unit) {
      text += Math.floor(ms / unit) + name;
      ms %= unit;
      if (ms === 0) return text;
    }
  }
  const [unit, name] = ms >= 1000 ? [1000, 's'] : ms >= 1 ? [1, 'ms'] : [0.001, 'us'];
  const tenths = Math.floor(ms / unit * 10);
  return `${text}${Math.floor(tenths / 10)}${tenths % 10 ? '.' + tenths % 10 : ''}${name}`;
}

/* A callback of the program. What it throws is no matter of the connection: it is an uncaught exception */
function invoke(callback, ...args) {
  try {
    callback(...args);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}

/* result.statement */
function describe(text, types, fields) {
  return {
    string: text,
    types: Array.from(types),
    columns: fields.map(({ name, type, table, number }) => ({ name, type, table, number })),
  };
}
class Description {
  constructor(text, types, fields) {
    this.text = text;
    this.types = types;
    this.fields = fields;
    this.made = null;
  }
  description() {
    return this.made ??= describe(this.text, this.types, this.fields);
  }
}

/* The columns of a result, with what follows the values in Bind, without and with raw(), and what reads the rows, for each
 * mode in text and in the binary form. Null until one is needed */
const columnsOf = fields => ({ fields, tails: [null, null], decoders: new Array(6).fill(null) });
const NOTHING = columnsOf([]);

/* By their description, for the statements of all connections. Without prepared statements each query has them described
 * again. No more than so many, and of MAX_COLUMNS columns together */
const MAX_DESCRIBED = 500;
const described = new Map();
let columnsDescribed = 0;

/* A text with the types declared for its parameters. `name` is empty for a statement that one query uses only */
const NEW = 0, PARSING = 1, READY = 2, REFUSED = 3;
const NO_TYPES = [];
class Statement {
  constructor(name, text, declared) {
    this.name = name;
    this.text = text;
    this.declared = declared;
    this.status = NEW;
    /* as the server has them, once it has said */
    this.types = NO_TYPES;
    this.columns = NOTHING;
    this.error = null;
    this.made = null;
    /* how many requests have it, when the last one took it, and which of that Statements.evict() has seen */
    this.users = 0;
    this.usedAt = this.seenAt = 0;
  }
  setColumns(columns) {
    this.columns = columns;
    this.made = null;
  }

  /* Whether it is the one for parameters of these types. The server chose where none was declared */
  accepts(types) {
    const { declared } = this;
    if (types.length !== declared.length) return false;
    for (let i = 0; i < types.length; i++) {
      const type = types[i];
      if (type !== -1 && type !== declared[i] && !(declared[i] <= 0 && (type === 0 || this.types[i] === type))) return false;
    }
    return true;
  }

  get parameterTypes() {
    return this.types.length === 0 ? this.declared : this.types;
  }

  tail(raw, bigint) {
    return this.columns.tails[raw ? 1 : 0] ??= this.makeTail(raw, bigint);
  }
  makeTail(raw, bigint) {
    const formats = this.columns.fields.map(({ type }) => isBinary(type, raw, bigint));
    return formats.includes(true) ? tailOf(formats) : NO_COLUMNS;
  }

  description() {
    return this.made ??= describe(this.text, this.types, this.columns.fields);
  }
}

/* The statements that the server keeps for this session, by their text. One with a join and ten columns takes some 40 kB
 * of its memory, so one that was not used for long makes room */
const MAX_STATEMENTS = 1024;
class Statements {
  constructor() {
    this.byText = new Map();
    this.size = 0;
    this.clock = 0;
    this.lastName = 0;
    /* what the server still has and nobody will ask for */
    this.dropped = [];
  }

  find(text, types) {
    const variants = this.byText.get(text);
    if (variants === undefined) return undefined;
    for (const statement of variants) {
      if (statement.accepts(types)) return statement;
    }
    return undefined;
  }
  add(text, declared) {
    /* kept as long as the connection: the text must not keep the larger string it was cut from */
    text = ownString(text);
    const statement = new Statement(`P${this.lastName++}`, text, declared);
    const variants = this.byText.get(text);
    if (variants === undefined) this.byText.set(text, [statement]);
    else variants.push(statement);
    this.size++;
    return statement;
  }
  remove(statement) {
    const variants = this.byText.get(statement.text);
    const index = variants === undefined ? -1 : variants.indexOf(statement);
    if (index === -1) return false;
    if (variants.length === 1) this.byText.delete(statement.text);
    else variants.splice(index, 1);
    this.size--;
    return true;
  }
  /* For one that the server has */
  drop(statement) {
    if (this.remove(statement)) this.dropped.push(statement);
  }

  /* In place of one that the server lost, or whose columns have changed */
  renew(stale) {
    this.drop(stale);
    const same = this.byText.get(stale.text)?.find(({ declared }) => declared.every((type, i) => type === stale.declared[i]));
    if (same !== undefined) {
      if (same.status === NEW) return same;
      this.drop(same);
    }
    return this.add(stale.text, stale.declared);
  }

  /* One to close on the server, never one that a request has */
  evict() {
    const index = this.dropped.findIndex(({ users }) => users === 0);
    if (index !== -1) return this.dropped.splice(index, 1)[0];
    if (this.size <= MAX_STATEMENTS) return undefined;
    /* The texts are in the order in which they came. One whose statement was used since goes to the end instead of being
     * looked at every time: what is first is used longest ago, or nearly */
    let left = this.byText.size * 2;
    for (const [text, variants] of this.byText) {
      /* all have a request */
      if (left-- === 0) return undefined;
      const oldest = variants.find(({ users, usedAt, seenAt }) => users === 0 && usedAt === seenAt);
      if (oldest !== undefined) {
        this.remove(oldest);
        return oldest;
      }
      for (const statement of variants) statement.seenAt = statement.usedAt;
      this.byText.delete(text);
      this.byText.set(text, variants);
    }
  }
}

/* Whether the first keyword is COPY, behind whitespace, comments and empty statements */
function isCopy(text) {
  const first = text.charCodeAt(0);
  /* a letter other than C */
  if (first > 64 && (first | 32) !== 99) return false;
  let i = 0;
  for (;;) {
    const c = text.charCodeAt(i);
    if ((c >= 9 && c <= 13) || c === 32 || c === 59) {
      i++;
    } else if (text.startsWith('--', i)) {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
    } else if (text.startsWith('/*', i)) {
      let depth = 0;
      do {
        if (i >= text.length) return false;
        if (text.startsWith('/*', i)) depth++, i += 2;
        else if (text.startsWith('*/', i)) depth--, i += 2;
        else i++;
      } while (depth > 0);
    } else {
      return /^copy(?![\w$\u0080-\uffff])/i.test(text.slice(i, i + 5));
    }
  }
}

/* The fields of ErrorResponse */
const ERROR_FIELDS = {
  __proto__: null,
  S: 'severity', V: 'severity', C: 'errno', M: 'message', D: 'detail', H: 'hint', P: 'position', p: 'internalPosition',
  q: 'internalQuery', W: 'where', s: 'schema', t: 'table', c: 'column', d: 'dataType', n: 'constraint', F: 'file',
  L: 'line', R: 'routine',
};
function serverError(fields) {
  return new PostgresError(fields.message ?? '', {
    ...fields, code: fields.errno === '42601' ? 'ERR_POSTGRES_SYNTAX_ERROR' : 'ERR_POSTGRES_SERVER_ERROR',
  });
}
const isFatal = severity => severity === 'FATAL' || severity === 'PANIC';

/* The commands whose tag ends with a number of rows, and whether it counts rows written */
const COMMANDS = {
  __proto__: null, INSERT: true, DELETE: true, UPDATE: true, MERGE: true, SELECT: false, MOVE: false, FETCH: false, COPY: false,
};

class Connection {
  /* `settings` are those of the client. `user` hears connected(), closed(error) once, and retiring() when maxLifetime is
   * over while it is busy: it is to be given no more work then */
  constructor(settings, password, scramPassword, user) {
    this.settings = settings;
    this.password = password;
    this.scramPassword = scramPassword;
    this.user = user;
    this.state = CONNECTING;
    this.isUnnamed = !settings.prepare;

    /* the requests: first to last, the first that is not written, and the last that is */
    this.head = null;
    this.tail = null;
    this.unwritten = null;
    this.lastWritten = null;
    /* on their way: one that nothing may be written behind, and those that something may */
    this.isAlone = false;
    this.pipelined = 0;
    this.isPreparing = false;
    this.isAdvancing = false;
    this.statements = new Statements();
    this.transaction = 73; /* I: none */

    this.writer = null;
    this.isFlushing = false;
    /* a message that has not come in whole: its bytes so far, in memory of its size once that is known */
    this.partial = null;
    this.received = 0;
    this.isReading = false;
    this.isConnectedPending = false;

    this.hasPassword = false;
    this.isAuthenticated = false;
    this.scram = null;
    this.isSASL = false;
    this.key = null;
    this.cancelling = null;

    this.onNotification = null;
    this.isKept = false;
    this.isRef = true;
    this.isHeld = false;
    this.copied = null;
    this.copiedLength = 0;
    this.end = 0;
    this.isPaused = false;

    const { connectionTimeout = 30000, idleTimeout = 0, maxLifetime = 0 } = settings;
    this.connectionTimeout = Math.min(connectionTimeout, MAX_DELAY);
    this.idleTimeout = Math.min(idleTimeout, MAX_DELAY);
    this.maxLifetime = Math.min(maxLifetime, MAX_DELAY);
    this.timer = null;
    this.lifeTimer = null;
    this.isTooOld = false;
    this.idleSince = 0;

    this.transport = new Transport(settings, this);
    this.startConnectionTimer();
  }

  /* ---- The socket ---- */

  startConnectionTimer() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.connectionTimeout === 0) return;
    this.timer = setTimeout(() => {
      const stage = this.state === STARTED ? ' (sent startup message, but never received response)' : '';
      this.fail(postgresError('CONNECTION_TIMEOUT', `Connection timeout after ${duration(this.connectionTimeout)}${stage}`));
    }, this.connectionTimeout);
  }

  opened() {
    this.startConnectionTimer();
    if (this.maxLifetime !== 0) {
      this.lifeTimer = setTimeout(() => this.onLifetime(), this.maxLifetime);
      this.lifeTimer.unref();
    }
    this.state = STARTED;
    const { username, database, query } = this.settings;
    const writer = this.out();
    const start = writer.start(0);
    writer.reserve(4);
    writer.int32(196608);
    /* the style of dates is the one that decode.js reads, whatever the configuration of the server says */
    for (const text of ['user', username, 'database', database || username, 'client_encoding', 'UTF8', 'DateStyle', 'ISO, MDY']) {
      writer.cstring(text);
    }
    writer.text(query);
    writer.cstring('');
    writer.end(start);
    this.flush();
  }
  notEncrypted(isRefused) {
    this.fail(isRefused ? postgresError('TLS_NOT_AVAILABLE', 'Server does not support SSL') : readError('UNEXPECTED_MESSAGE'));
  }
  refused() {
    this.fail(postgresError('CONNECTION_REFUSED', 'Failed to connect'));
  }
  failed(error) {
    this.fail(error);
  }
  closed() {
    this.fail(this.state < CONNECTED
      ? postgresError('CONNECTION_FAILED', 'Connection closed before the connection was established')
      : postgresError('CONNECTION_CLOSED', 'Connection closed'));
  }

  /* What is written in one turn goes out together */
  out() {
    if (!this.isFlushing) {
      this.isFlushing = true;
      process.nextTick(flushLater, this);
    }
    return this.writer ??= Writer.take();
  }
  flush() {
    const { writer } = this;
    if (writer === null || writer.length === 0 || this.transport.isBlocked || this.state === CLOSED) return;
    this.writer = null;
    this.transport.write(writer);
  }
  drained() {
    this.advance();
    this.flush();
    const request = this.head;
    if (!this.transport.isBlocked && request !== null && !request.discard) request.copy?.drained();
    this.updateRef();
  }

  fail(error) {
    if (this.state === CLOSED) return;
    this.state = CLOSED;
    clearTimeout(this.timer);
    clearTimeout(this.lifeTimer);
    this.transport.destroy();
    this.writer = this.partial = this.copied = null;
    const { cancelling } = this;
    this.user.closed(error);
    for (let request = this.head; request !== null; request = this.head) {
      this.leave(request);
      request.fail(request.error ?? error);
    }
    cancelling?.end();
  }
  close() {
    this.fail(postgresError('CONNECTION_CLOSED', 'Connection closed'));
  }

  /* ---- Idle, old, and whether the process waits for it ---- */

  get isBusy() {
    return this.head !== null || this.cancelling !== null;
  }
  updateRef() {
    if (this.state !== CONNECTED) return;
    /* what a paused COPY TO STDOUT waits for is in this process */
    const isRef = this.isKept || (!this.isPaused && (this.isBusy || this.transport.isBlocked));
    if (isRef === this.isRef) return;
    this.isRef = isRef;
    if (isRef) this.transport.socket.ref();
    else this.transport.socket.unref();
  }
  keep() {
    this.isKept = true;
    this.updateRef();
  }
  /* A reservation or a transaction has it: it is busy with nothing on its way too */
  hold(isHeld) {
    this.isHeld = isHeld;
    if (!isHeld) this.onIdle();
  }

  onIdle() {
    if (this.state !== CONNECTED || this.isHeld || this.isBusy) return;
    if (this.isTooOld) return this.endLife();
    if (this.idleTimeout === 0) return;
    this.idleSince = performance.now();
    if (this.timer === null) this.startIdleTimer(this.idleTimeout);
  }
  startIdleTimer(delay) {
    this.timer = setTimeout(() => {
      this.timer = null;
      /* it starts again when the connection is idle again */
      if (this.isHeld || this.isBusy) return;
      const left = this.idleTimeout - (performance.now() - this.idleSince);
      if (left > 0.5) this.startIdleTimer(Math.ceil(left));
      else this.fail(postgresError('IDLE_TIMEOUT', `Idle timeout reached after ${duration(this.idleTimeout)}`));
    }, delay);
    this.timer.unref();
  }
  onLifetime() {
    if (this.state !== CONNECTED || !(this.isHeld || this.isBusy)) return this.endLife();
    this.isTooOld = true;
    this.user.retiring();
  }
  endLife() {
    this.fail(postgresError('LIFETIME_TIMEOUT', `Max lifetime timeout reached after ${duration(this.maxLifetime)}`));
  }

  /* Also while a query that the caller has seen rejected can still change it */
  get inTransaction() {
    return this.transaction !== 73 || (this.head !== null && this.head.discard);
  }

  /* ---- Requests ---- */

  run(request) {
    const { text, parameters } = request;
    let types = NO_TYPES;
    if (!request.isSimple) {
      const count = parameters.length;
      if (count > 0) {
        types = new Array(count);
        for (let i = 0; i < count; i++) types[i] = typeOf(parameters[i]);
      }
      request.described = !this.isUnnamed || needsTypes(parameters);
      /* behind a COPY FROM STDIN the server would take whatever is written for data, and nothing is written behind a
       * simple query. A COPY takes no parameters */
      if (isCopy(text)) {
        types = NO_TYPES;
        request.isSimple = true;
      }
      if (count > MAX_PARAMETERS) {
        throw postgresError('TOO_MANY_PARAMETERS',
          'query has too many parameters - the PostgreSQL wire protocol supports a maximum of 65535 parameters per query. Try reducing your batch size.',
          'Reduce the number of rows in your batch insert so that total_rows * columns_per_row does not exceed 65535.');
      }
    }
    /* a toString() of the values may have done either */
    if (request.status & CANCELLED) throw cancelled();
    if (this.state !== CONNECTED) throw postgresError('CONNECTION_CLOSED', 'Connection closed');

    let statement;
    if (request.isSimple || this.isUnnamed) {
      statement = new Statement('', text, types);
      if (request.isSimple) statement.status = PARSING;
    } else {
      statement = this.statements.find(text, types) ?? this.statements.add(text, types);
      statement.usedAt = ++this.statements.clock;
    }
    statement.users++;
    request.statement = statement;
    request.connection = this;
    request.phase = UNWRITTEN;
    request.next = null;
    if (this.tail === null) this.head = request;
    else this.tail.next = request;
    this.tail = request;
    this.unwritten ??= request;
    this.advance();
    if (!this.isRef) this.updateRef();
  }

  /* Out of the list: the head, or one that is not written */
  leave(request) {
    if (request.connection !== this) return false;
    request.connection = null;
    request.phase = OVER;
    request.statement.users--;
    const { next } = request;
    if (this.head === request) {
      this.head = next;
      if (next === null) this.tail = null;
    } else {
      let before = this.head;
      while (before.next !== request) before = before.next;
      before.next = next;
      if (next === null) this.tail = before;
    }
    if (this.unwritten === request) this.unwritten = next;
    if (this.lastWritten === request) this.lastWritten = null;
    return true;
  }
  rejectUnwritten(request, error) {
    if (this.leave(request)) request.fail(error);
  }
  /* The caller hears of it now. It stays where it is until the server has answered it, for the answers have no names */
  rejectInFlight(request, error) {
    if (request.discard) return;
    request.discard = true;
    request.rows = null;
    request.fail(error);
  }

  /* Writes what can be written, in order */
  advance() {
    if (this.isAdvancing || this.unwritten === null) return;
    this.isAdvancing = true;
    while (this.state === CONNECTED && !this.transport.isBlocked && this.cancelling === null && this.writeNext()) {
      if (this.writer !== null && this.writer.length >= FULL) this.flush();
    }
    this.isAdvancing = false;
  }

  writeNext() {
    const request = this.unwritten;
    if (request === null || request.phase === DESCRIBING) return false;
    /* that one is still to be stopped, which a request behind it would be hit by (stopHead()) */
    if (this.lastWritten !== null && this.lastWritten.cancelWanted) return false;
    const { statement } = request;
    const isOnWay = this.isAlone || this.pipelined > 0;
    if (request.isSimple) {
      if (isOnWay) return false;
      if (!this.write(request, writer => writer.message(81, request.text))) return true;
      this.isAlone = true;
      this.written(request, RUNNING);
      return true;
    }
    switch (statement.status) {
      case READY: {
        if (isOnWay && (this.isAlone || this.isUnnamed || this.isPreparing)) return false;
        if (!this.stage(request)) return true;
        request.binary = !this.isUnnamed && statement.columns.fields.length > 0;
        const isWritten = this.isUnnamed ? this.write(request, writer => {
          writer.parse('', statement.text, statement.declared);
          this.bind(writer, request);
        }) : this.write(request, this.bind);
        if (!isWritten) return true;
        this.pipelined++;
        this.written(request, BOUND);
        return true;
      }
      case NEW: {
        if (isOnWay) return false;
        const isDescribed = request.described && statement.declared.length > 0;
        if (!isDescribed && !this.stage(request)) return true;
        const isWritten = this.write(request, writer => {
          if (!this.isUnnamed) {
            for (let old = this.statements.evict(); old !== undefined; old = this.statements.evict()) writer.statement(67, old.name);
          }
          writer.parse(statement.name, statement.text, statement.declared);
          writer.statement(68, statement.name);
          if (isDescribed) writer.raw(SYNC);
          else this.bind(writer, request);
        });
        if (!isWritten) return true;
        statement.status = PARSING;
        this.isPreparing = true;
        if (isDescribed) {
          request.phase = DESCRIBING;
        } else {
          this.pipelined++;
          this.written(request, BOUND);
        }
        return true;
      }
      case REFUSED:
        this.rejectUnwritten(request, statement.error());
        return true;
      default:
        return false;
    }
  }
  written(request, phase) {
    request.phase = phase;
    this.lastWritten = request;
    this.unwritten = request.next;
  }

  /* False where the values did not become a message: then nothing of it is sent, and the request is rejected */
  write(request, put) {
    const writer = this.out();
    const { length } = writer;
    try {
      put.call(this, writer, request);
      return true;
    } catch (error) {
      writer.length = length;
      this.rejectUnwritten(request, error);
      return false;
    }
  }
  bind(writer, request) {
    const { statement, staged, binary, mode } = request;
    const start = writer.bind(statement.name, statement.parameterTypes, staged);
    const tail = binary ? statement.tail(mode === 2, (request.flags & 4) !== 0) : NO_COLUMNS;
    writer.raw(tail);
    /* Bind ends where Execute begins */
    writer.length -= 15;
    writer.end(start);
    writer.length += 15;
  }
  /* False where code of the program ran, which can have done anything, or threw */
  stage(request) {
    if (request.staged !== null) return true;
    const { parameters } = request;
    request.staged = parameters;
    if (parameters.length === 0) return true;
    try {
      request.staged = convert(parameters, request.statement.parameterTypes, !this.isUnnamed);
    } catch (error) {
      this.rejectUnwritten(request, error);
      return false;
    }
    return request.staged === parameters;
  }

  /* ---- Cancelling ---- */

  cancel(request) {
    if (request.discard) return;
    const { phase } = request;
    if (phase === UNWRITTEN) {
      this.rejectUnwritten(request, cancelled());
      /* what waited behind it may not have to any more */
      this.advance();
      this.updateRef();
      return this.onIdle();
    }
    request.cancelWanted = true;
    if (this.isPaused && request === this.head) this.pause(false);
    this.stopHead();
    /* the server answers a request that it is asked to stop with an error. Its Bind is never written while it is
     * described, but the server can wait for a lock in a Parse too */
    if (phase === DESCRIBING) this.rejectInFlight(request, cancelled());
    else if (request.cancelWanted) this.rejectInFlight(request, cancelled(STILL_RUNS));
  }

  /* The request to stop names the session, not the query: the server stops what it is at when the request comes, the
   * first in the list or what is written behind it by then. So none is sent while somebody waits for one that is
   * written, and nothing is written until the server has dealt with it */
  stopHead() {
    const { head } = this;
    if (head === null || !head.cancelWanted || head.phase === UNWRITTEN || this.cancelling !== null || this.key === null) return;
    for (let request = head; request !== this.unwritten && request !== null; request = request.next) {
      if (!request.cancelWanted) return;
    }
    if (this.state !== CONNECTED || (!this.settings.path && this.transport.peer.hostname === undefined)) return;
    head.cancelWanted = false;
    this.cancelling = new CancelRequest(this, head);
  }
  onCancelled(request, wasSent) {
    this.cancelling = null;
    if (this.state !== CONNECTED) return;
    if (!wasSent && request === this.head && request.phase !== UNWRITTEN) this.rejectInFlight(request, cancelled(STILL_RUNS));
    this.stopHead();
    this.advance();
    this.updateRef();
    this.onIdle();
  }

  /* ---- Replies ---- */

  data(bytes, view, length) {
    this.isReading = true;
    try {
      let pos = 0;
      if (this.partial !== null) pos = this.complete(bytes, length);
      if (this.partial === null && pos < length) {
        pos = this.read(bytes, view, pos, length);
        if (pos < length && this.state !== CLOSED) this.keepPartial(bytes, view, pos, length);
      }
    } catch (error) {
      /* A throw in read() skips the release of the message there */
      this.bytes = this.view = null;
      readFrom(null, null, 0);
      this.fail(error);
    }
    this.isReading = false;
    if (this.state === CLOSED) return;
    this.stopHead();
    if (this.copied !== null && !this.deliverCopied()) this.pause(true);
    if (this.isConnectedPending) {
      this.isConnectedPending = false;
      this.user.connected();
    }
    this.updateRef();
    this.onIdle();
  }

  keepPartial(bytes, view, pos, length) {
    const size = length - pos >= 5 ? view.getInt32(pos + 1) + 1 : 5;
    /* what the server announces is not given before it has sent some of it */
    this.partial = Buffer.allocUnsafeSlow(size);
    bytes.copy(this.partial, 0, pos, length);
    this.received = length - pos;
  }
  /* Adds to the message begun, and reads it when it is whole. Returns how many of the bytes were its own */
  complete(bytes, length) {
    let pos = 0;
    for (;;) {
      const { partial } = this;
      const taken = Math.min(partial.length - this.received, length - pos);
      bytes.copy(partial, this.received, pos, pos + taken);
      this.received += taken;
      pos += taken;
      if (this.received < partial.length) return pos;
      const view = new DataView(partial.buffer);
      const size = view.getInt32(1) + 1;
      if (size < 5) throw readError('INVALID_MESSAGE_LENGTH');
      if (size === partial.length) {
        this.partial = null;
        this.read(partial, view, 0, size);
        return pos;
      }
      /* that was the start: now its length is known */
      this.partial = Buffer.allocUnsafeSlow(size);
      partial.copy(this.partial);
    }
  }

  /* Every message is a byte that names it and a length, which counts itself. Returns where it stopped: at one that is
   * not whole */
  read(bytes, view, pos, end) {
    readFrom(bytes, view, end);
    this.bytes = bytes;
    this.view = view;
    this.end = end;
    while (end - pos >= 5) {
      const length = view.getInt32(pos + 1);
      if (length < 4) throw readError('INVALID_MESSAGE_LENGTH');
      const next = pos + 1 + length;
      if (next > end) break;
      if (bytes[pos] === 68) {
        pos = this.readRows(pos, next, end);
      } else {
        this.message(bytes[pos], pos + 5, next);
        pos = next;
      }
      if (this.state === CLOSED) break;
    }
    /* the memory of a long message is not kept for the next read */
    this.bytes = this.view = null;
    readFrom(null, null, 0);
    return pos;
  }

  /* The text that ends with a zero byte before `next` */
  text(pos, next) {
    const end = this.bytes.indexOf(0, pos);
    if (end === -1 || end >= next) throw readError('INVALID_MESSAGE');
    return this.bytes.utf8Slice(pos, end);
  }
  /* The request that a result is of */
  executed() {
    const { head } = this;
    if (head === null) throw readError('EXPECTED_REQUEST');
    if (head.phase <= DESCRIBING) throw readError('UNEXPECTED_MESSAGE');
    return head;
  }

  readRows(pos, next, end) {
    const request = this.executed();
    if (request.discard) return next;
    const rows = request.rows ??= new SQLResultArray();
    const { statement, mode, binary } = request;
    const decoder = statement.columns.decoders[binary ? mode + 3 : mode] ??= decoderOf(statement.columns.fields, mode, binary, (request.flags & 4) !== 0);
    const before = rows.length;
    try {
      const at = decoder.read(pos, end, rows);
      if (at !== pos) return at;
      const row = decoder.readOne(pos, next);
      if (row === MALFORMED) throw readError('INVALID_MESSAGE');
      rows.push(row);
      return next;
    } catch (error) {
      if (error instanceof PostgresError) throw error;
      /* A value that the client does not understand. The rows before it are in `rows`: what follows is the next one */
      for (let read = rows.length - before; read >= 0; read--) pos += 1 + this.view.getInt32(pos + 1);
      this.rejectInFlight(request, error instanceof Undecodable ? postgresError(error.code, 'Failed to read data',
        'The query may have run on the server. The client could not decode a value in its result. Cast that column to text, or use .raw().')
        : error);
      return pos;
    }
  }

  message(type, pos, next) {
    const { head } = this;
    switch (type) {
      case 50: /* 2, BindComplete */
        this.isEmptyMessage(pos, next);
        if (head === null) throw readError('EXPECTED_REQUEST');
        if (head.phase === BOUND) head.phase = RUNNING;
        break;
      case 67: /* C, CommandComplete */
        return this.onCommandComplete(pos, next);
      case 90: /* Z, ReadyForQuery */
        if (next - pos !== 1) throw readError('INVALID_MESSAGE');
        return this.onReady(this.bytes[pos]);
      case 49: /* 1, ParseComplete */
        this.isEmptyMessage(pos, next);
        if (head === null) throw readError('EXPECTED_REQUEST');
        /* a statement with parameters waits for their description */
        if (head.statement.status === PARSING && head.statement.declared.length === 0) this.prepared(head.statement);
        break;
      case 116: /* t, ParameterDescription */
        return this.onParameterDescription(pos, next);
      case 84: /* T, RowDescription */
        return this.onRowDescription(pos, next);
      case 110: /* n, NoData */
        this.isEmptyMessage(pos, next);
        if (head === null) throw readError('EXPECTED_REQUEST');
        break;
      case 69: /* E, ErrorResponse */
        return this.onError(this.errorFields(pos, next));
      case 78: /* N, NoticeResponse */
        this.errorFields(pos, next);
        break;
      case 73: /* I, EmptyQueryResponse */
        this.isEmptyMessage(pos, next);
        if (!this.executed().discard) this.onResult(head, '');
        break;
      case 51: /* 3, CloseComplete */
        this.isEmptyMessage(pos, next);
        break;
      case 65: /* A, NotificationResponse */
        return this.onNotificationResponse(pos, next);
      case 82: /* R, Authentication */
        return this.onAuthentication(pos, next);
      case 83: { /* S, ParameterStatus: a name and a value, which nothing here needs */
        const value = this.bytes.indexOf(0, pos) + 1;
        if (value === 0 || value >= next || this.bytes.indexOf(0, value) !== next - 1) throw readError('INVALID_MESSAGE');
        break;
      }
      case 75: /* K, BackendKeyData. Four bytes of the session, and a key that protocol 3.2 makes longer */
        if (next - pos !== 8) throw readError('INVALID_BACKEND_KEY_DATA');
        this.key = Buffer.from(this.bytes.subarray(pos, next));
        break;
      case 71: /* G, CopyInResponse */
      case 72: /* H, CopyOutResponse */
        if (head === null) throw readError('EXPECTED_REQUEST');
        return this.onCopyResponse(head, type === 71);
      case 100: /* d, CopyData */
        return this.onCopyData(pos, next);
      case 99: /* c, CopyDone */
        this.deliverCopied();
        if (head !== null && head.copy !== null) head.copy.isOpen = false;
        break;
      case 87: /* W, CopyBothResponse */
        throw postgresError('COPY_NOT_SUPPORTED', 'Streaming replication is not supported');
      /* PortalSuspended, and what a later server may have to say */
    }
  }
  isEmptyMessage(pos, next) {
    if (pos !== next) throw readError('INVALID_MESSAGE');
  }

  onCommandComplete(pos, next) {
    const request = this.executed();
    if (request.discard) return;
    if (this.bytes.indexOf(0, pos) !== next - 1) throw readError('INVALID_MESSAGE');
    this.onResult(request, this.bytes.latin1Slice(pos, next - 1));
  }
  onResult(request, tag) {
    const result = request.rows ?? new SQLResultArray();
    const { statement } = request;
    request.rows = null;
    request.phase = ANSWERED;
    const space = tag.indexOf(' ');
    const writes = space === -1 ? undefined : COMMANDS[tag.slice(0, space)];
    /* INSERT 0 5 */
    const count = writes === undefined ? NaN : Number(tag.slice(tag.lastIndexOf(' ') + 1));
    if (count === count) {
      result.command = tag.slice(0, space);
      result.count = count;
      result.affectedRows = writes ? count : 0;
    } else {
      result.command = tag || null;
      result.count = result.affectedRows = 0;
    }
    if (statement.name !== '') {
      SQLResultArray.describe(result, statement);
    } else {
      SQLResultArray.describe(result, new Description(statement.text, statement.types, statement.columns.fields));
      /* of several statements, the next can have no columns and does not say so */
      statement.types = NO_TYPES;
      statement.setColumns(NOTHING);
    }
    request.addResult(result);
  }

  onReady(transaction) {
    if (this.state !== CONNECTED) {
      if (!this.isAuthenticated) throw readError('UNEXPECTED_MESSAGE');
      this.state = CONNECTED;
      this.isConnectedPending = true;
      this.password = this.scramPassword = '';
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.transaction = transaction;
    this.isPreparing = false;
    const request = this.head;
    if (request !== null) {
      if (request.discard) {
        this.ended(request);
        if (request.error !== undefined) request.fail(request.error);
      } else if (request.phase === ANSWERED) {
        this.ended(request);
        request.succeed();
      } else if (request.phase === DESCRIBING) {
        request.phase = UNWRITTEN;
      }
    }
    this.advance();
  }
  /* The answer to a request is complete */
  ended(request) {
    /* of a COPY that ended with an error in front of its CopyDone */
    this.copied = null;
    if (request.phase >= BOUND) {
      if (request.isSimple) this.isAlone = false;
      else this.pipelined--;
    }
    this.leave(request);
  }

  prepared(statement) {
    statement.status = READY;
    this.isPreparing = false;
  }
  onParameterDescription(pos, next) {
    if (next - pos < 2) throw readError('INVALID_MESSAGE');
    const count = this.view.getUint16(pos);
    if (next - pos !== 2 + count * 4) throw readError('INVALID_MESSAGE');
    const types = new Array(count);
    for (let i = 0; i < count; i++) types[i] = this.view.getUint32(pos + 2 + i * 4);
    if (this.head === null) throw readError('EXPECTED_REQUEST');
    const { statement } = this.head;
    statement.types = types;
    if (statement.status === PARSING) this.prepared(statement);
  }

  onRowDescription(pos, next) {
    const rename = this.settings.transform?.column.from;
    const key = rename === undefined ? `${!!this.settings.bigint}${this.bytes.latin1Slice(pos, next)}` : undefined;
    const known = described.get(key);
    if (known !== undefined && this.head !== null && this.head.statement.status !== REFUSED) return this.head.statement.setColumns(known);
    if (next - pos < 2) throw readError('INVALID_MESSAGE');
    const { bytes, view } = this;
    const count = view.getUint16(pos);
    const fields = [];
    pos += 2;
    for (let i = 0; i < count; i++) {
      const name = this.text(pos, next);
      pos = bytes.indexOf(0, pos) + 1;
      if (next - pos < 18) throw readError('INVALID_MESSAGE');
      const format = view.getInt16(pos + 16);
      if (format !== 0 && format !== 1) throw readError('UNKNOWN_FORMAT_CODE');
      fields.push({
        name, table: view.getUint32(pos), number: view.getInt16(pos + 4), type: view.getUint32(pos + 6), binary: format === 1,
      });
      pos += 18;
    }
    if (pos !== next) throw readError('INVALID_MESSAGE');
    const request = this.head;
    if (request === null) throw readError('EXPECTED_REQUEST');
    const { statement } = request;
    if (statement.status === REFUSED) return;
    if (rename !== undefined) {
      try {
        for (const field of fields) field.name = String(rename(field.name));
      } catch (error) {
        statement.status = REFUSED;
        statement.error = () => error;
        this.statements.drop(statement);
        return this.rejectInFlight(request, error);
      }
      if (this.state !== CONNECTED) return;
    }
    const columns = columnsOf(fields);
    if (rename === undefined) {
      columnsDescribed += count;
      for (const [oldest, { fields }] of described) {
        if (described.size < MAX_DESCRIBED && columnsDescribed <= MAX_COLUMNS) break;
        described.delete(oldest);
        columnsDescribed -= fields.length;
      }
      described.set(key, columns);
    }
    statement.setColumns(columns);
  }

  errorFields(pos, next) {
    const fields = { isFatal: false };
    while (pos < next) {
      const key = this.bytes[pos++];
      if (key === 0) break;
      const value = this.text(pos, next);
      pos = this.bytes.indexOf(0, pos) + 1;
      const name = ERROR_FIELDS[String.fromCharCode(key)];
      if (name === undefined) continue;
      fields[name] = value;
      if (name === 'severity' && isFatal(value)) fields.isFatal = true;
    }
    if (pos !== next) throw readError('INVALID_MESSAGE');
    return fields;
  }

  onError(fields) {
    const request = this.head;
    /* in the login, with nothing on its way, and when the server says so it is the end of the session */
    if (this.state !== CONNECTED || fields.isFatal || request === null) return this.fail(serverError(fields));
    const { statement } = request;
    if (statement.status === PARSING) {
      if (fields.errno === '57014') {
        /* stopped, which says nothing about the statement: the next request parses it again */
        statement.status = request.isSimple ? PARSING : NEW;
      } else {
        statement.status = REFUSED;
        statement.error = () => serverError(fields);
        this.statements.remove(statement);
      }
    } else if (statement.status === READY && statement.name !== '' && request.phase === BOUND && isStale(fields)) {
      /* Nothing of it has run. What is written behind it runs whatever becomes of it, so doing it again would change the
       * order, and in a transaction the server refuses all that follows */
      if (this.pipelined === 1 && !request.retried && this.transaction === 73) {
        const renewed = this.statements.renew(statement);
        statement.users--;
        renewed.users++;
        renewed.usedAt = ++this.statements.clock;
        request.statement = renewed;
        request.retried = true;
        request.staged = null;
        /* the first Bind of a statement asks for text */
        request.binary = false;
        request.phase = DESCRIBING;
        this.pipelined = 0;
        this.unwritten = request;
        this.lastWritten = null;
        return;
      }
      this.statements.drop(statement);
    }
    /* The caller hears of it when the server has said what has become of the transaction */
    if (request.discard) return;
    request.discard = true;
    request.rows = null;
    request.error = serverError(fields);
  }

  onNotificationResponse(pos, next) {
    if (next - pos < 4) throw readError('INVALID_MESSAGE');
    const channel = this.text(pos + 4, next);
    const start = this.bytes.indexOf(0, pos + 4) + 1;
    const payload = this.text(start, next);
    if (this.bytes.indexOf(0, start) + 1 !== next) throw readError('INVALID_MESSAGE');
    if (this.onNotification !== null) this.onNotification(channel, payload);
  }

  /* ---- The login ---- */

  onAuthentication(pos, next) {
    const { settings } = this;
    const length = next - pos;
    if (length < 4) throw readError('INVALID_MESSAGE');
    const kind = this.view.getInt32(pos);
    const { bytes } = this;
    const sized = size => {
      if (size === undefined ? length < 5 : length !== size) throw readError('INVALID_MESSAGE_LENGTH');
    };
    /* A server asks once. One that asks again, or for something else in the middle of an exchange, is not the one that
     * the exchange began with */
    const first = () => {
      if (this.hasPassword || this.isSASL || this.isAuthenticated) throw readError('UNEXPECTED_MESSAGE');
    };
    const unsupported = name => postgresError('UNSUPPORTED_AUTHENTICATION_METHOD', `${name} authentication is not supported`);
    const answer = password => {
      first();
      if (settings.channelBinding === 'require') {
        throw postgresError('CHANNEL_BINDING_REQUIRED', 'channel binding required but not supported by server\'s authentication request');
      }
      this.hasPassword = true;
      this.out().message(112, password);
      this.flush();
    };
    switch (kind) {
      case 0: /* Ok */
        sized(8 - 4);
        /* RFC 5802: the server is to prove itself first */
        if (this.isSASL && !this.isAuthenticated) throw readError('UNEXPECTED_MESSAGE');
        if (settings.channelBinding === 'require' && !this.scram?.isBound) {
          throw postgresError('CHANNEL_BINDING_REQUIRED', 'channel binding required, but server authenticated client without channel binding');
        }
        this.scram = null;
        this.isAuthenticated = true;
        break;
      case 3: /* CleartextPassword */
        sized(4);
        answer(this.password);
        break;
      case 5: /* MD5Password */
        sized(8);
        answer(require('./auth.js').md5(this.password, settings.username, bytes.subarray(pos + 4, next)));
        break;
      case 10: { /* SASL */
        sized();
        first();
        const { Scram } = require('./auth.js');
        this.isSASL = true;
        this.scram = new Scram(bytes.latin1Slice(pos + 4, next).split('\0'), settings.channelBinding, this.transport);
        const writer = this.out(), { mechanism, first: text } = this.scram;
        const start = writer.start(112);
        writer.cstring(mechanism);
        writer.reserve(4);
        writer.int32(text.length);
        writer.text(text);
        writer.end(start);
        this.flush();
        break;
      }
      case 11: /* SASLContinue */
        sized();
        if (this.scram === null || this.hasPassword) throw readError('UNEXPECTED_MESSAGE');
        this.hasPassword = true;
        this.scram.answer(bytes.utf8Slice(pos + 4, next), this.scramPassword, (error, text) => {
          if (this.state === CLOSED) return;
          if (error) return this.fail(error);
          const writer = this.out(), start = writer.start(112);
          writer.text(text);
          writer.end(start);
          this.flush();
        });
        break;
      case 12: /* SASLFinal */
        sized();
        if (this.scram === null || this.isAuthenticated) throw readError('UNEXPECTED_MESSAGE');
        this.scram.verify(bytes.subarray(pos + 4, next));
        this.isAuthenticated = true;
        break;
      case 2:
        throw unsupported('Kerberos V5');
      case 8: /* GSSContinue has data, and GSS has none */
        sized();
        throw unsupported('GSSAPI');
      case 7:
        throw unsupported('GSSAPI');
      case 9:
        throw unsupported('SSPI');
      default:
        throw postgresError('UNKNOWN_AUTHENTICATION_METHOD', 'Unknown authentication method');
    }
  }

  /* ---- COPY: copy.js has the streams, as `copy` of the request ---- */

  onCopyResponse(request, isIn) {
    const { copy } = request;
    if (copy !== null && copy.isIn === isIn && !request.discard && request.isSimple) {
      copy.isOpen = true;
      return copy.opened();
    }
    if (isIn) {
      const writer = this.out();
      writer.message(102, 'no source stream');
      /* the server has ignored the one behind the query */
      if (!request.isSimple) writer.raw(SYNC);
      this.flush();
    }
    this.rejectInFlight(request, postgresError('COPY_NOT_SUPPORTED',
      'COPY ... FROM STDIN needs query.writable() and COPY ... TO STDOUT needs query.readable()'));
  }
  /* The data of one read of the socket becomes one chunk */
  onCopyData(pos, next) {
    const { head, bytes } = this;
    if (head === null || head.discard || head.copy === null || head.copy.isIn || !head.copy.isOpen) return;
    if (this.copied === null) this.copiedLength = 0;
    if (this.copied === null || this.copied.length - this.copiedLength < next - pos) {
      /* the end of a message that came in parts is in memory of its own, and the rest of the read in another */
      const grown = new Uint8Array(this.copiedLength + this.end - pos);
      if (this.copied !== null) grown.set(this.copied.subarray(0, this.copiedLength));
      this.copied = grown;
    }
    this.copied.set(bytes.subarray(pos, next), this.copiedLength);
    this.copiedLength += next - pos;
  }
  /* False when the stream has enough for now */
  deliverCopied() {
    const { copied, head } = this;
    this.copied = null;
    if (copied === null || head === null || head.discard) return true;
    return head.copy.chunk(copied.subarray(0, this.copiedLength));
  }
  pause(isPaused) {
    if (this.isPaused === isPaused) return;
    this.isPaused = isPaused;
    if (isPaused) this.transport.socket.pause();
    else this.transport.socket.resume();
    this.updateRef();
  }
  /* False when the socket is full: copy.drained() says when it is not */
  copyData(bytes) {
    for (let at = 0; at < bytes.length; at += MAX_COPY_DATA) {
      const writer = this.out(), start = writer.start(100);
      writer.raw(bytes.subarray(at, at + MAX_COPY_DATA));
      writer.end(start);
    }
    if (this.writer !== null && this.writer.length >= FULL) this.flush();
    return !this.transport.isBlocked;
  }
  /* CopyDone, or CopyFail with a reason */
  endCopy(reason) {
    const writer = this.out();
    if (reason === undefined) writer.raw(COPY_DONE);
    /* the server ends the session for a longer one */
    else writer.message(102, Buffer.from(reason).subarray(0, 9995).toString().replace(/\ufffd+$/, ''));
    this.flush();
  }
}
/* The server ends the session for a longer message */
const MAX_COPY_DATA = 0x3ffffffa;
const COPY_DONE = Buffer.from([99, 0, 0, 0, 4]);

function flushLater(connection) {
  connection.isFlushing = false;
  connection.flush();
}

/* 26000: the server does not have the statement any more. 0A000 from there: its columns have changed */
function isStale({ errno, routine }) {
  return errno === '26000' || (errno === '0A000' && routine === 'RevalidateCachedQuery');
}

/* On a connection of its own, as encrypted as the one it is about. The server does what it can and hangs up */
class CancelRequest {
  constructor(connection, request) {
    this.connection = connection;
    this.request = request;
    this.wasSent = false;
    this.isOver = false;
    const { settings, transport, connectionTimeout } = connection;
    this.timer = setTimeout(() => this.end(), Math.min(connectionTimeout || CANCEL_TIMEOUT, CANCEL_TIMEOUT));
    const { path, tls, sslMode } = settings;
    this.transport = new Transport({
      ...(path ? { path } : transport.peer), tls, sslMode: transport.isEncrypted ? Math.max(sslMode, 2) : 0,
    }, this);
  }
  opened() {
    const { state, head, key } = this.connection;
    /* it has been answered meanwhile: the server would stop the next one */
    if (state === CONNECTED && head !== this.request) return this.end();
    const packet = Buffer.alloc(16);
    packet.writeInt32BE(16, 0);
    packet.writeInt32BE(80877102, 4);
    key.copy(packet, 8);
    this.wasSent = true;
    this.transport.socket.write(packet);
  }
  data() {
    this.end();
  }
  drained() {}
  notEncrypted() {
    this.end();
  }
  refused() {
    this.end();
  }
  failed() {
    this.end();
  }
  closed() {
    this.end();
  }
  end() {
    if (this.isOver) return;
    this.isOver = true;
    clearTimeout(this.timer);
    this.transport?.destroy();
    this.connection.onCancelled(this.request, this.wasSent);
  }
}

module.exports = { Connection, invoke };
