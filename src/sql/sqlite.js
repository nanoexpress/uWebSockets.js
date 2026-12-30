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

/* SQL on an SQLite database, as Bun's adapter for it is: one connection, which the queries of the program share with the
 * transaction that is open, and which one transaction at a time has. A query runs at once, when it is started. SQLite
 * itself is the package @nanoexpress/sqlite, the API of bun:sqlite on Node.js, which only those install who use it.
 * What is a pool to PostgreSQL (pool.js) is this to SQLite: scope.js and client.js use both alike */

const { SQLiteError } = require('./errors.js');
const { SQLResultArray, MODE } = require('./query.js');
const { runOn, closeTimeout } = require('./pool.js');
const { invoke } = require('./connection.js');

const PACKAGE = '@nanoexpress/sqlite';

/* The statements that stay compiled: so many, with a text of no more than the package looks for among those there are.
 * On Bun it is bun:sqlite, which does not look for any */
const MAX_KEPT = 16, MAX_KEPT_TEXT = process.versions.bun ? 0 : 4096;

function loadDatabase() {
  try {
    return require(PACKAGE).Database;
  } catch (error) {
    /* Any other error is of the package itself */
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes(`'${PACKAGE}'`)) throw error;
    throw new Error(`SQL does not open SQLite databases without the package ${PACKAGE}, which is not installed: npm install ${PACKAGE}`, { cause: error });
  }
}

/* An error of the package becomes one of SQL, with what it says of SQLite. Any other one stays what it is */
function toSQLiteError(error) {
  if (error === null || typeof error !== 'object' || error.name !== 'SQLiteError') return error;
  return new SQLiteError('message' in error ? String(error.message) : 'SQLite error', {
    code: 'code' in error ? String(error.code) : 'SQLITE_ERROR',
    errno: 'errno' in error ? Number(error.errno) : 1,
    byteOffset: 'byteOffset' in error ? Number(error.byteOffset) : undefined,
  });
}

