'use strict';

const { binding, state, CHANGES, RUN, RESHAPED, COLUMNS, HAS_MORE, PARAMETERS, IS_MADE } = require('./binding.js');
const { LIST, NAMED, kindOf, Keys } = require('./parameters.js');
const { getShape, withBlobs, withBlob, objectPrototype } = require('./rows.js');

const { isArray } = Array;
const { apply } = Reflect;

/* More values are bound by a call of their own: the stack limits the arguments of one */
const MAX_ARGUMENTS = 1000;

/* Where an iterator is */
const BEFORE_ROWS = 0, ON_ROW = 1, IN_STEP = 2, AFTER_ROWS = 3;

class Statement {
  #native;
  #parameterCount;
  #isStrict;
  #keys;
  #shape;
  #prototype = objectPrototype;

  /* Right after the addon prepared it: the state tells whether it has parameters */
  constructor(native, isStrict = false) {
    this.#native = native;
    this.#isStrict = isStrict;
    this.#parameterCount = state[PARAMETERS];
    const hasParameters = this.#parameterCount > 0;
    this.get = hasParameters ? this.#get : this.#getNoArgs;
    this.all = hasParameters ? this.#all : this.#allNoArgs;
    this.iterate = hasParameters ? this.#iterate : this.#iterateNoArgs;
    this.values = hasParameters ? this.#values : this.#valuesNoArgs;
    this.raw = hasParameters ? this.#rawValues : this.#rawNoArgs;
    this.run = hasParameters ? this.#run : this.#runNoArgs;
  }

