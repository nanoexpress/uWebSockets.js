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

/* The text of a query out of a template: sql`...` with its values, fragments and helpers becomes one text with $1, $2
 * (? for SQLite) and a list of parameters. A value never becomes a part of the text. A name does, quoted (identifier()) */

const { invalidArgValue } = require('./errors.js');

const { isArray } = Array;

/* What sql(object), sql(array) and sql(rows, 'a', 'b') return: the statement around it says what it becomes */
class SQLHelper {
  constructor(value, keys) {
    if (keys.length === 0 && isObject(value[0])) {
      keys = Object.keys(value[0]);
    } else {
      for (const key of keys) {
        if (typeof key !== 'string' && typeof key !== 'number') throw new Error(`Keys must be strings or numbers: ${String(key)}`);
      }
    }
    this.value = value;
    this.columns = keys;
  }
}

/* What sql.array() returns. `arrayType` undefined: no cast, the server infers the type */
class SQLArrayParameter {
  constructor(serializedValues, arrayType) {
    this.serializedValues = serializedValues;
    this.arrayType = arrayType;
  }
  toString() {
    return this.serializedValues;
  }
  toJSON() {
    return this.serializedValues;
  }
}

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/* A query as a fragment of another. Set by query.js, which needs this file */
let fragmentOf;
function setFragmentOf(fn) {
  fragmentOf = fn;
}

/* Whether the value is anything but one parameter */
function expands(value) {
  return isObject(value) && (fragmentOf(value) !== undefined || value instanceof SQLHelper
    || value instanceof SQLArrayParameter || (isArray(value) && fragmentOf(value[0]) !== undefined));
}

/* Where the words of the text before a helper are looked for. Quoted text and comments are stepped over */
function isWordChar(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c >= 128;
}
const isQuote = c => c === 39 || c === 34 || c === 96;

/* Where the -- comment of the line from `start` to `end` begins, or `end` */
function lineComment(text, start, end) {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (isQuote(c)) {
      i = text.indexOf(text[i], i + 1);
      if (i === -1 || i >= end) break;
    } else if (c === 45 && text.charCodeAt(i + 1) === 45) {
      return i;
    }
  }
  return end;
}

/* The start of the last word that ends at or before `end`, -1 without one */
function lastWord(text, end) {
  let i = end - 1;
  for (; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (isWordChar(c)) break;
    if (isQuote(c)) {
      i = text.lastIndexOf(text[i], i - 1);
    } else if (c === 47 && text.charCodeAt(i - 1) === 42) {
      i = text.lastIndexOf('/*', i - 2);
    } else if (c === 10) {
      const line = text.lastIndexOf('\n', i - 1) + 1;
      const dashes = text.indexOf('--', line);
      if (dashes !== -1 && dashes < i) i = lineComment(text, line, i);
    }
  }
  if (i < 0) return -1;
  while (i > 0 && isWordChar(text.charCodeAt(i - 1))) i--;
  return i;
}

/* None of the keywords looked for is longer than `duplicate` */
function wordAt(text, start) {
  let end = start + 1;
  while (end - start <= 9 && isWordChar(text.charCodeAt(end))) end++;
  return end - start > 9 ? '' : text.slice(start, end).toLowerCase();
}

/* The keyword nearest to the end of the text that says what a helper there stands for. `update` where SET is left to
 * the helper; ON DUPLICATE KEY UPDATE takes none */
function helperPlace(text) {
  for (let at = lastWord(text, text.length); at !== -1; at = lastWord(text, at)) {
    const word = wordAt(text, at);
    if (word === 'insert' || word === 'set' || word === 'where' || word === 'in') return word;
    if (word === 'update') {
      let before = lastWord(text, at);
      if (before === -1 || wordAt(text, before) !== 'key') return word;
      before = lastWord(text, before);
      return before !== -1 && wordAt(text, before) === 'duplicate' ? 'set' : word;
    }
  }
  return '';
}

/* ($1, $2),($3, $4), or (?, ?),(?, ?): kept for the next insert of as many rows, and those of a few more shapes for a
 * program that takes turns with them */
let tuples = { columns: 0, rows: 0, isSQLite: false, text: '' };
const MAX_SHAPES = 4, MAX_SHAPE_TEXT = 64 * 1024;
const shapes = new Map();
/* Every valid list of parameters is below this: more would be refused before it is sent */
const MAX_CACHED_TUPLES = 1024 * 1024;
function tuplesOf(columns, rows, isSQLite) {
  if (tuples.columns !== columns || tuples.rows !== rows || tuples.isSQLite !== isSQLite) {
    const shape = `${columns},${rows},${isSQLite}`;
    let text = shapes.get(shape);
    if (text !== undefined) {
      /* found in the map */
    } else if (isSQLite) {
      const row = `(?${', ?'.repeat(columns - 1)})`;
      text = row + `,${row}`.repeat(rows - 1);
    } else {
      const parts = new Array(rows);
      let number = 0;
      for (let row = 0; row < rows; row++) {
        let item = '(';
        for (let column = 0; column < columns; column++) item += (column === 0 ? '$' : ', $') + ++number;
        parts[row] = item + ')';
      }
      text = parts.join(',');
    }
    if (text.length > MAX_CACHED_TUPLES) return text;
    if (text.length <= MAX_SHAPE_TEXT && !shapes.has(shape)) {
      if (shapes.size === MAX_SHAPES) shapes.delete(shapes.keys().next().value);
      shapes.set(shape, text);
    }
    tuples = { columns, rows, isSQLite, text };
  }
  return tuples.text;
}

