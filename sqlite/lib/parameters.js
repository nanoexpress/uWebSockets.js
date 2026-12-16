'use strict';

/* What the arguments of a call mean as parameters of a statement */

const { binding, describeError, createNulError } = require('./binding.js');
const { compile } = require('./compile.js');

const { getPrototypeOf, hasOwn, prototype: objectPrototype } = Object;

const VALUE = 0, LIST = 1, NAMED = 2;

/* To compile takes as long as to read some 1000 objects without */
const READS_BEFORE_COMPILE = 1000;

/* Objects of the runtime that are ordinary ones for V8, and for Bun no objects with named parameters: to take a URL for
 * one would store NULL in its place */
const VALUE_TAGS = new Set([
  'Array Iterator', 'String Iterator', 'RegExp String Iterator', 'Iterator Helper', 'Iterator', 'URL', 'URLSearchParams', 'Headers', 'FormData', 'Blob', 'File', 'Request', 'Response', 'Event', 'CustomEvent', 'MessageEvent', 'TextDecoder', 'Crypto', 'global',
]);

/* What the first argument is: the list of all values, an object that has them by name, or one value itself */
function kindOf(value) {
  if (typeof value !== 'object' || value === null) return VALUE;
  if (getPrototypeOf(value) === objectPrototype) return NAMED;
  const kind = binding.kindOf(value);
  return kind === NAMED && VALUE_TAGS.has(value[Symbol.toStringTag]) ? VALUE : kind;
}

/* $1 is the property "1", and with that the second value of an array */
function isIndex(name) {
  return /^(?:0|[1-9]\d{0,9})$/.test(name) && Number(name) < 4294967295;
}

/* The keys that parameters have in an object: $id has "$id" and "id", the second one "?2" and "1" when it is ?2 and
 * only "1" when it is ? */
class Keys {
  constructor(names, isStrict) {
    const prefixed = names.map((name, i) => name ?? i);
    const bare = names.map((name, i) => name === null || name[0] === '?' ? i : name.slice(1));
    this.names = names;
    this.isStrict = isStrict;
    this.first = isStrict ? bare : prefixed;
    this.second = isStrict ? prefixed : bare;
    this.reads = 0;
    /* As read(), and undefined for what is not a plain object with all of the first keys */
    this.readPlain = () => undefined;
  }

  /* The value of each parameter. One without is NULL, and under `strict` an error */
  read(statement, object) {
    const { first, second } = this;
    if (++this.reads === READS_BEFORE_COMPILE) this.compile();
    const values = new Array(first.length);
    for (let i = 0; i < first.length; i++) {
      let key = first[i];
      if (hasOwn(object, key) || hasOwn(object, key = second[i])) values[i] = object[key];
      else if (this.isStrict) this.fail(statement, values.slice(0, i), i);
      else values[i] = null;
    }
    return values;
  }

  compile() {
    /* One that every object has is not asked for with `in` */
    if (this.first.some((key) => key in objectPrototype)) return;
    const keys = this.first.map((key) => JSON.stringify(String(key)));
    /* The prototype comes last: before V8 knows the type of the object, to ask for it takes longer than all the rest */
    const create = compile('getPrototypeOf', 'objectPrototype', `'use strict'; return (object) => {
      if (${keys.map((key) => `${key} in object`).join(' && ')} && getPrototypeOf(object) === objectPrototype) return [${keys.map((key) => `object[${key}]`)}];
    };`);
    if (create !== undefined) this.readPlain = create(getPrototypeOf, objectPrototype);
  }

  fail(statement, values, i) {
    /* What is wrong with one before it comes first */
    statement.bind(values, false);
    const name = this.names[i];
    if (name === null) throw new Error(`Missing parameter "?${i + 1}"`);
    /* Once one has a number, all are named as in the SQL */
    const hasNumber = this.names.some((name) => name !== null && (name[0] === '?' || isIndex(name.slice(1))));
    throw new Error(`Missing parameter "${hasNumber ? name : name.slice(1)}"`);
  }
}

/* Binds the values of a list or an object to a native statement */
function bindAll(statement, values, isStrict) {
  const isList = kindOf(values) === LIST;
  statement.bind(isList ? values : new Keys(statement.parameterNames(), isStrict).read(statement, values), true);
}

/* run() of a database prepares in the addon, which calls this back */
binding.setFunctions(describeError, createNulError, bindAll);

module.exports = { VALUE, LIST, NAMED, kindOf, Keys, bindAll };
