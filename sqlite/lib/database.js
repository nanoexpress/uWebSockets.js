'use strict';

const { isAnyArrayBuffer } = require('node:util').types;

const { binding, createNulError, state, CHANGES, SAFE_INTEGERS, STRICT, OWNED_BY_DATABASE } = require('./binding.js');
const constants = require('./constants.js');
const { VALUE, LIST, kindOf, bindAll } = require('./parameters.js');
const { Statement } = require('./statement.js');

const { defineProperties } = Object;
const { apply } = Reflect;

/* A longer text is not kept for the next query(): its statement takes several times as much memory */
const MAX_CACHED_SQL = 64 * 1024;

/* More values for run() are not given as arguments, whose number the stack limits */
const MAX_ARGUMENTS = 1000;

const INSERT = 0, UPDATE = 1, DELETE = 2;

/* SQLITE_DETERMINISTIC and SQLITE_DIRECTONLY */
const DETERMINISTIC = 0x800, DIRECT_ONLY = 0x80000;

function booleanOption(options, key, fallback = false) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`Expected the "${key}" option to be a boolean`);
  return value;
}

function functionOption(options, key) {
  const value = options[key] ?? undefined;
  if (value !== undefined && typeof value !== 'function') throw new TypeError(`Expected the "${key}" option to be a function`);
  return value;
}

function parameterCount(fn) {
  const { length } = fn;
  if (!Number.isInteger(length) || length < 0) throw new TypeError('Expected function.length to be a positive integer');
  return length;
}

function functionFlags(options) {
  return (booleanOption(options, 'deterministic') ? DETERMINISTIC : 0) | (booleanOption(options, 'directOnly') ? DIRECT_ONLY : 0);
}

class Database {
  /* The connection. It also keeps what the addon calls: `functions` by name, `hooks` and their `database` */
  #connection;
  #flags = 0;
  /* The statements of query() by their SQL. To note the last use is faster than to keep them in its order */
  #cached = new Map();
  #queries = 0;
  #transactionStatements;
  filename;

  static MAX_QUERY_CACHE_SIZE = 20;

  constructor(filename, options) {
    const hasOptions = typeof options === 'object' && options !== null;
    if (hasOptions) this.#flags = (options.strict ? STRICT : 0) | (options.safeIntegers ? SAFE_INTEGERS : 0);

    if (ArrayBuffer.isView(filename)) {
      this.#connection = binding.deserialize(filename, hasOptions && options.readonly ? constants.SQLITE_DESERIALIZE_READONLY : 0);
      this.filename = ':memory:';
      return;
    }
    if (filename !== undefined && typeof filename !== 'string') throw new TypeError(`Expected 'filename' to be a string, got '${typeof filename}'`);

    let flags = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE;
    if (typeof options === 'number') {
      flags = options;
    } else if (hasOptions) {
      if ('readOnly' in options) throw new TypeError('Misspelled option "readOnly" should be "readonly"');
      const { readonly, create, readwrite } = options;
      if (readonly || (readwrite !== undefined && !readwrite)) {
        if (create || readwrite) throw new TypeError('A read-only database ("readonly: true" or "readwrite: false") cannot have "create: true" or "readwrite: true"');
        flags = constants.SQLITE_OPEN_READONLY;
      } else if (!create && (create !== undefined || readwrite)) {
        flags = constants.SQLITE_OPEN_READWRITE;
      }
    }

    this.filename = filename === undefined ? ':memory:' : filename.trim();
    const isAnonymous = this.filename === '' || this.filename === ':memory:';
    if (isAnonymous && flags & constants.SQLITE_OPEN_READONLY) throw new Error('Cannot open an anonymous database in read-only mode.');
    this.#connection = binding.open(isAnonymous ? ':memory:' : this.filename, flags);
  }

  static open(filename, options) {
    return new Database(filename, options);
  }

  static deserialize(serialized, options = false) {
    const bytes = isAnyArrayBuffer(serialized) ? new Uint8Array(serialized) : serialized;
    if (!ArrayBuffer.isView(bytes)) throw new TypeError(`Expected 'serialized' to be a TypedArray or ArrayBuffer, got '${typeof serialized}'`);
    return new Database(bytes, typeof options === 'boolean' ? { readonly: options } : options);
  }

  /* Bun loads the SQLite of macOS, which this chooses another for. Like its other builds this one has SQLite inside */
  static setCustomSQLite(path) {
    if (typeof path !== 'string') throw new Error('Expected SQLite path');
    if (path.includes('\0')) throw createNulError('path', path);
    return false;
  }

  get handle() {
    return this.#connection.number;
  }

  get inTransaction() {
    return this.#connection.isInTransaction;
  }