  /* The values that the arguments of a call are, for those of a native method. Without any, the last ones stay bound */
  #valuesOf(args) {
    if (args.length === 0) return args;
    const first = args[0];
    let values = args;
    if (typeof first === 'object' && first !== null) {
      values = isArray(first) && first.length === this.#parameterCount ? first : this.#keys?.readPlain(first) ?? this.#valuesOfObject(first, args);
    }
    if (values.length > 0 && values.length <= MAX_ARGUMENTS) return values;
    this.#native.bind(values, true);
    return [];
  }

  #valuesOfObject(first, args) {
    const kind = kindOf(first);
    if (kind === LIST) return first;
    if (kind === NAMED) return (this.#keys ??= new Keys(this.#native.parameterNames(), this.#isStrict)).read(this.#native, first);
    return args;
  }

  /* For the rows that the last call of a native method read */
  #currentShape() {
    if (state[RESHAPED]) this.#shape = getShape(this.#native.shape(), this.#prototype);
    return this.#shape;
  }

  /* The addon has made the row, or gives its values: a single one as such, more as an array */
  #rowOf(values) {
    if (values === undefined) return null;
    if (state[IS_MADE]) return values;
    const shape = this.#currentShape();
    if (state[COLUMNS] > 1) return shape.makeRow(withBlobs(values), 0);
    const value = withBlob(values);
    return shape.create === undefined ? shape.makeRow([value], 0) : shape.create(value);
  }

  #rowsOf(values) {
    const rows = [];
    if (values.length > 0) {
      const shape = this.#currentShape();
      shape.makeRows(withBlobs(values), rows);
      if (state[HAS_MORE]) return this.#readMore(this.#native.more, (values) => shape.makeRows(values, rows), rows);
    }
    return rows;
  }

  #arraysOf(values, more) {
    const rows = [];
    const columns = state[COLUMNS];
    const add = (values) => {
      for (let start = 0; start < values.length; start += columns) rows.push(values.slice(start, start + columns));
    };
    add(withBlobs(values));
    return state[HAS_MORE] ? this.#readMore(more, add, rows) : rows;
  }

  /* Adds what is left to `rows`. Those have room for more behind them then, and are returned without it */
  #readMore(more, add, rows) {
    try {
      while (state[HAS_MORE]) add(withBlobs(apply(more, this.#native, [])));
      return rows.slice();
    } catch (error) {
      /* No memory or no stack was left. A statement that stays on a row holds its lock */
      this.#native.end();
      throw error;
    }
  }

  /* To give one value on as such is faster than as a list */
  #get(...args) {
    const native = this.#native;
    const create = this.#shape?.create;
    if (args.length === 1 && typeof args[0] !== 'object') return this.#rowOf(native.get(create, args[0]));
    const values = this.#valuesOf(args);
    return this.#rowOf(values.length === 1 ? native.get(create, values[0]) : native.get(create, ...values));
  }

  #all(...args) {
    const native = this.#native;
    if (args.length === 1 && typeof args[0] !== 'object') return this.#rowsOf(native.all(args[0]));
    const values = this.#valuesOf(args);
    return this.#rowsOf(values.length === 1 ? native.all(values[0]) : apply(native.all, native, values));
  }

  #values(...args) {
    const native = this.#native;
    return this.#arraysOf(apply(native.all, native, this.#valuesOf(args)), native.more);
  }

  #rawValues(...args) {
    const native = this.#native;
    return this.#arraysOf(apply(native.raw, native, this.#valuesOf(args)), native.moreRaw);
  }

  #run(...args) {
    const native = this.#native;
    const lastInsertRowid = apply(native.run, native, this.#valuesOf(args));
    return { changes: state[CHANGES], lastInsertRowid };
  }

  #iterate(...args) {
    return new Statement.#Rows(this, args);
  }

  #getNoArgs() {
    return this.#rowOf(this.#native.get(this.#shape?.create));
  }

  #allNoArgs() {
    return this.#rowsOf(this.#native.all());
  }

  #valuesNoArgs() {
    return this.#arraysOf(this.#native.all(), this.#native.more);
  }

  #rawNoArgs() {
    return this.#arraysOf(this.#native.raw(), this.#native.moreRaw);
  }

  #runNoArgs() {
    const lastInsertRowid = this.#native.run();
    return { changes: state[CHANGES], lastInsertRowid };
  }

  #iterateNoArgs() {
    return new Statement.#Rows(this, []);
  }

  /* What iterate() returns: for its user a generator, as in Bun, but one that V8 compiles into the loop that reads it */
  static #Rows = class {
    #statement;
    #args;
    #run;
    #place = BEFORE_ROWS;

    constructor(statement, args) {
      this.#statement = statement;
      this.#args = args;
    }

    next() {
      const statement = this.#statement;
      const native = statement.#native;
      const place = this.#place;
      if (place === AFTER_ROWS) return { value: undefined, done: true };
      if (place === IN_STEP) throw new TypeError('Generator is executing');
      this.#place = IN_STEP;
      try {
        let returned;
        if (place === ON_ROW) {
          returned = native.next(this.#run);
        } else {
          returned = native.iterate(...statement.#valuesOf(this.#args));
          this.#run = state[RUN];
        }
        if (returned !== undefined) {
          returned = withBlob(returned);
          const value = statement.#currentShape().readRow(native, returned);
          this.#place = ON_ROW;
          return { value, done: false };
        }
      } catch (error) {
        this.#place = AFTER_ROWS;
        /* Directly, as no stack may be left for another function. Also a run whose number is not known yet */
        native.end(this.#run);
        throw error;
      }
      this.#end();
      return { value: undefined, done: true };
    }

    return(value) {
      this.#leave();
      return { value, done: true };
    }

    throw(error) {
      this.#leave();
      throw error;
    }

    #leave() {
      if (this.#place === IN_STEP) throw new TypeError('Generator is executing');
      this.#end();
    }

    #end() {
      this.#place = AFTER_ROWS;
      if (this.#run === undefined) return;
      const run = this.#run;
      this.#run = undefined;
      this.#statement.#native.end(run);
    }

    static {
      Object.setPrototypeOf(this.prototype, Object.getPrototypeOf(function* () {}).prototype);
    }
  };

  [Symbol.iterator]() {
    return this.#iterate();
  }

  /* Rows get the prototype of the class. Its constructor is not called */
  as(Class) {
    this.#native.checkIdle();
    let prototype = objectPrototype;
    if (Class !== undefined && Class !== Object) {
      if ((typeof Class !== 'object' && typeof Class !== 'function') || Class === null) throw new TypeError('Expected class to be a constructor or undefined');
      if (!binding.isConstructor(Class)) throw new TypeError('Expected a constructor');
      if (!('prototype' in Class)) throw new TypeError('Expected constructor to have a prototype');
      prototype = Class.prototype;
      if ((typeof prototype !== 'object' && typeof prototype !== 'function') || prototype === null) throw new TypeError('Expected a constructor prototype to be an object');
    }
    this.#prototype = prototype;
    if (this.#shape !== undefined) this.#shape = getShape(this.#shape.names.join('\0'), prototype);
    return this;
  }

  safeIntegers(isSafe) {
    if (isSafe === undefined) return this.#native.safeIntegers;
    this.#native.safeIntegers = !!isSafe;
    return this;
  }

  get native() {
    return this.#native;
  }

  get isFinalized() {
    return this.#native.isFinalized;
  }

  get columnNames() {
    return this.#native.columns;
  }

  get columnTypes() {
    return this.#native.columnTypes;
  }

  get declaredTypes() {
    return this.#native.declaredTypes;
  }

  get paramsCount() {
    return this.#native.paramsCount;
  }

  get reader() {
    return this.#native.columnsCount > 0;
  }

  get readonly() {
    return this.#native.readonly;
  }

  finalize() {
    return this.#native.finalize();
  }

  [Symbol.dispose]() {
    this.#native.finalize();
  }

  toString() {
    return this.#native.toString();
  }

  toJSON() {
    const { isFinalized, paramsCount, columnNames } = this;
    return { sql: this.toString(), isFinalized, paramsCount, columnNames };
  }

  get [Symbol.toStringTag]() {
    return `"${this.#native.toString()}"`;
  }
}

module.exports = { Statement };
