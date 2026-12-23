'use strict';

/* Objects out of the values of rows.
 *
 * The addon gives the values of many rows in one array, because to make the objects there costs more. Here a constructor
 * is compiled for the columns of a statement. A literal with all keys would be as fast, until V8 decides from the first
 * results that such objects live long, and no longer frees them with the young ones. */

const { binding: { numbers, integers, kinds, blobPlaces, locksBuffers }, state, SHARED_BLOBS, NOTHING, INTEGER, NUMBER, RETURNED } = require('./binding.js');
const { compile } = require('./compile.js');

const { create, defineProperty, prototype: objectPrototype } = Object;

/* To compile takes as long as to make some 400 rows without */
const ROWS_BEFORE_COMPILE = 256;

/* Shapes of plain objects by the names of their columns: statements with the same columns share one */
const shapes = new Map();
const MAX_SHAPES = 1000;

/* What rows are made of: the names of the columns, and the prototype of the objects. Each column is a property of the
 * object itself, whatever the prototype has. A name that comes twice stands where it was first, with the last value */
class Shape {
  constructor(names, prototype) {
    this.names = names;
    this.prototype = prototype;
    this.isInherited = names.map((name) => name in prototype);
    this.made = 0;
    /* Makes an object of its values as arguments. The addon calls it. Only once it is compiled */
    this.create = undefined;
    this.makeRow = makeRow;
    this.makeRows = makeRows;
    this.readRow = readRow;
  }
}

/* The object for the values from `start` on */
function makeRow(values, start) {
  const { names, prototype, isInherited } = this;
  if (++this.made === ROWS_BEFORE_COMPILE) compileShape(this);
  const row = prototype === objectPrototype ? {} : create(prototype);
  for (let i = 0; i < names.length; i++) {
    const value = values[start + i];
    if (isInherited[i]) defineProperty(row, names[i], { value, writable: true, enumerable: true, configurable: true });
    else row[names[i]] = value;
  }
  return row;
}

/* Adds an object for each row to `rows` */
function makeRows(values, rows) {
  const columns = this.names.length;
  if (this.made < ROWS_BEFORE_COMPILE && this.made + values.length / columns >= ROWS_BEFORE_COMPILE && compileShape(this)) return this.makeRows(values, rows);
  for (let start = 0; start < values.length; start += columns) rows.push(this.makeRow(values, start));
}

/* The object for the row that an iteration is on, with what the addon returned of it */
function readRow(native, returned) {
  return this.makeRow(this.names.map((name, i) => readColumn(native, returned, i)), 0);
}

function readColumn(native, returned, i) {
  switch (kinds[i]) {
    case INTEGER: return integers[i];
    case NUMBER: return numbers[i];
    case NOTHING: return null;
    case RETURNED: return returned;
    default: return withBlob(native.value(i));
  }
}

/* False where that is not allowed: rows are made as before then */
function compileShape(shape) {
  const { names, prototype, isInherited } = shape;
  const columns = names.map((name, i) => `readColumn(native, returned, ${i})`);
  let declarations;
  if (prototype === objectPrototype && !isInherited.includes(true)) {
    const parameters = names.map((name, i) => `value${i}`);
    const indexes = new Map(names.map((name, i) => [name, i]));
    declarations = `
      function Row(${parameters}) { ${Array.from(indexes, ([name, i]) => `this[${JSON.stringify(name)}] = value${i};`).join(' ')} }
      Row.prototype = prototype;
      const create = (${parameters}) => new Row(${parameters});
      const makeRow = (values, start) => new Row(${names.map((name, i) => `values[start + ${i}]`)});
      const readRow = (native, returned) => new Row(${columns});`;
  } else {
    /* Fields of a class are defined, where an assignment calls a setter of the prototype. They come on whatever the
     * base class returns */
    declarations = `
      let create, rowValues, rowStart;
      const Base = function () {};
      Base.prototype = prototype;
      class Row extends function () { return new Base(); } {
        ${names.map((name, i) => `[${JSON.stringify(name)}] = rowValues[rowStart + ${i}];`).join(' ')}
      }
      const makeRow = (values, start) => {
        rowValues = values;
        rowStart = start;
        const row = new Row();
        rowValues = undefined; /* A cached shape would keep the last batch alive */
        return row;
      };
      const readRow = (native, returned) => makeRow([${columns}], 0);`;
  }
  const make = compile('prototype', 'readColumn', `'use strict'; ${declarations}
    return {
      create,
      makeRow,
      readRow,
      makeRows(values, rows) {
        for (let start = 0; start < values.length; start += ${names.length}) rows.push(makeRow(values, start));
      },
    };`);
  shape.made = ROWS_BEFORE_COMPILE;
  if (make === undefined) return false;
  Object.assign(shape, make(prototype, readColumn));
  /* Once a property had null and a number in it, V8 expects anything there. Else it puts each double into a box of its own */
  for (const value of [null, 0]) shape.makeRow(names.map(() => value), 0);
  return true;
}

let markAsUntransferable, marked;

/* Keeps a buffer from being transferred where the addon cannot (src/Values.h) */
function mark(buffer) {
  if (buffer === marked) return;
  /* Takes 5 ms to load */
  markAsUntransferable ??= require('node:worker_threads').markAsUntransferable;
  markAsUntransferable(buffer);
  marked = buffer;
}

/* The values that a native method returned, with the blobs that share a buffer (src/Values.h). That is in the place of the
 * first one in it, and null in those of the others */
function withBlobs(values) {
  let buffer;
  for (let i = 0; i < state[SHARED_BLOBS] * 3; i += 3) {
    const index = blobPlaces[i];
    if (values[index] !== null) {
      buffer = values[index];
      if (!locksBuffers) mark(buffer);
    }
    values[index] = new Uint8Array(buffer, blobPlaces[i + 1], blobPlaces[i + 2]);
  }
  return values;
}

/* The same for a single value */
function withBlob(value) {
  if (state[SHARED_BLOBS] === 0) return value;
  if (!locksBuffers) mark(value);
  return new Uint8Array(value, blobPlaces[1], blobPlaces[2]);
}

/* `names` as shape() of a statement gives them */
function getShape(names, prototype) {
  if (prototype !== objectPrototype) return new Shape(names.split('\0'), prototype);
  let shape = shapes.get(names);
  if (shape === undefined) {
    if (shapes.size === MAX_SHAPES) shapes.clear();
    shapes.set(names, shape = new Shape(names.split('\0'), prototype));
  }
  return shape;
}

module.exports = { getShape, withBlobs, withBlob, objectPrototype };