  run(sql, ...args) {
    const connection = this.#connection;
    const flags = this.#flags;
    let lastInsertRowid;
    if (args.length === 0) {
      lastInsertRowid = connection.run(sql, flags);
    } else {
      const kind = kindOf(args[0]);
      const values = kind === VALUE ? args : args[0];
      lastInsertRowid = (kind === VALUE || kind === LIST) && values.length <= MAX_ARGUMENTS
        ? connection.run(sql, flags, true, ...values)
        : connection.run(sql, flags, false, values);
    }
    return { changes: state[CHANGES], lastInsertRowid };
  }

  prepare(sql, values, prepareFlags = 0) {
    const isStrict = (this.#flags & STRICT) !== 0;
    const native = this.#connection.prepare(sql, prepareFlags || 0, this.#flags);
    const statement = new Statement(native, isStrict);
    if (values === undefined || values === null) return statement;
    try {
      if (kindOf(values) !== VALUE) bindAll(native, values, isStrict);
      /* One value for another number of parameters is ignored: texts.map(db.prepare, db) gives the index */
      else if (native.paramsCount === 1) native.bind([values], true);
      return statement;
    } catch (error) {
      native.finalize();
      throw error;
    }
  }

  /* One that close() finalizes */
  #prepareOwn(sql, prepareFlags) {
    return new Statement(this.#connection.prepare(sql, prepareFlags, this.#flags | OWNED_BY_DATABASE), (this.#flags & STRICT) !== 0);
  }

  query(sql) {
    if (typeof sql !== 'string') throw new TypeError(`Expected 'query' to be a string, got '${typeof sql}'`);
    if (sql.length === 0) throw new Error('SQL query cannot be empty.');

    const cached = this.#cached.get(sql);
    if (cached !== undefined) {
      cached.lastUse = ++this.#queries;
      if (cached.statement.isFinalized) {
        this.#cached.delete(sql);
        cached.statement = this.#prepareOwn(sql, constants.SQLITE_PREPARE_PERSISTENT);
        this.#cached.set(sql, cached);
      }
      return cached.statement;
    }

    const statement = this.#prepareOwn(sql, constants.SQLITE_PREPARE_PERSISTENT);
    const { MAX_QUERY_CACHE_SIZE } = Database;
    if (MAX_QUERY_CACHE_SIZE > 0 && sql.length <= MAX_CACHED_SQL) {
      if (this.#cached.size >= MAX_QUERY_CACHE_SIZE) this.#uncacheOldest();
      this.#cached.set(sql, { statement, lastUse: ++this.#queries });
    }
    return statement;
  }

  /* The one that was not used for the longest. It stays usable for who has it */
  #uncacheOldest() {
    let oldest, lastUse = Infinity;
    for (const [sql, cached] of this.#cached) if (cached.lastUse < lastUse) ({ lastUse } = cached), oldest = sql;
    this.#cached.delete(oldest);
  }

  clearQueryCache() {
    for (const { statement } of this.#cached.values()) statement.finalize();
    this.#cached.clear();
  }

  get [Symbol.for('Bun.Database.cache.count')]() {
    return this.#cached.size;
  }

  close(throwOnError = false) {
    this.#cached.clear();
    this.#transactionStatements = undefined;
    const connection = this.#connection;
    if (connection.close(throwOnError)) connection.functions = connection.hooks = connection.database = undefined;
  }

  [Symbol.dispose]() {
    this.close(true);
  }

  serialize(name) {
    return Buffer.from(this.#connection.serialize(name || 'main').buffer);
  }

  loadExtension(path, entryPoint) {
    this.#connection.loadExtension(path, entryPoint);
  }

  fileControl(name, operation, value) {
    if (typeof name === 'string' || arguments.length > 2) return this.#connection.fileControl(name, operation, value);
    return this.#connection.fileControl(null, name, operation);
  }

  function(name, options, fn) {
    if (typeof options === 'function') {
      fn = options;
      options = undefined;
    }
    options ??= {};
    if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof fn !== 'function') throw new TypeError('Expected last argument to be a function');
    if (typeof options !== 'object') throw new TypeError('Expected second argument to be an options object');
    if (!name) throw new TypeError('User-defined function name cannot be an empty string');

    const safeIntegers = booleanOption(options, 'safeIntegers', (this.#flags & SAFE_INTEGERS) !== 0);
    const flags = functionFlags(options);
    const argumentCount = booleanOption(options, 'varargs') ? -1 : parameterCount(fn);
    this.#define(name, argumentCount, flags, safeIntegers, fn);
    return this;
  }

  aggregate(name, options) {
    if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof options !== 'object' || options === null) throw new TypeError('Expected second argument to be an options object');
    if (!name) throw new TypeError('User-defined function name cannot be an empty string');

    const start = options.start ?? null;
    const step = functionOption(options, 'step');
    if (step === undefined) throw new TypeError('Missing required option "step"');
    const inverse = functionOption(options, 'inverse');
    const result = functionOption(options, 'result');
    const safeIntegers = booleanOption(options, 'safeIntegers', (this.#flags & SAFE_INTEGERS) !== 0);
    const flags = functionFlags(options);
    /* The first parameter of `step` and `inverse` is the accumulator */
    const argumentCount = booleanOption(options, 'varargs') ? -1 : Math.max(parameterCount(step), inverse === undefined ? 0 : parameterCount(inverse), 1) - 1;
    this.#define(name, argumentCount, flags, safeIntegers, step, start, inverse, result);
    return this;
  }

  #define(name, argumentCount, flags, safeIntegers, ...callbacks) {
    const connection = this.#connection;
    connection.define(name, argumentCount, flags, safeIntegers, ...callbacks);
    /* SQLite replaces one of the same name and number of arguments. It ignores the case of ASCII letters only */
    const key = `${argumentCount} ${name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;
    (connection.functions ??= new Map()).set(key, callbacks);
  }

  #getHook(operation) {
    this.#connection.checkIdle();
    return this.#connection.hooks?.[operation] ?? null;
  }

  #setHook(operation, hook) {
    const connection = this.#connection;
    connection.checkIdle();
    if (hook !== undefined && hook !== null && typeof hook !== 'function') throw new TypeError('Expected a function or null');
    const hooks = connection.hooks?.slice() ?? [undefined, undefined, undefined];
    hooks[operation] = hook ?? undefined;
    const database = hooks.some((hook) => hook !== undefined) ? this : undefined;
    connection.setHooks(...hooks, database, (this.#flags & SAFE_INTEGERS) !== 0);
    connection.hooks = hooks;
    connection.database = database;
  }

  get onInsert() {
    return this.#getHook(INSERT);
  }

  set onInsert(hook) {
    this.#setHook(INSERT, hook);
  }

  get onUpdate() {
    return this.#getHook(UPDATE);
  }

  set onUpdate(hook) {
    this.#setHook(UPDATE, hook);
  }

  get onDelete() {
    return this.#getHook(DELETE);
  }

  set onDelete(hook) {
    this.#setHook(DELETE, hook);
  }

  /* A function that runs `fn` in a transaction, or in a savepoint when one is open, with `deferred`, `immediate` and
   * `exclusive` for how it begins. What `fn` throws rolls back */
  transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function');
    const statements = this.#transactionStatements ??= {
      begin: ['BEGIN', 'BEGIN DEFERRED', 'BEGIN IMMEDIATE', 'BEGIN EXCLUSIVE'].map((sql) => this.#prepareOwn(sql, 0)),
      commit: this.#prepareOwn('COMMIT', 0),
      rollback: this.#prepareOwn('ROLLBACK', 0),
      savepoint: this.#prepareOwn('SAVEPOINT `\t_bs3.\t`', 0),
      release: this.#prepareOwn('RELEASE `\t_bs3.\t`', 0),
      rollbackTo: this.#prepareOwn('ROLLBACK TO `\t_bs3.\t`', 0),
    };
    const [byDefault, deferred, immediate, exclusive] = statements.begin.map((begin) => wrapTransaction(this, fn, begin, statements));
    const properties = {
      default: { value: byDefault },
      deferred: { value: deferred },
      immediate: { value: immediate },
      exclusive: { value: exclusive },
      database: { value: this, enumerable: true },
    };
    for (const wrapped of [byDefault, deferred, immediate, exclusive]) defineProperties(wrapped, properties);
    return byDefault;
  }
}

function wrapTransaction(database, fn, begin, { commit, rollback, savepoint, release, rollbackTo }) {
  return function transaction(...args) {
    const isNested = database.inTransaction;
    const undo = () => {
      /* SQLite has rolled back itself after some errors */
      if (!database.inTransaction) return;
      if (!isNested) return void rollback.run();
      rollbackTo.run();
      release.run();
    };
    try {
      (isNested ? savepoint : begin).run();
      const result = apply(fn, this, args);
      /* An async function that threw before its first `await`. What one does later is not of this transaction */
      if (typeof result === 'object' && result !== null && binding.isRejected(result)) undo();
      else (isNested ? release : commit).run();
      return result;
    } catch (error) {
      undo();
      throw error;
    }
  };
}

Database.prototype.exec = Database.prototype.run;

/* Libraries tell the SQLite of the runtimes apart by it, and this one has the API of Bun's */
Database.prototype[Symbol.for('sqlite-type')] = 'bun:sqlite';

/* For `instanceof`. The errors of SQLite are not made by it, and nothing else can be */
class SQLiteError extends Error {
  static [Symbol.hasInstance](value) {
    return value?.name === 'SQLiteError';
  }

  constructor() {
    super();
    throw new Error('SQLiteError can only be constructed by bun:sqlite');
  }
}

module.exports = { __esModule: true, Database, Statement, constants, default: Database, SQLiteError };
