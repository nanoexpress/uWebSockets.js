'use strict';

/* Random sequences of calls. Each has a number that decides all of it, so that both engines do the same:
 *   node random.js <first number> <how many> [log]
 * prints a line for each sequence, with a digest of what every call returned or threw and of what the databases held
 * after it. With `log` it prints every call instead. Run by run.js, which compares the lines of Bun and of Node.js.
 *
 * Nothing here depends on the garbage collector, on time or on chance: what a sequence makes it keeps until its end.
 * With --expose-gc it keeps nothing and collects after each call, which is of use with an addon built for ASan. */

const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { Database, constants } = require('..');
const { outcome } = require('./show.js');
const { values: kinds, texts: brokenTexts } = require('./values.js');

const [first = 1, count = 1000, log] = process.argv.slice(2);

const folder = mkdtempSync(join(tmpdir(), 'sqlite-random-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));

/* Numbers that look random and are the same for the same start (mulberry32) */
class Random {
  constructor(seed) {
    this.state = Math.imul(seed, 0x9e3779b1) >>> 0;
  }

  next() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  below(n) {
    return Math.floor(this.next() * n);
  }

  /* True once in n times */
  oneIn(n) {
    return this.below(n) === 0;
  }

  of(list) {
    return list[this.below(list.length)];
  }

  /* One of [weight, item] */
  weighted(list) {
    let at = this.below(list.reduce((sum, [weight]) => sum + weight, 0));
    return list.find(([weight]) => (at -= weight) < 0)[1];
  }
}

/* Planes of Unicode with characters in them, the surrogates among them, and the last of all */
const planes = [[0x00, 0x7f], [0x80, 0xff], [0x100, 0x7ff], [0x800, 0xfff], [0x4e00, 0x9fff], [0xd7f0, 0xe010], [0xfff0, 0xffff], [0x10000, 0x1ffff], [0x20000, 0x2ffff], [0x30000, 0x3ffff], [0x40000, 0xdffff], [0xe0000, 0xeffff], [0xf0000, 0x10ffff]];
const boundaries = [0n, 1n, 127n, 128n, 255n, 256n, 32767n, 32768n, 65535n, 65536n, 8388607n, 8388608n, 2147483647n, 2147483648n, 4294967295n, 4294967296n, 140737488355327n, 140737488355328n, 9007199254740991n, 9007199254740992n, 9007199254740993n, 9223372036854775807n, 9223372036854775808n, 18446744073709551615n];
/* The members of Math have another order in each engine. A Proxy is in kept.js */
const { namespace, proxy, ...others } = kinds;
const oddValues = Object.values(others);

/* After the highest rowid SQLite takes one by chance */
const integerKey = 'id integer primary key check (id < 9223372036854775807)';
const columns = ['a', 'b', 'c', 'id', '"two words"', '"__proto__"', '"constructor"', '"é"', '"1"', '"a"', 'rowid', '"x""y"', '"🦊"', '"then"'];
const types = ['', 'integer', 'text', 'real', 'blob', 'int', 'numeric', 'boolean', 'datetime', 'varchar(10)', 'any'];
const literals = ['1', '-1', '0', '1.5', "'x'", "''", "x'00ff'", "x''", 'null', '9007199254740993', '-9223372036854775808', '9223372036854775807', '9223372036854775808', '1e999', "'é東🦊'", "'a' || char(0) || 'b'", 'char(55358)', 'zeroblob(70)', "cast(x'80c3' as text)", "cast(x'eda080' as text)", 'true', "'12'"];
const parameterNames = ['?', '?1', '?2', '?3', '$a', ':a', '@a', '$b', ':b', '@b', '$é', '$a::b', '$1', ':2', '?', '?', '$a', '$b'];

/* One sequence and what it has at hand */
class Sequence {
  constructor(number) {
    this.random = new Random(number);
    this.number = number;
    this.lines = [];
    this.databases = [undefined, undefined];
    this.statements = Array(6);
    this.earlier = [];
    this.iterators = Array(4);
    /* A dropped statement would be finalized when the collector runs */
    this.made = [];
    this.depth = 0;
    this.names = 0;
  }

  note(name, fn) {
    /* SQLite gives the file that VACUUM writes a name by chance */
    this.lines.push(`${'  '.repeat(this.depth)}${name} => ${outcome(fn).replaceAll(folder, '<folder>')}`.replace(/vacuum_[0-9a-f]{16}/g, 'vacuum'));
  }

  keep(thing) {
    if (globalThis.gc === undefined) this.made.push(thing);
  }

  /* --- values and parameters --- */

  text(length) {
    let text = '';
    for (let i = 0; i < length; i++) {
      const [from, to] = this.random.of(planes);
      text += String.fromCodePoint(from + this.random.below(to - from + 1));
    }
    return text;
  }

  value() {
    const { random } = this;
    return random.weighted([
      [4, () => random.below(10)],
      [3, () => Number(random.of(boundaries)) * (random.oneIn(2) ? 1 : -1)],
      [3, () => random.of(boundaries) * (random.oneIn(2) ? 1n : -1n) - BigInt(random.below(2))],
      [2, () => new Float64Array(new Uint32Array([random.below(2 ** 32), random.below(2 ** 32)]).buffer)[0]],
      [4, () => this.text(random.below(6))],
      [2, () => `${random.of(['', 'x', 'é', '東'])}${'ab'.repeat(random.below(60))}`],
      [1, () => this.text(random.below(400))],
      [2, () => Uint8Array.from({ length: random.below(random.of([4, 70, 70, 1500])) }, () => random.below(256))],
      [1, () => random.of(brokenTexts)],
      [2, () => null],
      [1, () => undefined],
      [1, () => random.oneIn(2)],
      [1, () => random.of(oddValues)],
    ])();
  }

  values(n) {
    return Array.from({ length: n }, () => this.value());
  }

  /* Arguments for a statement with these parameters (their text in the SQL), right ones most of the time */
  args(names) {
    const { random } = this;
    const n = names.length;
    const byName = () => {
      const object = random.oneIn(8) ? Object.create(random.oneIn(2) ? null : { $a: 1, a: 1 }) : {};
      const prefix = random.below(4);
      names.forEach((name, i) => {
        if (random.oneIn(12)) return;
        const bare = name.slice(1);
        const key = name === '?' ? random.of([i, i + 1]) : prefix === 0 ? bare : prefix === 1 ? name : random.of([name, bare, `$${bare}`, i]);
        object[key] = this.value();
      });
      if (random.oneIn(6)) object[random.of(['a', '$a', 'x', '1', 0, 1])] = this.value();
      return object;
    };
    return random.weighted([
      [6, () => this.values(n)],
      [3, () => [this.values(n)]],
      [5, () => [byName()]],
      [2, () => []],
      [1, () => this.values(random.below(4))],
      [1, () => [this.values(random.below(4))]],
      [1, () => [byName(), ...this.values(random.below(2))]],
      [1, () => [this.value()]],
      [1, () => [Object.assign(Array(n), this.values(random.below(n + 1)))]],
    ])();
  }

  /* --- SQL --- */

  table() {
    return this.random.of(['t', 't', 't', 'u', 'u', 'v', '"t t"', 'w']);
  }

  column() {
    return this.random.of(columns);
  }

  /* An expression, with the parameters it has added to names */
  expression(names, depth = 0) {
    const { random } = this;
    const parameter = () => {
      const name = random.of(parameterNames);
      if (name === '?' || !names.includes(name)) names.push(name);
      return name;
    };
    const next = () => this.expression(names, depth + 1);
    if (depth > 2) return random.oneIn(2) ? random.of(literals) : parameter();
    return random.weighted([
      [6, parameter],
      [4, () => random.of(literals)],
      [4, () => this.column()],
      [1, () => `(${next()} ${random.of(['+', '-', '*', '/', '||', '=', '<', 'is', 'and', 'or', '%', '&'])} ${next()})`],
      [1, () => `${random.of(['typeof', 'length', 'hex', 'quote', 'abs', 'upper', 'unicode', 'json_quote', 'sum', 'count', 'max', 'total'])}(${next()})`],
      [1, () => `cast(${next()} as ${random.of(['text', 'blob', 'integer', 'real', 'numeric'])})`],
      [1, () => `${random.of(['twice', 'fails', 'asks', 'list'])}(${next()})`],
      [1, () => `case when ${next()} then ${next()} else ${next()} end`],
    ])();
  }

  where(names) {
    return this.random.oneIn(2) ? '' : ` where ${this.expression(names)} ${this.random.of(['=', '>', '<=', 'is not', '<>'])} ${this.expression(names)}`;
  }

  /* { sql, names } */
  query() {
    const { random } = this;
    const names = [];
    const expressions = (n) => Array.from({ length: n }, () => this.expression(names)).join(', ');
    const sql = random.weighted([
      [5, () => `select * from ${this.table()}${this.where(names)}`],
      [4, () => `select ${expressions(1 + random.below(3))}`],
      [4, () => `select ${expressions(1 + random.below(3))} from ${this.table()}${this.where(names)}${random.oneIn(3) ? ` order by ${1 + random.below(2)}${random.of(['', ' desc'])}` : ''}${random.oneIn(4) ? ` limit ${random.below(4)}` : ''}`],
      [2, () => `select ${this.expression(names)} as ${this.column()}, ${this.expression(names)} as ${this.column()} from ${this.table()}`],
      [2, () => `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${random.of([3, 20, 100, 1100])}) select ${random.of(['i', 'i, i * 0.5', "i, 'row ' || i as t", 'zeroblob(i % 80) as z', "i, cast(i as blob) as b, case i % 3 when 0 then null else i end as m"])} from n`],
      [1, () => `values (${expressions(2)}), (${expressions(2)})`],
      [1, () => `select * from ${this.table()} union all select * from ${this.table()}`],
      [1, () => `pragma ${random.of(['table_info(t)', 'user_version', 'user_version = 7', 'foreign_keys = on', 'foreign_key_check', 'integrity_check', 'recursive_triggers = on', 'query_only = on', 'query_only = off', 'nothing', 'cache_size = 10', 'journal_mode', 'auto_vacuum'])}`],
      [1, () => `explain query plan select * from ${this.table()}${this.where(names)}`],
    ])();
    return { sql, names };
  }

  change() {
    const { random } = this;
    const names = [];
    const table = this.table();
    const value = () => this.expression(names);
    const returning = random.oneIn(5) ? ` returning ${random.of(['*', 'rowid', 'a', 'a, b'])}` : '';
    const sql = random.weighted([
      [6, () => `insert ${random.of(['', '', '', 'or ignore ', 'or replace ', 'or rollback ', 'or fail '])}into ${table} (a, b) values (${value()}, ${value()})${returning}`],
      [2, () => `insert into ${table} values (${value()}, ${value()}, ${value()})${returning}`],
      [2, () => `insert into ${table} (a) select a from ${this.table()} limit 5${returning}`],
      [1, () => `insert into ${table} default values${returning}`],
      [3, () => `update ${table} set ${this.random.of(['a', 'b', 'c', 'id'])} = ${value()}${this.where(names)}${returning}`],
      [2, () => `delete from ${table}${this.where(names)}${returning}`],
      [1, () => `delete from ${table} order by rowid desc limit 1`],
    ])();
    return { sql, names };
  }

  definition() {
    const { random } = this;
    const table = this.table();
    const column = () => `${this.column()} ${random.of(types)}${random.weighted([[10, ''], [1, ' not null'], [1, ' unique'], [1, ' default 5'], [1, ' check (a > 0)'], [1, ' collate nocase'], [1, ' generated always as (1)']])}`;
    return random.weighted([
      [6, () => `create table ${random.oneIn(3) ? 'if not exists ' : ''}${table} (${random.of([integerKey, 'id', 'id int primary key'])}, a ${random.of(types)}, b ${random.of(types)}${random.oneIn(3) ? `, ${column()}` : ''})${random.weighted([[8, ''], [1, ' without rowid'], [1, ' strict']])}`],
      [2, () => `drop table ${random.oneIn(2) ? 'if exists ' : ''}${table}`],
      [3, () => `alter table ${table} ${random.of([`add column ${column()}`, `rename column a to ${this.column()}`, `rename column ${this.column()} to a`, `drop column ${this.column()}`, `rename to ${this.table()}`])}`],
      [2, () => `create ${random.of(['', 'unique '])}index i${random.below(3)} on ${table} (${this.column()})`],
      [1, () => `drop index i${random.below(3)}`],
      [1, () => `create trigger r${random.below(2)} after insert on ${table} begin ${random.of(['insert into u (a) values (new.a)', "select raise(abort, 'no more')", 'update t set b = new.a', 'delete from v'])}; end`],
      [1, () => `create ${random.of(['', 'temp '])}view w as select ${this.expression([])} as a, b from ${this.table()}`],
      [1, () => `drop view w`],
      [1, () => random.of(['vacuum', 'analyze', 'reindex'])],
    ])();
  }

  broken() {
    const { random } = this;
    const { sql } = random.oneIn(2) ? this.query() : this.change();
    return random.weighted([
      [3, () => sql.slice(0, random.below(sql.length))],
      [2, () => { const at = random.below(sql.length); return `${sql.slice(0, at)}${random.of(["'", '"', ';', '\0', '(', ')', 'é', '🦊', '--', '/*', '$', '?0', ' , ', '\n', '?250001', '\ud83e'])}${sql.slice(at)}`; }],
      [1, () => random.of(['', ' ', ';', ';;', '-- nothing', '/* nothing */', '\0', 'select', 'select 1; select 2', 'select 1;', ' select 1 ; ', 'select 1; selec', 'nothing', 'select 1 -- x', '/* x */ select 1 as a /* y */; -- z', 'begin; select 1', 'select 1 as "a', undefined, null, 5, {}])],
    ])();
  }

  /* Often one that was there before: statements with the same SQL share what they can */
  statement() {
    const { random } = this;
    if (this.earlier.length > 0 && random.oneIn(3)) return random.of(this.earlier);
    const statement = random.weighted([[6, () => this.query()], [4, () => this.change()], [1, () => ({ sql: this.broken(), names: ['?', '?'] })], [1, () => ({ sql: this.definition(), names: [] })]])();
    this.earlier.push(statement);
    return statement;
  }

  /* --- calls --- */

  open(slot) {
    const { random } = this;
    const options = random.weighted([[4, undefined], [3, { strict: true }], [3, { safeIntegers: true }], [2, { strict: true, safeIntegers: true }], [1, { readonly: true }], [1, { create: true }], [1, { readwrite: true }], [1, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE]]);
    const name = random.weighted([[12, ':memory:'], [2, ''], [2, undefined], [2, join(folder, `${this.number}.db`)]]);
    this.note(`databases[${slot}] = new Database(${JSON.stringify(name)?.replace(folder, '<folder>')}, ${JSON.stringify(options)})`, () => {
      const db = new Database(name, options);
      this.use(slot, db);
      if (name?.startsWith(folder)) db.run('pragma synchronous = off');
      return db.filename;
    });
  }

  use(slot, db) {
    this.databases[slot] = db;
    this.keep(db);
    db.function('twice', { deterministic: true }, (a) => typeof a === 'string' ? a + a : a);
    db.function('fails', (a) => { if (a === null || a === 1 || a === 1n) throw new RangeError('of a function'); return a; });
    db.function('asks', (a) => db.query('select count(*) as n from t').get()?.n ?? a);
    db.aggregate('list', { start: () => [], step: (list, a) => { list.push(a); }, result: (list) => outcome(() => list) });
  }

  db() {
    const slot = this.random.oneIn(5) ? 1 : 0;
    if (this.databases[slot] === undefined) this.open(slot);
    /* to open it can fail */
    if (this.databases[slot] === undefined) this.use(slot, new Database());
    return this.databases[slot];
  }

  label(db) {
    return `databases[${this.databases.indexOf(db)}]`;
  }

  show(args) {
    return outcome(() => args).slice(1, -1);
  }

  run() {
    const db = this.db();
    const { sql, names } = this.random.weighted([[5, () => this.change()], [4, () => ({ sql: this.definition(), names: [] })], [1, () => this.query()], [1, () => ({ sql: this.broken(), names: [] })], [1, () => ({ sql: `${this.definition()}; ${this.definition()}; ${this.change().sql}`, names: [] })]])();
    const args = names.length === 0 && !this.random.oneIn(5) ? [] : this.args(names);
    this.note(`${this.label(db)}.run(${JSON.stringify(sql)}, ${this.show(args)})`, () => db.run(sql, ...args));
  }

  markPreparedAgain(db, sql) {
    for (const entry of this.statements) if (entry?.db === db && entry.sql === sql) entry.isPreparedAgain = true;
  }

  prepare() {
    const { random } = this;
    const db = this.db();
    const slot = random.below(this.statements.length);
    const { sql, names } = this.statement();
    const method = random.oneIn(3) ? 'query' : 'prepare';
    const args = method === 'prepare' && random.oneIn(4) ? this.args(names) : [];
    const name = `statements[${slot}]`;
    this.markPreparedAgain(db, sql);
    this.note(`${name} = ${this.label(db)}.${method}(${JSON.stringify(sql)}, ${this.show(args)})`, () => {
      const statement = db[method](sql, ...args);
      this.keep(statement);
      this.statements[slot] = { statement, names, name, db, sql };
      return [statement.paramsCount, statement.columnNames];
    });
    if (random.oneIn(2)) this.call(this.statements[slot]);
  }

  call(entry = this.random.of(this.statements)) {
    if (entry === undefined) return this.prepare();
    const { random } = this;
    const { statement, names, name } = entry;
    const args = this.args(names);
    const method = random.of(['get', 'get', 'all', 'all', 'values', 'raw', 'run', 'run', 'iterate']);
    if (method === 'iterate') return this.note(`[...${name}.iterate(${this.show(args)})]`, () => { const rows = []; for (const row of statement.iterate(...args)) if (rows.push(row) === 10) break; return rows; });
    this.note(`${name}.${method}(${this.show(args)})`, () => statement[method](...args));
  }

  other() {
    const entry = this.random.of(this.statements);
    if (entry === undefined) return;
    const { statement, name } = entry;
    const [text, use] = this.random.weighted([
      [2, ['.columnNames', () => statement.columnNames]], [2, ['.columnTypes', () => statement.columnTypes]], [2, ['.declaredTypes', () => statement.declaredTypes]], [1, ['.paramsCount', () => statement.paramsCount]], [1, ['.isFinalized', () => statement.isFinalized]],
      [1, ['.reader, readonly', () => [statement.reader, statement.readonly]]], [2, ['.toString()', () => statement.toString()]], [1, ['.toJSON()', () => statement.toJSON()]],
      [1, ['.safeIntegers()', () => statement.safeIntegers()]], [1, ['.safeIntegers(true)', () => statement.safeIntegers(true) === statement]], [1, ['.safeIntegers(false)', () => statement.safeIntegers(false) === statement]],
      [1, ['.as(Map)', () => statement.as(Map) === statement]], [1, ['.as(undefined)', () => statement.as(undefined) === statement]], [1, ['.as(class)', () => statement.as(class Row { get a() { return 'inherited'; } }) === statement]], [1, ['.as(1)', () => statement.as(1)]],
      [3, ['.finalize()', () => statement.finalize()]], [1, ['[Symbol.dispose]()', () => statement[Symbol.dispose]()]],
    ]);
    /* In kept.js: the properties that tell what SQLite compiled, after the same SQL was prepared again */
    if (entry.isPreparedAgain && !/^(?:\.safeIntegers|\.as|\.finalize|\[)/.test(text)) return;
    this.note(`${name}${text}`, use);
  }

  iterate() {
    const { random } = this;
    const slot = random.below(this.iterators.length);
    const entry = random.of(this.statements);
    if (entry === undefined) return this.prepare();
    const args = this.args(entry.names);
    this.note(`iterators[${slot}] = ${entry.name}.iterate(${this.show(args)})`, () => { this.iterators[slot] = entry.statement.iterate(...args); this.keep(this.iterators[slot]); });
    if (random.oneIn(2)) this.advance(slot);
  }

  advance(slot = this.random.below(this.iterators.length)) {
    const iterator = this.iterators[slot];
    if (iterator === undefined) return this.iterate();
    const [text, use] = this.random.weighted([[6, ['next()', () => iterator.next()]], [2, ['next() three times', () => [iterator.next(), iterator.next(), iterator.next()]]], [1, ['return(5)', () => iterator.return(5)]], [1, ["throw(new Error('into it'))", () => iterator.throw(new Error('into it'))]]]);
    this.note(`iterators[${slot}].${text}`, use);
  }

  transaction() {
    const { random } = this;
    const db = this.db();
    const fails = random.oneIn(4);
    const mode = random.of([undefined, undefined, 'deferred', 'immediate', 'exclusive', 'default']);
    const steps = 1 + random.below(4);
    this.note(`${this.label(db)}.transaction(${steps} steps${fails ? ', then throw' : ''})${mode ? `.${mode}` : ''}(1, 2)`, () => {
      const transaction = db.transaction((...args) => {
        this.depth++;
        try {
          for (let i = 0; i < steps; i++) this.step();
        } finally {
          this.depth--;
        }
        if (fails) throw new RangeError('of the transaction');
        return [args, db.inTransaction];
      });
      return (mode ? transaction[mode] : transaction)(1, 2);
    });
  }

  raw() {
    const db = this.db();
    const sql = this.random.of(['begin', 'begin', 'begin immediate', 'commit', 'commit', 'rollback', 'rollback', 'savepoint s', 'release s', 'rollback to s', 'end']);
    this.note(`${this.label(db)}.exec('${sql}')`, () => db.exec(sql));
  }

  close() {
    const { random } = this;
    const db = this.db();
    const args = random.weighted([[3, []], [1, [true]], [1, [false]]]);
    this.note(`${this.label(db)}.close(${args})`, () => db.close(...args));
    if (random.oneIn(2)) this.open(this.databases.indexOf(db));
  }

  serialize() {
    const { random } = this;
    const db = this.db();
    let bytes;
    this.note(`${this.label(db)}.serialize()`, () => { bytes = db.serialize(); return [bytes.constructor.name, bytes.length, createHash('md5').update(bytes).digest('hex')]; });
    if (bytes === undefined || random.oneIn(2)) return;
    const slot = random.below(2);
    if (random.oneIn(4)) for (let i = 0; i < 3; i++) bytes[random.below(Math.min(bytes.length, 4096))] = random.below(256);
    const options = random.of([undefined, undefined, true, false, { readonly: true }, { strict: true, safeIntegers: true }]);
    this.note(`databases[${slot}] = Database.deserialize(those, ${JSON.stringify(options)})`, () => { this.use(slot, Database.deserialize(bytes, options)); });
  }

  hook() {
    const { random } = this;
    const db = this.db();
    const name = random.of(['onInsert', 'onUpdate', 'onDelete']);
    const isSet = random.oneIn(2);
    this.note(`${this.label(db)}.${name} = ${isSet ? 'note' : null}`, () => { db[name] = isSet ? (database, ...args) => { this.note(`  ${name} ${this.show(args)}`, () => db.inTransaction); } : null; });
  }

  step() {
    const at = this.random.weighted([[6, 'run'], [6, 'prepare'], [9, 'call'], [3, 'other'], [3, 'iterate'], [4, 'advance'], [this.depth < 4 ? 3 : 0, 'transaction'], [2, 'raw'], [1, 'close'], [1, 'serialize'], [1, 'hook']]);
    this[at]();
    globalThis.gc?.();
  }

  /* What a database holds. Its statements are finalized: one that is left keeps a closed database and the lock on its
   * file until the collector runs */
  dump(db) {
    const read = (sql) => outcome(() => {
      this.markPreparedAgain(db, sql);
      const statement = db.prepare(sql);
      try {
        return statement.safeIntegers(true).all();
      } finally {
        statement.finalize();
      }
    });
    return [db.inTransaction, read('select type, name, sql from sqlite_schema order by rowid'), ...['t', 'u', 'v', '"t t"', 'w'].map((table) => read(`select * from ${table}`))].join(' ');
  }

  play() {
    const { random } = this;
    this.open(0);
    this.note('tables', () => this.db().run(`create table if not exists t (${integerKey}, a, b); create table if not exists u (${integerKey}, a text, b real); insert into t (a, b) values (1, 'x'), (2.5, x'00ff'), (null, 'é東🦊')`));
    for (let left = 5 + random.below(25); left > 0; left--) {
      this.step();
      for (const db of this.databases) if (db !== undefined) this.note('  inTransaction', () => db.inTransaction);
      if (random.oneIn(6)) for (const db of this.databases) if (db !== undefined) this.lines.push(`  holds ${outcome(() => this.dump(db))}`);
    }
    for (const db of this.databases) if (db !== undefined) this.lines.push(`at the end ${outcome(() => this.dump(db))}`);
    /* Most are left to the collector, as they would be in a program */
    if (random.oneIn(3)) for (const db of this.databases) if (db !== undefined) this.note('close', () => db.close(random.oneIn(2)));
    rmSync(join(folder, `${this.number}.db`), { force: true });
    return this.lines;
  }
}

for (let number = Number(first); number < Number(first) + Number(count); number++) {
  const lines = new Sequence(number).play();
  console.log(log ? lines.join('\n') : `${number} ${lines.length} ${createHash('md5').update(lines.join('\n')).digest('hex')}`);
}