/* ("a", "b") VALUES: kept for the next insert of the same columns. `to` is what renamed them */
let header = { columns: [], to: undefined, text: '' };
const isColumnOfHeader = (column, i) => column === header.columns[i];

class Builder {
  constructor(transform, isSQLite) {
    this.text = '';
    this.values = [];
    this.transform = transform;
    this.isSQLite = isSQLite;
  }

  template(strings, values) {
    for (let i = 0; i < strings.length; i++) {
      if (typeof strings[i] !== 'string') throw misused();
      this.text += strings[i];
      /* the space: `${id}and` and `${sql(row)}returning *` are no mistakes */
      if (i < values.length) this.value(values[i], ' ');
    }
  }

  /* `after` follows a parameter and a helper. A fragment is only its own text */
  value(value, after) {
    if (value === undefined) value = this.transform?.undefined ?? null;
    if (expands(value)) {
      const fragment = fragmentOf(value);
      if (fragment !== undefined) return this.fragment(fragment);
      if (value instanceof SQLHelper) {
        this.helper(value);
        this.text += after;
        return;
      }
      if (isArray(value)) {
        for (const part of value) {
          this.text += ' ';
          this.value(part, '');
        }
        this.text += after;
        return;
      }
      if (value.arrayType !== undefined) after = `::${value.arrayType}[]${after}`;
      value = value.serializedValues;
    }
    const number = this.values.push(value);
    this.text += this.isSQLite ? `?${after}` : `$${number}${after}`;
  }

  /* "a", and "a"."b" for a.b. Doubling the quote is all there is to it: inside "" the server knows no other escape,
   * whatever standard_conforming_strings says, and refuses a name that is not valid in the encoding of the client.
   * Only a NUL could end it, for it ends the message */
  identifier(name) {
    const to = this.transform?.column.to;
    name = String(to === undefined ? name : to(String(name)));
    if (name.includes('\0')) throw invalidArgValue('name', name, 'must not contain null bytes');
    if (!name.includes('"') && !name.includes('.')) return `"${name}"`;
    return `"${name.replaceAll('"', '""').replaceAll('.', '"."')}"`;
  }

  fragment({ strings, values, isName, isFile }) {
    if (typeof strings !== 'string') {
      if (!isArray(strings)) throw misused();
      return this.template(strings, values);
    }
    if (isName) {
      this.text += this.identifier(strings);
      return;
    }
    /* its text is still the path */
    if (isFile) throw new SyntaxError('sql.file() cannot be used as a fragment of another query');
    this.text += strings;
    if (values == null) return;
    const count = values.length;
    if (count === undefined && this.isSQLite && Object.keys(values).length > 0) {
      throw new SyntaxError('Nested sql.unsafe() cannot have named parameters: the query around it binds by position');
    }
    if (!(count > 0)) return;
    if (this.values.length > 0 && !this.isSQLite) {
      throw new SyntaxError('Nested sql.unsafe() cannot have values when it follows other parameters: its $1 is the first parameter of the whole query. Use a sql`` fragment for the values');
    }
    for (let i = 0; i < values.length; i++) this.values.push(values[i]);
  }

  helper({ value, columns }) {
    const place = helperPlace(this.text);
    if (place === 'insert') return this.insert(value, columns);
    if (place === 'in') return this.list(value, columns);
    if (place === 'update') this.text += ' SET ';
    else if (place !== 'set') throw new SyntaxError('Helpers are only allowed for INSERT, UPDATE and IN commands');
    this.assignments(value, columns);
  }

  /* ("a", "b") VALUES($1, $2),($3, $4). A column that is undefined in every row is left out */
  insert(rows, columns) {
    const width = columns.length;
    if (width === 0) throw new SyntaxError('Cannot INSERT with no columns');
    const cells = new Array(rows.length * width);
    const defined = new Array(width).fill(false);
    /* every cell is one parameter, and they are the only ones */
    let plain = this.values.length === 0;
    for (let r = 0, at = 0; r < rows.length; r++) {
      const row = rows[r];
      if (row == null) throw new SyntaxError('Cannot use null or undefined as an item in INSERT helper');
      for (let c = 0; c < width; c++, at++) {
        let cell = row[columns[c]];
        if (cell === undefined) cell = this.transform?.undefined;
        cells[at] = cell;
        if (cell === undefined) {
          plain = false;
        } else {
          defined[c] = true;
          if (plain && typeof cell === 'object' && expands(cell)) plain = false;
        }
      }
    }
    if (plain && rows.length > 0) {
      this.text += this.header(columns) + tuplesOf(width, rows.length, this.isSQLite);
      this.values = cells;
      return;
    }
    const names = columns.filter((_, c) => defined[c]);
    if (names.length === 0) throw new SyntaxError('Insert needs to have at least one column with a defined value');
    this.text += this.header(names);
    for (let r = 0, at = 0; r < rows.length; r++) {
      let separator = r === 0 ? '(' : ',(';
      for (let c = 0; c < width; c++, at++) {
        if (!defined[c]) continue;
        this.text += separator;
        this.value(cells[at], '');
        separator = ', ';
      }
      this.text += ')';
    }
  }