/* What the result says the query was: its first word, behind comments and brackets */
const leadingKeyword = /^[\s(;]*(?:(?:--[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)[\s(;]*)*([a-z]+)/i;
function firstKeyword(text) {
  const match = leadingKeyword.exec(text);
  return match === null ? '' : match[1].toUpperCase();
}

/* ---- Where the first statement of a text ends ---- */

/* The tokens and states of sqlite3_complete(), which knows that the semicolons of CREATE TRIGGER ... BEGIN ... END do not
 * end it. A state for each state and token: START, NORMAL, EXPLAIN, CREATE, TRIGGER, SEMI, END */
const SEMI = 0, SPACE = 1, OTHER = 2, EXPLAIN = 3, CREATE = 4, TEMP = 5, TRIGGER = 6, END = 7;
const START = 0;
const NEXT = [
  /*            SEMI SPACE OTHER EXPLAIN CREATE TEMP TRIGGER END */
  /* START   */ [0, 0, 1, 2, 3, 1, 1, 1],
  /* NORMAL  */ [0, 1, 1, 1, 1, 1, 1, 1],
  /* EXPLAIN */ [0, 2, 2, 1, 3, 1, 1, 1],
  /* CREATE  */ [0, 3, 1, 1, 1, 3, 4, 1],
  /* TRIGGER */ [5, 4, 4, 4, 4, 4, 4, 4],
  /* SEMI    */ [5, 5, 4, 4, 4, 4, 4, 6],
  /* END     */ [0, 6, 4, 4, 4, 4, 4, 4],
];
const KEYWORDS = [];
for (const [word, token] of [['explain', EXPLAIN], ['create', CREATE], ['temp', TEMP], ['temporary', TEMP], ['trigger', TRIGGER], ['end', END]]) {
  (KEYWORDS[word.length] ??= []).push({ word, token });
}
/* The token of a word, in capitals or not, compared where it is */
function keywordAt(text, start, end) {
  const words = KEYWORDS[end - start];
  if (words === undefined) return OTHER;
  for (const { word, token } of words) {
    let i = 0;
    while (i < word.length && (text.charCodeAt(start + i) | 32) === word.charCodeAt(i)) i++;
    if (i === word.length) return token;
  }
  return OTHER;
}
const isSpace = c => c === 32 || (c >= 9 && c <= 13);
const isNameChar = c => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c >= 128;

/* [where the first statement from `start` on ends, behind its semicolon; whether there is one]. Semicolons, spaces and
 * comments in front of it are no statement */
function firstStatement(text, start) {
  let state = START, i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    let token = OTHER, end = i + 1, close = i;
    if (c === 59) {
      token = SEMI;
    } else if (isSpace(c)) {
      token = SPACE;
    } else if (c === 47 && text.charCodeAt(i + 1) === 42) {
      close = text.indexOf('*/', i + 2);
      end = close + 2;
      token = SPACE;
    } else if (c === 45 && text.charCodeAt(i + 1) === 45) {
      close = text.indexOf('\n', i + 2);
      end = close + 1;
      token = SPACE;
    } else if (c === 91 || c === 96 || c === 34 || c === 39) {
      close = text.indexOf(c === 91 ? ']' : text[i], i + 1);
      end = close + 1;
    } else if (isNameChar(c)) {
      while (end < text.length && isNameChar(text.charCodeAt(end))) end++;
      token = keywordAt(text, i, end);
    }
    /* what is not closed goes on to the end */
    if (close === -1) return [text.length, state !== START || token === OTHER];
    const next = NEXT[state][token];
    if (token === SEMI && next === START && state !== START) return [end, true];
    state = next;
    i = end;
  }
  return [text.length, state !== START];
}

/* The statements behind the first one, which the result does not have rows of, one after the other. Their changes,
 * undefined without any */
function runTail(db, text, start) {
  let changes;
  for (;;) {
    const [end, isStatement] = firstStatement(text, start);
    if (!isStatement) return changes;
    try {
      /* SQLite takes the first statement of what follows */
      const statement = db.prepare(text.slice(start));
      try {
        if (statement.paramsCount > 0) throw new Error('Only the first statement of a SQLite query can have parameters');
        changes = (changes ?? 0) + statement.run().changes;
      } finally {
        statement.finalize();
      }
    } catch (error) {
      /* where in the whole text */
      const sqliteError = toSQLiteError(error);
      if (sqliteError !== error && sqliteError.byteOffset >= 0) sqliteError.byteOffset += Buffer.byteLength(text.slice(0, start));
      throw sqliteError;
    }
    start = end;
  }
}

function lastInsertRowid(db) {
  return db.query('SELECT last_insert_rowid()').values()[0][0];
}

/* ---- The database ---- */

/* The one connection, as pool.js hands its connections out: runOn() runs a query with session.connection.run() */
class Session {
  constructor(pool) {
    this.pool = pool;
    this.connection = this;
    this.scope = null;
  }
  get isOpen() {
    return this.pool.db !== null;
  }
  run(request) {
    this.pool.execute(request);
  }
  flush() {}
}

class SQLitePool {
  constructor(options) {
    const Database = loadDatabase();
    this.options = options;
    this.db = null;
    /* the last statements by their text: db.prepare() takes over what SQLite compiled for one with the same */
    this.kept = new Map();
    /* why it did not open, then why it is closed: what every query fails with */
    this.storedError = null;
    this.isClosed = false;
    this.session = new Session(this);
    /* a transaction has the connection, and the callbacks of those that wait for it */
    this.isHeld = false;
    this.waiting = [];
    const { filename, readonly, create, safeIntegers, strict, onconnect } = { __proto__: null, ...options };
    try {
      this.db = new Database(filename, readonly ? { __proto__: null, readonly: true, safeIntegers, strict }
        : { __proto__: null, readwrite: true, create: create !== false, safeIntegers, strict });
    } catch (error) {
      if (error instanceof TypeError) throw error;
      this.storedError = toSQLiteError(error);
    }
    if (onconnect) invoke(onconnect, this.storedError);
  }

  error(code, message) {
    return new SQLiteError(message, { code: 'ERR_SQLITE_' + code, errno: 0 });
  }
  get isConnected() {
    return this.db !== null;
  }
  flush() {}
  isInTransaction(session) {
    return session === this.session && this.db !== null && this.db.inTransaction;
  }

  run(request) {
    if (this.isClosed) return request.fail(this.error('CONNECTION_CLOSED', 'Connection closed'));
    if (this.storedError !== null) return request.fail(this.storedError);
    runOn(this.session, request);
  }

  /* `isReservation`: for a transaction, which has the connection to itself until release() */
  wait(isReservation, done) {
    if (this.isClosed) done(this.error('CONNECTION_CLOSED', 'Connection closed'), null);
    else if (this.storedError !== null) done(this.storedError, null);
    else if (!isReservation) done(null, this.session);
    else if (this.isHeld) this.waiting.push(done);
    else {
      this.isHeld = true;
      done(null, this.session);
    }
    return done;
  }
  giveUp(done) {
    const index = this.waiting.indexOf(done);
    if (index === -1) return false;
    this.waiting.splice(index, 1);
    return true;
  }
  release() {
    const next = this.waiting.shift();
    if (next !== undefined) next(null, this.session);
    else this.isHeld = false;
  }

  /* At once: a timeout is checked, and has nothing to wait for */
  async close(options) {
    closeTimeout(options);
    if (this.isClosed) return;
    this.isClosed = true;
    this.storedError = new Error('Connection closed');
    if (this.db !== null) {
      for (const statement of this.kept.values()) statement.finalize();
      this.kept.clear();
      try {
        this.db.close();
      } catch { /* it is closed either way */ }
      this.db = null;
    }
    const { waiting } = this;
    this.waiting = [];
    for (const done of waiting) done(this.error('CONNECTION_CLOSED', 'Connection closed'), null);
    this.session.scope?.lost(this.error('CONNECTION_CLOSED', 'Connection closed'));
    const { onclose } = this.options;
    if (onclose) invoke(onclose, this.storedError);
  }

  /* The first statement gives the rows, and runs with the values. Those behind it run after it */
  execute(request) {
    const { db } = this;
    const { text, parameters: values, mode } = request;
    const command = firstKeyword(text);
    let result;
    try {
      let rows, changes, tailChanges, isReadonly = false;
      if (command !== '') {
        const statement = db.prepare(text);
        let isReusable = false;
        try {
          const returnsRows = statement.reader;
          /* values for a statement without parameters are refused by run() below, as they are in Bun */
          if (returnsRows || statement.paramsCount > 0 || !(Array.isArray(values) && values.length > 0)) {
            if (returnsRows) {
              isReadonly = statement.readonly;
              rows = mode === MODE.values ? statement.values(values)
                : mode === MODE.raw ? statement.raw(values) : this.objects(statement, values);
            } else {
              changes = statement.run(values);
            }
            /* nothing follows a first semicolon that is the last character */
            const semicolon = text.indexOf(';');
            if (semicolon !== -1 && semicolon !== text.length - 1) tailChanges = runTail(db, text, firstStatement(text, 0)[0]);
            /* SQLite takes an EXPLAIN for one that still runs until it is reset */
            isReusable = command !== 'EXPLAIN';
          }
        } finally {
          if (isReusable && this.db !== null && text.length <= MAX_KEPT_TEXT) this.keep(text, statement);
          else statement.finalize();
        }
      }
      result = new SQLResultArray();
      if (rows !== undefined) {
        for (let i = 0; i < rows.length; i++) result.push(rows[i]);
        result.count = rows.length;
        if (isReadonly) {
          result.affectedRows = 0;
        } else {
          result.affectedRows = rows.length;
          result.lastInsertRowid = lastInsertRowid(db);
        }
      } else {
        changes ??= db.run(text, values);
        result.count = result.affectedRows = changes.changes + (tailChanges ?? 0);
        result.lastInsertRowid = tailChanges === undefined ? changes.lastInsertRowid : lastInsertRowid(db);
      }
    } catch (error) {
      throw toSQLiteError(error);
    }
    result.command = command;
    request.results = result;
    request.succeed();
  }

  keep(text, statement) {
    const { kept } = this;
    /* the values are not to stay in memory */
    statement.native.bind([], false);
    /* the one before with this text, else the one whose text came first */
    let old = kept.get(text);
    if (old === undefined && kept.size === MAX_KEPT) {
      const [first] = kept;
      old = first[1];
      kept.delete(first[0]);
    }
    kept.set(text, statement);
    old?.finalize();
  }

  /* The rows as objects, their columns renamed by `transform` */
  objects(statement, values) {
    const from = this.options.transform?.column.from;
    if (from === undefined) return statement.all(values);
    const columns = statement.columnNames;
    const names = columns.map(name => from(name));
    const rows = statement.values(values);
    /* When another connection has changed the tables, SQLite compiles the statement again as it runs, and the columns can
     * be others. (Not only renamed here: what `from` throws is thrown before anything is written) */
    const current = statement.columnNames;
    names.length = current.length;
    for (let c = 0; c < current.length; c++) {
      if (current[c] !== columns[c]) names[c] = from(current[c]);
    }
    /* Assignment is enough unless a key can run user code or meet a property on the prototype */
    const assign = names.every(name => typeof name === 'string' && !(name in Object.prototype));
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r], object = {};
      for (let c = 0; c < names.length; c++) {
        if (assign) object[names[c]] = row[c];
        else Object.defineProperty(object, names[c], { value: row[c], writable: true, enumerable: true, configurable: true });
      }
      rows[r] = object;
    }
    return rows;
  }
}

module.exports = { SQLitePool };