  header(columns) {
    const to = this.transform?.column.to;
    if (header.to !== to || header.columns.length !== columns.length || !columns.every(isColumnOfHeader)) {
      header = { columns: columns.slice(), to, text: `(${columns.map(this.identifier, this).join(', ')}) VALUES` };
    }
    return header.text;
  }

  /* ($1, $2). PostgreSQL has no empty list, and nothing is equal to NULL. SQLite has one */
  list(items, columns) {
    if (columns.length > 1) throw new SyntaxError('Cannot use WHERE IN helper with multiple columns');
    if (items.length === 0) {
      this.text += this.isSQLite ? '()' : '(NULL)';
      return;
    }
    for (let i = 0; i < items.length; i++) {
      this.text += i === 0 ? '(' : ', ';
      let item = items[i];
      if (columns.length === 1 && item !== undefined) {
        if (item === null) throw new SyntaxError('Cannot use null as an item in WHERE IN helper with a column');
        item = item[columns[0]];
      }
      this.value(item, '');
    }
    this.text += ')';
  }

  /* "a" = $1, "b" = $2. What is undefined is left out */
  assignments(rows, columns) {
    if (rows.length > 1) throw new SyntaxError('Cannot use array of objects for UPDATE');
    const row = rows[0];
    if (row == null) throw new SyntaxError('Cannot use null or undefined as an item in UPDATE helper');
    let separator = '';
    for (const column of columns) {
      let cell = row[column];
      if (cell === undefined) cell = this.transform?.undefined;
      if (cell === undefined) continue;
      this.text += `${separator}${this.identifier(column)} = `;
      this.value(cell, '');
      separator = ', ';
    }
    if (separator === '') throw new SyntaxError('Update needs to have at least one column');
  }
}

function misused() {
  return new SyntaxError('Invalid query: SQL Fragment cannot be executed or was misused');
}

/* The text of a template whose values are all one parameter each does not depend on them */
const texts = new WeakMap(), sqliteTexts = new WeakMap();

/* Returns the text. `request.parameters`, which are `values`, are replaced where a value is not one parameter */
function buildText(strings, values, transform, request, isSQLite) {
  if (typeof strings === 'string') return strings;
  if (!isArray(strings)) throw misused();
  let plain = true;
  for (let i = 0; i < values.length && plain; i++) {
    const value = values[i];
    if (value === undefined && transform !== undefined) plain = false;
    else if (typeof value === 'object' || typeof value === 'function') plain = !expands(value);
  }
  if (plain) {
    const cache = isSQLite ? sqliteTexts : texts;
    const text = cache.get(strings);
    if (text !== undefined) return text;
    const builder = new Builder(transform, isSQLite);
    builder.template(strings, values);
    /* as a template object is, and what a program puts together need not be */
    if (Object.isFrozen(strings)) cache.set(strings, builder.text);
    return builder.text;
  }
  const builder = new Builder(transform, isSQLite);
  builder.template(strings, values);
  request.parameters = builder.values;
  return builder.text;
}

/* The renaming of columns: SQL.camel and the rest. A function with `column` renames in that direction only */
function upperAfterUnderscores(name, first) {
  for (let i = 1; i < name.length; i++) first += name[i] === '_' && i + 1 < name.length ? name[++i].toUpperCase() : name[i];
  return first;
}
const toCamel = name => upperAfterUnderscores(name, name.slice(0, 1));
const toPascal = name => upperAfterUnderscores(name, name.slice(0, 1).toUpperCase());
const toKebab = name => name.replaceAll('_', '-');
const fromCamel = name => name.replace(/[A-Z]/g, '_$&').toLowerCase();
const fromPascal = name => (name.slice(0, 1) + name.slice(1).replace(/[A-Z]/g, '_$&')).toLowerCase();
const fromKebab = name => name.replaceAll('-', '_');
for (const from of [toCamel, toPascal, toKebab]) from.column = { from };
for (const to of [fromCamel, fromPascal, fromKebab]) to.column = { to };
const transforms = {
  camel: { column: { from: toCamel, to: fromCamel } },
  pascal: { column: { from: toPascal, to: fromPascal } },
  kebab: { column: { from: toKebab, to: fromKebab } },
  toCamel, toPascal, toKebab, fromCamel, fromPascal, fromKebab,
};

module.exports = { SQLHelper, SQLArrayParameter, setFragmentOf, buildText, transforms, isObject };
