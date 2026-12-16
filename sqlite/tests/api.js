'use strict';

/* Each call of the API with each kind of argument. Prints a line for each, which run.js compares between `bun:sqlite` on
 * Bun and this package on Node.js: what it returns or throws, with every type, class and property */

const { mkdtempSync, rmSync, existsSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const sqlite = require('..');
const { outcome } = require('./show.js');
const { values, texts } = require('./values.js');

const { Database, Statement, SQLiteError, constants } = sqlite;

const folder = mkdtempSync(join(tmpdir(), 'sqlite-api-'));
const file = (name) => join(folder, name);
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));

const lines = [];
let section;
const is = (name, fn) => lines.push(`${section} | ${name} | ${outcome(fn)}`.replaceAll(folder, '<folder>'));

const methods = ['get', 'all', 'values', 'raw', 'run', 'iterate'];
const call = (statement, method, ...args) => method === 'iterate' ? [...statement.iterate(...args)] : statement[method](...args);

section = 'module';
is('exports', () => Object.keys(sqlite).sort());
is('default', () => sqlite.default === Database);
is('constants', () => constants);
is('a constant', () => Object.getOwnPropertyDescriptor(constants, 'SQLITE_OPEN_READONLY'));
is('names', () => [Database.name, Statement.name, SQLiteError.name]);
is('members of a Database', () => Object.getOwnPropertyNames(Database.prototype).sort());
is('members of a Statement', () => Object.getOwnPropertyNames(Statement.prototype).sort());
is('members of the class', () => Object.getOwnPropertyNames(Database).sort());
is('MAX_QUERY_CACHE_SIZE', () => Database.MAX_QUERY_CACHE_SIZE);
is('sqlite-type', () => Database.prototype[Symbol.for('sqlite-type')]);
is('new SQLiteError', () => new SQLiteError('x'));
is('instanceof SQLiteError', () => [SQLiteError.prototype instanceof Error, new Error('x') instanceof SQLiteError, null instanceof SQLiteError]);
is('setCustomSQLite', () => Database.setCustomSQLite('/nowhere'));
is('setCustomSQLite of a number', () => Database.setCustomSQLite(1));
is('setCustomSQLite with a zero', () => Database.setCustomSQLite('a\0b'));
{
  const db = new Database();
  is('version', () => db.query('select sqlite_version() as version, sqlite_source_id() as source').get());
  is('compile options', () => db.query('pragma compile_options').values().flat().filter((option) => !/^(COMPILER|THREADSAFE|DEFAULT_MEMSTATUS)/.test(option)));
  is('functions', () => db.query('select distinct name, narg, flags from pragma_function_list order by 1, 2').all());
  is('modules', () => db.query('select name from pragma_module_list order by 1').values().flat());
  is('collations', () => db.query('select name from pragma_collation_list order by 1').values().flat());
  for (const name of ['foreign_keys', 'trusted_schema', 'recursive_triggers', 'cache_size', 'page_size', 'busy_timeout', 'journal_mode', 'synchronous', 'temp_store', 'encoding', 'secure_delete', 'auto_vacuum']) is(name, () => db.query(`pragma ${name}`).get());
  is('delete with a limit', () => [db.run('create table deleted (a); insert into deleted values (1), (2), (3)'), db.run('delete from deleted order by a desc limit 1'), db.query('select * from deleted').all()]);
  is('percentile, math and json', () => db.query('select percentile(a, 50) as p, median(a) as m, acos(1) as c, json_extract(\'{"a":[1,2]}\', \'$.a[1]\') as j from deleted').get());
  is('fts5', () => [db.run('create virtual table words using fts5(word)'), db.run("insert into words values ('a quick fox')"), db.query("select * from words where words match 'quick'").all()]);
  is('fts3', () => [db.run('create virtual table old using fts3(word)'), db.run("insert into old values ('a quick fox')"), db.query("select * from old where word match 'quick OR slow'").all()]);
  is('rtree', () => [db.run('create virtual table boxes using rtree(id, x0, x1)'), db.run('insert into boxes values (1, 0, 2)'), db.query('select * from boxes where x0 < 1').all()]);
  is('geopoly', () => db.query("select geopoly_area('[[0,0],[1,0],[1,1],[0,1],[0,0]]') as area").get());
  is('dbstat', () => db.query('select name, pageno from dbstat order by 1, 2 limit 1').all());
  is('defensive', () => db.run('pragma writable_schema = on; update sqlite_schema set sql = 1'));
  db.close();
}

section = 'open';
for (const [name, options] of Object.entries({
  none: undefined, empty: {}, null: null, readonly: { readonly: true }, notReadonly: { readonly: false }, create: { create: true }, notCreate: { create: false }, readwrite: { readwrite: true }, notReadwrite: { readwrite: false },
  readwriteCreate: { readwrite: true, create: true }, readwriteNotCreate: { readwrite: true, create: false }, readonlyCreate: { readonly: true, create: true }, readonlyReadwrite: { readonly: true, readwrite: true },
  readonlyNotCreate: { readonly: true, create: false }, strict: { strict: true }, safeIntegers: { safeIntegers: true }, readOnly: { readOnly: true }, unknown: { other: 1 }, number: constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE,
  numberReadonly: constants.SQLITE_OPEN_READONLY, numberMemory: constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_MEMORY, numberZero: 0, true: true, string: 'readonly',
})) {
  for (const [place, filename] of [['memory', ':memory:'], ['new file', file(`open-${name}.db`)], ['file', file('existing.db')]]) {
    if (place === 'file' && !existsSync(filename)) new Database(filename).run('create table there (a)');
    is(`${name}, ${place}`, () => {
      const db = new Database(filename, options);
      const result = [db.filename, outcome(() => db.run('create table made (a)')), outcome(() => db.query('select 1').get()), existsSync(filename)];
      outcome(() => db.run('drop table if exists made'));
      db.close();
      return result;
    });
  }
}
writeFileSync(file('text'), 'this is not a database, but a text of some length that says so'.repeat(20));
for (const [name, filename] of Object.entries({ none: undefined, empty: '', spaces: '  ', padded: ' :memory: ', missing: file('no/such/file.db'), folder, null: null, number: 1, object: {}, nul: 'a\0b', nulLong: `a\0${'x'.repeat(300)}`, notADatabase: file('text') })) {
  is(`file name: ${name}`, () => {
    const db = new Database(filename);
    const result = [db.filename, outcome(() => db.query('select * from sqlite_schema').all())];
    db.close();
    return result;
  });
}
is('Database.open', () => { const db = Database.open(':memory:'); db.close(); return db instanceof Database; });
is('a URI is a name', () => { const db = new Database(`file:${file('uri.db')}?mode=memory`); db.close(); return existsSync(file('uri.db')); });
is('handle', () => { const a = new Database(), b = new Database(); const first = a.handle; a.close(); return [typeof first, a.handle === first, a.handle !== b.handle, b.close()]; });
is('filename is writable', () => { const db = new Database(); db.filename = 'x'; return [db.filename, Object.keys(db)]; });

section = 'run';
{
  const db = new Database();
  is('create', () => db.run('create table t (id integer primary key, a, b)'));
  is('insert', () => db.run('insert into t (a) values (1), (2)'));
  is('one value', () => db.run('insert into t (a) values (?)', 5));
  is('values', () => db.run('insert into t (a, b) values (?, ?)', 5, 'x'));
  is('a list', () => db.run('insert into t (a, b) values (?, ?)', [5, 'x']));
  is('names', () => db.run('insert into t (a, b) values ($a, :b)', { $a: 1, ':b': 2 }));
  is('names without prefix', () => db.run('insert into t (a, b) values ($a, @b)', { a: 1, b: 2 }));
  is('two lists', () => db.run('insert into t (a, b) values (?, ?)', [5, 'x'], [1, 2]));
  is('a list and a value', () => db.run('insert into t (a, b) values (?, ?)', [5], 2));
  is('too few', () => db.run('insert into t (a, b) values (?, ?)', 1));
  is('too many', () => db.run('insert into t (a, b) values (?, ?)', 1, 2, 3));
  is('none of two', () => db.run('insert into t (a, b) values (?, ?)'));
  is('empty list', () => db.run('insert into t (a, b) values (?, ?)', []));
  is('empty object', () => db.run('insert into t (a, b) values (?, ?)', {}));
  is('undefined', () => db.run('insert into t (a, b) values (?, ?)', undefined));
  is('null', () => db.run('insert into t (a) values (?)', null));
  is('a value and no parameter', () => db.run('insert into t (a) values (1)', 1));
  is('update', () => db.run('update t set b = 7 where a = 5'));
  is('update of nothing', () => db.run('update t set b = 7 where a = -5'));
  is('select', () => db.run('select * from t'));
  is('returning', () => db.run('insert into t (a) values (9) returning id, a'));
  is('delete', () => db.run('delete from t where a = 1'));
  is('several', () => db.run('insert into t (a) values (1); insert into t (a) values (2), (3); update t set b = 1 where a = 2'));
  is('several, values for the first', () => db.run('insert into t (a) values (?); insert into t (a) values (2)', 1));
  is('several, the second fails', () => db.run('insert into t (a) values (77); insert into nowhere values (1)'));
  is('what the first did', () => db.query('select count(*) as n from t where a = 77').get());
  is('several, a syntax error', () => db.run('insert into t (a) values (78);  selec 1'));
  is('a constraint', () => db.run('insert into t (id) values (2), (2)'));
  is('a pragma', () => db.run('pragma user_version = 3'));
  for (const [name, sql] of Object.entries({ comment: '-- nothing', commentAndStatement: '-- nothing\nselect 1; /* end */', empty: '', spaces: ' \n\t', semicolons: ';;', number: 1, undefined, zero: 'select 1;\0 selec', zeroFirst: '\0select 1', zeroInText: "select 'a\0b'", unfinished: 'select 1; select', feed: '\f\v select 1' })) is(`sql: ${name}`, () => db.run(sql));
  is('text of every plane', () => db.run("insert into t (a) values ('é 東 🦊')"));
  is('a lone surrogate', () => db.run("insert into t (a) values ('\ud800')"));
  is('both', () => db.query("select a, hex(a) as h from t where typeof(a) = 'text' order by id").all());
  is('exec is run', () => [db.exec === db.run, db.exec('select 1')]);
  is('rowid beyond 2^53', () => db.run('insert into t (id) values (9007199254740993)'));
  is('rowid beyond 2^53 as bigint', () => { const safe = new Database(':memory:', { safeIntegers: true }); safe.run('create table t (id integer primary key)'); return [safe.run('insert into t values (9007199254740993)'), safe.run('insert into t values (1)'), safe.query('select * from t').all()]; });
  is('changes of triggers', () => { db.run('create table l (a); create trigger tr after insert on t begin insert into l values (new.id); insert into l values (1); end'); return [db.run('insert into t (a) values (1)'), db.query('insert into t (a) values (1)').run()]; });
  is('begin and commit', () => [db.run('begin'), db.inTransaction, db.run('commit'), db.inTransaction]);
  is('attach', () => [db.run('attach ? as other', ':memory:'), db.run('create table other.x (a)'), db.query('select name from other.sqlite_schema').all(), db.run('detach other')]);
  db.close();
  is('closed', () => db.run('select 1'));
}

section = 'prepare';
{
  const db = new Database();
  db.run('create table t (id integer primary key, a, b)');
  for (const [name, sql] of Object.entries({ none: undefined, null: null, number: 1, empty: '', space: ' ', comment: '-- x', semicolon: ';', error: 'selec 1', table: 'select * from nowhere', column: 'select id, nope from t', zero: 'select 1\0 x', two: 'select 1; select 2', unclosed: "select 'a", wide: "select '東京' as 🦊, ~", incomplete: 'select' })) {
    is(`prepare ${name}`, () => db.prepare(sql).all());
    is(`query ${name}`, () => db.query(sql).all());
  }
  is('with a value', () => db.prepare('select ? as a', 5).get());
  is('with a list', () => db.prepare('select ? as a, ? as b', [5, 6]).get());
  is('with names', () => db.prepare('select $a as a', { $a: 5 }).get());
  is('with too few', () => db.prepare('select ? as a, ? as b', [5]).get());
  is('with a value for two', () => db.prepare('select ? as a, ? as b', 5).get());
  is('with a value for none', () => db.prepare('select 1', 5).get());
  is('as map() calls it', () => ['select 1 as a', 'select ? as a', 'select ? as a, ? as b'].map(db.prepare, db).map((statement) => statement.get()));
  for (const flags of [0, 1, 2, 3, 4, 7, 8, -1, 1.5, NaN, 'x', null, undefined, {}]) is(`flags ${String(flags)}`, () => db.prepare('select 1 as a', undefined, flags).get());
  is('the same from query', () => [db.query('select 1') === db.query('select 1'), db.query('select 1') === db.query('select 1 '), db.prepare('select 1') === db.prepare('select 1')]);
  is('the cache', () => { const count = Symbol.for('Bun.Database.cache.count'); return [db[count], db.clearQueryCache(), db[count]]; });
  is('a finalized one of the cache', () => { const first = db.query('select 1 as a'); first.finalize(); const second = db.query('select 1 as a'); return [first === second, second.get(), outcome(() => first.get())]; });
  is('more than the cache takes', () => { const first = db.query('select 0 as a'); for (let i = 1; i <= 25; i++) db.query(`select ${i} as a`).get(); return [db[Symbol.for('Bun.Database.cache.count')], first.get(), first === db.query('select 0 as a')]; });
  is('cleared while one is used', () => { const statement = db.query('select 1 as a'); db.clearQueryCache(); return [statement.isFinalized, outcome(() => statement.get())]; });
  is('a column is added', () => { const all = db.prepare('select * from t'); const before = [all.columnNames, all.all()]; db.run('insert into t (a) values (1)'); db.run('alter table t add column c default 4'); return [before, all.columnNames, all.all(), all.columnNames, all.get(), all.values()]; });
  is('a column is renamed', () => { const all = db.prepare('select * from t'); const before = all.all(); db.run('alter table t rename column c to d'); return [before, all.all(), all.get(), [...all.iterate()], all.columnNames]; });
  is('a table is gone', () => { db.run('create table gone (a)'); const all = db.prepare('select * from gone'); db.run('drop table gone'); return [outcome(() => all.all()), outcome(() => all.get()), outcome(() => all.columnNames)]; });
  db.close();
  is('closed', () => [outcome(() => db.prepare('select 1')), outcome(() => db.query('select 1')), outcome(() => db.prepare(1)), outcome(() => db.query(1)), outcome(() => db.prepare(''))]);
}

section = 'values';
for (const safeIntegers of [false, true]) {
  const db = new Database(':memory:', { safeIntegers });
  const typed = db.prepare('select ? as value, typeof(?1) as type');
  const cast = db.prepare('select cast(?1 as text) as text, cast(?1 as blob) as blob, hex(?1) as hex, length(?1) as length');
  const named = db.prepare('select $value as value');
  for (const [name, value] of Object.entries(values)) {
    const label = `${name}${safeIntegers ? ', safeIntegers' : ''}`;
    for (const method of methods) is(`${label}, ${method}`, () => call(typed, method, value));
    is(`${label}, in a list`, () => typed.get([value]));
    is(`${label}, named`, () => named.get({ $value: value }));
    is(`${label}, cast`, () => cast.get(value));
    is(`${label}, db.run`, () => db.run('select ?', value));
    is(`${label}, db.run in a list`, () => db.run('select ?', [value]));
    is(`${label}, prepare`, () => db.prepare('select ? as value', value).get());
  }
  db.close();
}
{
  const db = new Database();
  const decode = db.prepare('select cast(? as text) as text');
  for (const bytes of texts) {
    is(`broken ${bytes.toString('hex')}`, () => decode.get(bytes));
    is(`broken ${bytes.toString('hex')} in a long text`, () => decode.get(Buffer.concat([Buffer.from('plain text '.repeat(7)), bytes, Buffer.from('é after'), bytes])));
  }
  is('integers', () => ['2147483647', '2147483648', '-2147483648', '-2147483649', '9007199254740991', '9007199254740992', '9007199254740993', '-9007199254740993', '9223372036854775807', '-9223372036854775808'].map((text) => [db.prepare(`select ${text} as v`).get(), db.prepare(`select ${text} as v`).safeIntegers(true).get()]));
  is('reals', () => db.prepare('select 0.1 as a, -0.0 as b, 1e999 as c, -1e999 as d, 1e999 - 1e999 as e, 1.0 as f, 1e15 as g, 1e16 as h, 4.9e-324 as i, 1.7976931348623157e308 as j').get());
  is('a detached array', () => { const array = new Uint8Array([1, 2, 3]), { buffer } = array; structuredClone(buffer, { transfer: [buffer] }); const statement = db.prepare('select ? as v, typeof(?1) as t'); return [outcome(() => statement.get(array)), outcome(() => statement.get(buffer))]; });
  is('changed after it was bound', () => { const array = new Uint8Array([1, 2, 3]); const statement = db.prepare('select ? as v', [array]); array[0] = 9; return statement.get(); });
  is('a buffer for each', () => { const [a, b] = db.prepare("select x'0102' as v union all select x'0304'").all(); return [a.v.buffer === b.v.buffer, a.v.buffer.byteLength, a.v.byteOffset]; });
  is('a long text', () => { const text = 'é'.repeat(2 ** 20); return db.prepare('select ? as v').get(text).v === text; });
  is('every plane', () => {
    const statement = db.prepare('select ? as v');
    for (let plane = 0; plane <= 16; plane++) {
      for (const low of [0, 1, 0x7f, 0x80, 0xff, 0x100, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfffd, 0xfffe, 0xffff]) {
        const text = String.fromCodePoint(plane * 0x10000 + low);
        if (statement.get(text).v !== text || statement.get(`${'x'.repeat(20)}${text}y`).v !== `${'x'.repeat(20)}${text}y`) return [plane, low];
      }
    }
    return 'equal';
  });
  db.close();
}

section = 'parameters';
const parameterForms = {
  question: 'select ? as a, ? as b', numbered: 'select ?1 as a, ?2 as b', dollar: 'select $a as a, $b as b', swapped: 'select ?2 as a, ?1 as b', gap: 'select ?1 as a, ?3 as b', twice: 'select ?1 as a, ?1 as b', colon: 'select :a as a, :b as b',
  at: 'select @a as a, @b as b', mixed: 'select $a as a, ? as b', same: 'select $a as a, :a as b, @a as c', repeated: 'select $a as a, $b as b, $a as c', digits: 'select $1 as a, $2 as b', numberAndName: 'select ?1 as a, $b as b',
  one: 'select ? as a', oneName: 'select $a as a', none: 'select 1 as a', doubleColon: 'select $a::b as a, $b as b', tail: 'select $a(b) as a, $b as b', wide: 'select $é as a, $東 as b', inherited: 'select $toString as a, $constructor as b',
};
const parameterArguments = {
  nothing: [], one: [1], two: [1, 2], three: [1, 2, 3], list: [[1, 2]], shortList: [[1]], longList: [[1, 2, 3]], emptyList: [[]], listAndValue: [[1, 2], 3], holes: [[, 2]], undefinedFirst: [undefined, 2], undefined: [undefined], null: [null],
  prefixed: [{ $a: 1, $b: 2 }], colons: [{ ':a': 1, ':b': 2 }], ats: [{ '@a': 1, '@b': 2 }], bare: [{ a: 1, b: 2 }], both: [{ $a: 1, a: 3, $b: 2, b: 4 }], missing: [{ $a: 1 }], missingBare: [{ a: 1 }], more: [{ $a: 1, $b: 2, $c: 3, a: 1, b: 2, c: 3 }],
  noNames: [{}], numbers: [{ 1: 1, 2: 2 }], numbersFromZero: [{ 0: 1, 1: 2 }], questions: [{ '?1': 1, '?2': 2 }], questionsAll: [{ '?1': 1, '?2': 2, '?3': 3 }], undefinedValues: [{ $a: undefined, a: undefined, $b: 2, b: 2 }],
  objectAndValue: [{ $a: 1, $b: 2, a: 1, b: 2 }, 5], inherited: [Object.create({ $a: 1, $b: 2, a: 1, b: 2 })], nullPrototype: [Object.assign(Object.create(null), { $a: 1, $b: 2, a: 1, b: 2 })],
  instance: [new (class { constructor() { this.a = 1; this.b = 2; this.$a = 1; this.$b = 2; } })()], getters: [{ get a() { return 1; }, get b() { return 2; }, get $a() { return 1; }, get $b() { return 2; } }],
  throwing: [{ get a() { throw new RangeError('of a getter'); }, get $a() { throw new RangeError('of a getter'); }, b: 2, $b: 2 }], bad: [{ $a: Symbol('x'), a: Symbol('x'), $b: 2, b: 2 }], wide: [{ $é: 1, é: 1, $東: 2, 東: 2 }],
  symbols: [{ [Symbol('a')]: 1 }], proxyOfList: [new Proxy([1, 2], {})], argumentsObject: [(function () { return arguments; })(1, 2)], typedArray: [new Uint8Array([1, 2])], map: [new Map([['a', 1], ['b', 2]])],
};
for (const strict of [false, true]) {
  const db = new Database(':memory:', { strict });
  for (const [form, sql] of Object.entries(parameterForms)) {
    is(`${strict ? 'strict, ' : ''}${form}, paramsCount`, () => db.prepare(sql).paramsCount);
    for (const [kind, args] of Object.entries(parameterArguments)) {
      const label = `${strict ? 'strict, ' : ''}${form}, ${kind}`;
      is(label, () => db.prepare(sql).get(...args));
      if (form !== 'question' && form !== 'dollar' && form !== 'numbered') continue;
      for (const method of methods.slice(1)) is(`${label}, ${method}`, () => call(db.prepare(sql), method, ...args));
      is(`${label}, db.run`, () => db.run(sql, ...args));
      is(`${label}, prepare`, () => db.prepare(sql, ...args).get());
      /* what is bound after a call that failed, and after one that did not */
      is(`${label}, and nothing`, () => { const statement = db.prepare(sql, [8, 9]); outcome(() => statement.get(...args)); return [statement.get(), statement.toString()]; });
    }
  }
  /* More than it takes until the keys are compiled */
  is(`${strict ? 'strict, ' : ''}many times`, () => {
    const statement = db.prepare(parameterForms.dollar);
    for (let i = 0; i < 1500; i++) if (statement.get({ $a: i, a: i, $b: 'x', b: 'x' }).a !== i) return i;
    const { proxyOfList, ...others } = parameterArguments;
    return Object.values(others).map((args) => outcome(() => statement.get(...args)));
  });
  db.close();
}
{
  /* Objects of the runtime: which is an object with parameters by name, and which a value */
  const db = new Database();
  const statement = db.prepare('select ? as value');
  for (const [name, object] of Object.entries({
    weakRef: new WeakRef({}), registry: new FinalizationRegistry(() => {}), abortSignal: new AbortController().signal, eventTarget: new EventTarget(), textEncoder: new TextEncoder(), numberFormat: new Intl.NumberFormat(), atomics: Atomics, json: JSON, reflect: Reflect, intl: Intl,
    memory: new WebAssembly.Memory({ initial: 1 }), inheritsADate: Object.create(new Date(0)), proxyOfDate: new Proxy(new Date(0), {}), proxyOfFunction: new Proxy(() => {}, {}), domException: new DOMException('x'),
    stringIterator: 'a'[Symbol.iterator](), regexpIterator: 'a'.matchAll(/a/g), setIterator: new Set([1]).values(), iteratorHelper: [1].values().map((x) => x), wrappedIterator: Iterator.from({ next() {} }), asyncGenerator: (async function* () {})(),
    url: new URL('http://host'), searchParams: new URLSearchParams('a=1'), headers: new Headers(), formData: new FormData(), blob: new Blob(['x']), file: new File(['x'], 'x'), request: new Request('http://host'), response: new Response(), event: new Event('x'), messageEvent: new MessageEvent('x'), textDecoder: new TextDecoder(), crypto, globalThis,
  })) is(`an object of the runtime, ${name}`, () => statement.get(object));
  db.close();
}
{
  const db = new Database();
  is('1000 values', () => db.prepare(`select ${Array(900).fill('?').join(' + ')} as sum`).get(...Array(900).fill(1)));
  is('70000 values in a list', () => { const list = Array.from({ length: 70000 }, (_, i) => i); return db.query(`select count(*) as n, sum(column1) as s from (values ${list.map(() => '(?)').join(',')})`).get(list); });
  is('70000 values for db.run', () => { const list = Array.from({ length: 70000 }, (_, i) => i); db.run('create table many (a)'); return [db.run(`insert into many values ${list.map(() => '(?)').join(',')}`, list), db.query('select sum(a) as s from many').get()]; });
  is('the last number', () => db.prepare('select ?250000').paramsCount);
  is('one more', () => db.prepare('select ?250001').paramsCount);
  db.close();
}

section = 'rows';
for (const safeIntegers of [false, true]) {
  const db = new Database(':memory:', { safeIntegers });
  db.run("create table t (id integer primary key, a text, b real, c blob, d int); insert into t values (1, 'x', 1.5, x'00ff', null), (2, null, 2, x'', 9007199254740993), (3, '', -1, null, -3)");
  for (const [name, sql] of Object.entries({
    all: 'select * from t', one: 'select * from t where id = 2', nothing: 'select * from t where id = 9', single: 'select a from t', singleBlob: 'select c from t', scalar: 'select count(*) from t', duplicates: 'select id, a as id, b as a, a from t',
    unnamed: 'select 1, 1 + 1, ? is null', empty: 'select 1 as "", 2 as "", 3 as a', inherited: 'select 1 as "__proto__", 2 as "constructor", 3 as "toString", 4 as hasOwnProperty', numbers: 'select 1 as "2", 2 as "1", 3 as "0", 4 as b',
    wide: 'select 1 as "é", 2 as "東", 3 as "🦊"', quoted: 'select 1 as "a""b", 2 as "a\\b", 3 as "a\'b", 4 as "a\nb", 5 as "${x}", 6 as "`"', write: 'insert into t (a) values (5) returning *', noRows: 'update t set a = a', ddl: 'create table if not exists u (a)',
    many: `select ${Array.from({ length: 70 }, (_, i) => `${i} as c${i}`).join(', ')}`, pragma: 'pragma table_info(t)', explain: 'explain query plan select * from t', sum: 'select sum(d) as s, avg(b) as v from t',
  })) {
    const label = `${name}${safeIntegers ? ', safeIntegers' : ''}`;
    const statement = db.prepare(sql);
    for (const method of methods) is(`${label}, ${method}`, () => call(statement, method));
    is(`${label}, again`, () => [statement.get(), statement.all()]);
    for (const property of ['columnNames', 'paramsCount', 'declaredTypes', 'columnTypes', 'reader', 'readonly', 'isFinalized']) is(`${label}, ${property}`, () => statement[property]);
    is(`${label}, as text`, () => [String(statement), JSON.stringify(statement), Object.prototype.toString.call(statement), statement.safeIntegers()]);
    is(`${label}, as a class`, () => { class Row { get twice() { return this.id; } } const row = statement.as(Row).get(); return [row, row instanceof Row, row?.twice, statement.all()]; });
  }
  db.close();
}
{
  const db = new Database();
  is('a name that is a setter', () => { const statement = db.prepare('select 1 as "__proto__", 2 as a'); const rows = [statement.get()]; for (let i = 0; i < 300; i++) rows[1] = statement.get(); return rows.map((row) => [Object.getPrototypeOf(row) === Object.prototype, Object.keys(row)]); });
  is('a new object each time', () => { const statement = db.prepare('select 1 as a'); return statement.get() !== statement.get(); });
  is('a property like any other', () => Object.getOwnPropertyDescriptor(db.prepare('select 1 as a').get(), 'a'));
  const numbers = (n) => `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${n})`;
  is('1000 rows', () => db.prepare(`${numbers(1000)} select i, i * 0.5 as h, 't' || i as t, case i % 3 when 0 then null else i end as m from n`).all());
  is('3000 rows as arrays', () => db.prepare(`${numbers(3000)} select i, i * 0.5 as h, char(i) as t from n`).values());
  is('3000 short blobs', () => db.prepare(`${numbers(3000)} select i, cast(i as blob) as b, zeroblob(i % 70) as z from n`).all());
  is('2500 rows of nothing but blobs', () => db.prepare(`${numbers(2500)} select cast(i as blob) as b from n`).raw());
  /* More rows than are made without a constructor */
  const kinds = ['i', 'i * -4294967296000', 'i / 8.0', '-0.0', '9e999', "'t' || i", "'é🦊' || i", "''", 'null', 'cast(i as blob)', 'zeroblob(i % 70)', 'zeroblob(case when i % 40 < 4 then 8190 + i % 40 else 100 end)'];
  const mixed = `${numbers(600)} select ${[0, 1, 2, 6].map((shift, at) => `case (i + ${shift}) % ${kinds.length} ${kinds.map((kind, k) => `when ${k} then ${kind}`).join(' ')} end as c${at}`)} from n`;
  for (const method of methods) {
    is(`each kind in each column, ${method}`, () => call(db.prepare(mixed), method));
    is(`each kind in each column, ${method}, as a class`, () => call(db.prepare(mixed).as(class Row {}), method));
    is(`each kind in each column, ${method}, safe integers`, () => call(db.prepare(mixed).safeIntegers(true), method));
  }
  is('2000 columns', () => { const statement = db.prepare(`select ${Array.from({ length: 2000 }, (_, i) => `${i} as c${i}`).join(', ')}`); return [Object.values(statement.get()).length, statement.all().length, statement.values()[0].length]; });
  is('columnTypes of a write', () => db.prepare('create table x (a)').columnTypes);
  is('columnTypes without rows', () => db.prepare('select 1 as a, 2 as b where 0').columnTypes);
  is('columnTypes of each', () => db.prepare("select 1, 1.5, 'a', x'00', null").columnTypes);
  db.close();
}

section = 'statement';
{
  const db = new Database();
  db.run("create table t (id integer primary key, a text); insert into t values (1, 'x'), (2, 'y')");
  const members = { ...Object.fromEntries(methods.map((method) => [method, (statement) => call(statement, method)])), columnNames: (s) => s.columnNames, paramsCount: (s) => s.paramsCount, declaredTypes: (s) => s.declaredTypes, columnTypes: (s) => s.columnTypes, reader: (s) => s.reader, readonly: (s) => s.readonly, isFinalized: (s) => s.isFinalized, toString: (s) => s.toString(), toJSON: (s) => s.toJSON(), safeIntegers: (s) => s.safeIntegers(), setSafeIntegers: (s) => s.safeIntegers(true), as: (s) => s.as(Map), finalize: (s) => s.finalize(), dispose: (s) => s[Symbol.dispose]() };
  for (const [name, use] of Object.entries(members)) {
    is(`finalized, ${name}`, () => { const statement = db.prepare('select * from t'); statement.all(); statement.finalize(); return use(statement); });
    is(`closed, ${name}`, () => { const other = new Database(); const statement = other.query('select 1 as a'); statement.all(); other.close(); return use(statement); });
    is(`never run, ${name}`, () => use(db.prepare('select * from t')));
  }
  /* Two statements of the same SQL, of which the newer one takes the compiled one over */
  for (const [name, use] of Object.entries(members)) {
    const again = (args, between) => () => { const sql = 'select id, a from t where id > ? or ?1 is null'; const older = db.prepare(sql); const first = older.all(...args); const newer = db.prepare(sql); between?.(newer); return [first, outcome(() => use(older)), outcome(() => newer.all()), outcome(() => older.all()), older.isFinalized, newer.isFinalized]; };
    is(`prepared again, ${name}`, again([1]));
    is(`prepared again and run, ${name}`, again([1], (newer) => newer.all(0)));
    is(`prepared again and finalized, ${name}`, again([], (newer) => newer.finalize()));
  }
  is('prepared again, values of every kind stay', () => Object.entries(values).map(([, value]) => outcome(() => { const older = db.prepare('select ? as a, ? as b'); older.get(value, 'x'); db.prepare('select ? as a, ? as b').get(5, 6); return older.get(); })));
  is('prepared again in the middle of a run', () => { const sql = 'select id from t'; const older = db.prepare(sql); const iterator = older.iterate(); const rows = [iterator.next().value]; const newer = db.prepare(sql); rows.push(newer.all(), iterator.next().value, db.prepare(sql).get(), iterator.next()); return rows; });
  is('prepared again after a run, with an iterator of an earlier one', () => { const sql = 'select id from t'; const older = db.prepare(sql); const iterator = older.iterate(); iterator.next(); older.all(); db.prepare(sql).all(); older.iterate().next(); return iterator.next(); });
  is('prepared again after a new function', () => { const sql = 'select chosen(1) as v'; db.function('chosen', { varargs: true }, () => 'any'); const first = db.prepare(sql).get(); db.function('chosen', (a) => 'one'); return [first, db.prepare(sql).get()]; });
  is('prepared again after a setting', () => { const sql = 'select a.id, b.id from t a, t b'; const first = db.prepare(sql).columnNames; db.run('pragma full_column_names = on; pragma short_column_names = off'); const second = db.prepare(sql).columnNames; db.run('pragma full_column_names = off; pragma short_column_names = on'); return [first, second, db.prepare(sql).columnNames]; });
  is('prepared again after a change of the schema', () => { const sql = 'select * from changing'; db.run('create table changing (a)'); const first = db.prepare(sql); const names = [first.columnNames]; db.run('alter table changing add column b'); const second = db.prepare(sql); names.push(second.columnNames, first.columnNames, first.all(), first.columnNames); db.run('drop table changing'); return [names, outcome(() => db.prepare(sql)), outcome(() => first.all()), outcome(() => second.all())]; });
  is('prepared again, and read when it does not compile any more', () => { const sql = 'select * from dropped'; db.run('create table dropped (a)'); const first = db.prepare(sql); db.prepare(sql); db.run('drop table dropped'); return first.columnNames; });
  for (const [what, change] of Object.entries({ 'a renamed column': 'alter table changed rename column a to z', 'one more column': 'alter table changed add column c', 'no table any more': 'drop table changed' })) {
    const uses = {
      get: (statement) => statement.get(1), all: (statement) => statement.all(1), values: (statement) => statement.values(1), iterate: (statement) => [...statement.iterate(1)], run: (statement) => statement.run(1),
      'too many values': (statement) => statement.all(1, 2), 'too many values, then without': (statement) => [outcome(() => statement.all(1, 2)), outcome(() => statement.all())], 'no value': (statement) => statement.all(), safeIntegers: (statement) => [statement.safeIntegers(), statement.safeIntegers(true) === statement, statement.safeIntegers()],
      finalize: (statement) => [statement.finalize(), statement.isFinalized], dispose: (statement) => [statement[Symbol.dispose](), statement.isFinalized], 'toString, finalized': (statement) => { statement.finalize(); return statement.toString(); },
      'an iterator of before': (statement, iterator) => [outcome(() => iterator.next()), outcome(() => iterator.next())], 'return of an iterator of before': (statement, iterator) => iterator.return(3),
    };
    for (const [name, use] of Object.entries(uses)) is(`prepared again, then ${what}, ${name}`, () => {
      const other = new Database(), sql = 'select * from changed where a >= ?';
      other.run('create table changed (a, b)'); other.run("insert into changed values (1, 'x'), (2, 'y')");
      const older = other.prepare(sql); older.all(0); const iterator = older.iterate(0); iterator.next(); older.all(2);
      const newer = other.prepare(sql); newer.all(1);
      other.run(change);
      return [outcome(() => use(older, iterator)), outcome(() => use(newer, newer.iterate(1)))];
    });
  }
  is('prepared again, then a renamed column that the SQL does not name', () => { const sql = 'select * from renamed'; db.run('create table renamed (a, b); insert into renamed values (1, 2)'); const older = db.prepare(sql); older.all(); for (let i = 0; i < 300; i++) older.get(); const newer = db.prepare(sql); newer.all(); db.run('alter table renamed rename column a to z'); return [older.get(), older.all(), [...older.iterate()], newer.get(), newer.all(), older.columnNames]; });
  is('prepared again by another connection that changes the schema', () => { const name = file('shared.db'), sql = 'select * from t'; const one = new Database(name), two = new Database(name); one.run('create table t (a)'); const first = one.prepare(sql); first.all(); two.run('alter table t add column b; insert into t values (1, 2)'); const second = one.prepare(sql); const results = [second.columnNames, second.all(), second.columnNames, one.prepare(sql).columnNames, first.all()]; two.run('drop table t'); results.push(outcome(() => one.prepare(sql)), outcome(() => second.all()), outcome(() => one.prepare(sql))); one.close(); two.close(); return results; });
  is('finalized, with values', () => { const statement = db.prepare('select ?'); statement.finalize(); return [outcome(() => statement.get(1)), outcome(() => statement.get({})), outcome(() => statement.get([1, 2])), outcome(() => statement.get(Symbol('x')))]; });
  is('safeIntegers', () => { const statement = db.prepare('select 1 as a'); return [statement.safeIntegers(), statement.safeIntegers(true) === statement, statement.get(), statement.safeIntegers(), statement.safeIntegers(false).get(), statement.safeIntegers(1).get(), statement.safeIntegers(null).get(), statement.safeIntegers(undefined)]; });
  for (const [name, Class] of Object.entries({ undefined, Object, Map, Array, null: null, number: 1, string: 'x', object: {}, arrow: () => {}, method: { m() {} }.m, bound: function () {}.bind(), nullPrototype: Object.assign(function () {}, { prototype: null }), numberPrototype: Object.assign(function () {}, { prototype: 1 }), throwing: class { constructor() { throw new Error('called'); } }, setter: class { set id(value) { throw new Error('called'); } get a() { return 'inherited'; } }, proxy: new Proxy(class {}, {}), async: async () => {}, generator: function* () {} })) {
    is(`as ${name}`, () => { const statement = db.prepare('select * from t'); const result = statement.as(Class); const row = statement.get(); return [result === statement, row, typeof Class === 'function' && Class !== Object && Object.getPrototypeOf(row) === Class.prototype, statement.all(), statement.values(), [...statement.iterate()]]; });
  }
  is('as a class, and back', () => { const statement = db.prepare('select * from t').as(Map); statement.get(); return statement.as(undefined).get(); });
  is('with values, as text', () => { const statement = db.prepare("select ? as a, ? as b, ? as c, ? as d, ? as e, ':x' as f"); statement.get(1, 'a\'b', new Uint8Array([1, 255]), null, 1.5); return [statement.toString(), `${statement}`, statement.toJSON()]; });
  is('its own members', () => [Object.keys(db.prepare('select 1 as a')), Object.keys(db.prepare('select ? as a'))]);
  is('native', () => typeof db.prepare('select ?').native);
  is('values stay', () => { const statement = db.prepare('select ? as a'); return [statement.get(), statement.get(4), statement.get(), statement.all(), statement.get(undefined), statement.get()]; });
  db.close();
}

section = 'iterate';
{
  const db = new Database();
  db.run("create table t (id integer primary key, a text); insert into t values (1, 'x'), (2, 'y'), (3, 'z')");
  const all = () => db.prepare('select * from t');
  is('what it is', () => { const iterator = all().iterate(); return [typeof iterator.next, iterator[Symbol.iterator]() === iterator, Object.prototype.toString.call(iterator)]; });
  is('of the statement', () => [...all()]);
  is('next by next', () => { const iterator = db.prepare('select * from t where id > ?').iterate(1); return [iterator.next(), iterator.next(), iterator.next(), iterator.next()]; });
  is('return', () => { const iterator = all().iterate(); return [iterator.next(), iterator.return(5), iterator.next()]; });
  is('throw', () => { const iterator = all().iterate(); return [iterator.next(), outcome(() => iterator.throw(new Error('mine'))), iterator.next()]; });
  is('break', () => { const statement = all(); const seen = []; for (const row of statement.iterate()) { seen.push(row.id); if (row.id === 2) break; } return [seen, statement.all().length]; });
  is('an exception inside', () => { const statement = all(); return [outcome(() => { for (const row of statement) throw new Error(`at ${row.id}`); }), statement.all().length]; });
  is('two of one statement', () => { const statement = all(); const first = statement.iterate(), second = statement.iterate(); return [first.next(), second.next(), outcome(() => first.next()), second.next(), outcome(() => first.next())]; });
  for (const method of methods) is(`${method} in between`, () => { const statement = all(); const iterator = statement.iterate(); iterator.next(); call(statement, method); return [outcome(() => iterator.next()), outcome(() => iterator.next())]; });
  is('finalized in between', () => { const statement = all(); const iterator = statement.iterate(); iterator.next(); statement.finalize(); return [outcome(() => iterator.next()), outcome(() => iterator.next())]; });
  is('finalized before', () => { const statement = all(); const iterator = statement.iterate(); statement.finalize(); return [outcome(() => iterator.next()), outcome(() => iterator.next())]; });
  is('writes in between', () => { const iterator = all().iterate(); const seen = [iterator.next()]; db.run("insert into t values (4, 'w')"); db.run('delete from t where id = 2'); return [...seen, ...iterator]; });
  is('a schema change in between', () => { const iterator = all().iterate(); iterator.next(); return [outcome(() => db.run('drop table t')), outcome(() => db.run('alter table t add column b')), outcome(() => [...iterator])]; });
  is('commit in between', () => { db.run('begin'); const iterator = all().iterate(); iterator.next(); return [outcome(() => db.run('commit')), db.inTransaction, outcome(() => [...iterator])]; });
  is('rollback in between', () => { db.run('begin'); db.run("insert into t (id, a) values (9, 'r')"); const iterator = all().iterate(); iterator.next(); return [outcome(() => db.run('rollback')), db.inTransaction, outcome(() => [...iterator]), outcome(() => [...iterator])]; });
  is('as a class in between', () => { class A {} const statement = db.prepare('select id from t'); const iterator = statement.iterate(); const first = iterator.next().value; statement.as(A); return [first, iterator.next().value, iterator.return()]; });
  is('safeIntegers in between', () => { const statement = db.prepare('select id from t'); const iterator = statement.iterate(); const first = iterator.next().value; statement.safeIntegers(true); return [first, iterator.next().value, iterator.return()]; });
  is('returning', () => [...db.prepare("insert into t (a) values ('n'), ('m') returning id, a").iterate()]);
  is('returning, left after one', () => { const iterator = db.prepare("insert into t (a) values ('o'), ('p') returning id, a").iterate(); const first = iterator.next(); iterator.return(); return [first, db.query('select count(*) as n from t').get()]; });
  is('wrong values', () => { const iterator = db.prepare('select ?').iterate(1, 2); return [outcome(() => iterator.next()), iterator.next()]; });
  for (const force of [false, true]) is(`closed in between${force ? ' by force' : ''}`, () => { const other = new Database(); other.run('create table t (a); insert into t values (1), (2)'); const iterator = other.prepare('select * from t').iterate(), cached = other.query('select * from t').iterate(); iterator.next(); cached.next(); other.close(force); return [outcome(() => iterator.next()), outcome(() => cached.next()), outcome(() => iterator.next()), outcome(() => cached.next())]; });
  db.close();
}

section = 'errors';
{
  const db = new Database(file('errors.db'));
  db.run('create table p (id integer primary key); create table t (id integer primary key, u unique, n not null default 0, c check (c > 0), f references p(id)); insert into t (id, u) values (1, 1); create table s (a int) strict; pragma foreign_keys = on');
  for (const [name, sql] of Object.entries({
    primaryKey: 'insert into t (id) values (1)', unique: 'insert into t (u) values (1)', notNull: 'insert into t (n) values (null)', check: 'insert into t (c) values (0)', foreignKey: 'insert into t (f) values (5)', datatype: "insert into s values ('x')",
    syntax: 'select * form t', syntaxWide: "select 'é東🦊', * form t", noSuchTable: 'select * from nowhere', noSuchColumn: 'select nope from t', noSuchFunction: 'select nope(1)', ambiguous: 'select id from t, p', tooBig: 'select zeroblob(2000000000)',
    mismatch: "insert into t (id) values ('x')", json: "select json('{')", raise: 'select raise(abort, 1)', overflow: 'select abs(-9223372036854775808)', wrongCount: 'select abs(1, 2)', tooManyColumns: `select ${Array(2100).fill('1').join(', ')}`,
  })) {
    is(`${name}, db.run`, () => db.run(sql));
    for (const method of methods) is(`${name}, ${method}`, () => call(db.prepare(sql), method));
  }
  is('after an error', () => { const statement = db.prepare('insert into t (id, u) values (?, ?)'); return [outcome(() => statement.run(1, 2)), statement.run(2, 2), outcome(() => statement.run(2, 2)), outcome(() => statement.run(3, 1)), statement.run(3, 3)]; });
  is('locked', () => { const other = new Database(file('errors.db')); db.run('begin immediate'); const result = outcome(() => other.run('insert into t (id) values (50)')); db.run('rollback'); other.close(); return result; });
  is('readonly', () => { const other = new Database(file('errors.db'), { readonly: true }); const result = outcome(() => other.run('insert into t (id) values (50)')); other.close(); return result; });
  is('its properties', () => {
    try {
      db.run('selec');
    } catch (error) {
      return [['name', 'code', 'errno', 'byteOffset', 'message'].map((key) => { const { enumerable, writable, configurable, value } = Object.getOwnPropertyDescriptor(error, key) ?? {}; return [key, enumerable, writable, configurable, value]; }), error instanceof SQLiteError, error instanceof Error, error.constructor === Error, String(error), JSON.stringify(error)];
    }
  });
  db.close();
}

section = 'transaction';
{
  const db = new Database();
  db.run('create table t (id integer primary key, a)');
  const count = () => db.query('select count(*) as n from t').get().n;
  const insert = db.prepare('insert into t (a) values (?)');
  const wrapped = db.transaction(function (...args) { for (const arg of args) insert.run(arg); return [this === undefined || this === globalThis ? 'no this' : this, args.length, db.inTransaction]; });
  is('what it is', () => [typeof wrapped, ...['default', 'deferred', 'immediate', 'exclusive'].map((name) => [typeof wrapped[name], typeof wrapped[name].immediate, wrapped[name].database === db]), wrapped.database === db, Object.keys(wrapped)]);
  is('its properties', () => ['default', 'deferred', 'immediate', 'exclusive', 'database'].map((key) => { const { enumerable, writable, configurable } = Object.getOwnPropertyDescriptor(wrapped, key); return [key, enumerable, writable, configurable]; }));
  for (const kind of [undefined, 'default', 'deferred', 'immediate', 'exclusive']) is(`commits, ${kind}`, () => [(kind ? wrapped[kind] : wrapped)(1, 2), count(), db.inTransaction]);
  is('this', () => wrapped.call({ a: 1 }, 1));
  const failing = db.transaction((value, error) => { insert.run(value); throw error; });
  is('rolls back', () => [outcome(() => failing(1, new RangeError('mine'))), count(), db.inTransaction]);
  is('rolls back for what is no error', () => [outcome(() => failing(1, 'text')), outcome(() => failing(1, undefined)), count(), db.inTransaction]);
  const outer = db.transaction((fail) => { insert.run('outer'); const inner = outcome(() => failing('inner', new Error('inner'))); wrapped('nested'); if (fail) throw new Error('outer'); return [inner, db.inTransaction]; });
  is('nested', () => [outer(false), count(), outcome(() => outer(true)), count(), db.inTransaction]);
  is('four deep', () => { const deep = db.transaction((n) => { insert.run(n); if (n > 0) outcome(() => deep(n - 1)); if (n === 1) throw new Error('one'); return n; }); return [outcome(() => deep(3)), count(), db.inTransaction]; });
  is('inside of begin', () => { db.run('begin'); wrapped(1); const inside = db.inTransaction; outcome(() => failing(1, new Error('x'))); db.run('rollback'); return [inside, count()]; });
  is('commit inside', () => [outcome(() => db.transaction(() => { insert.run(1); db.run('commit'); })()), count(), db.inTransaction]);
  is('rollback inside', () => [outcome(() => db.transaction(() => { insert.run(1); db.run('rollback'); })()), count(), db.inTransaction]);
  is('rollback inside, then an error', () => [outcome(() => db.transaction(() => { insert.run(1); db.run('rollback'); throw new Error('after'); })()), count(), db.inTransaction]);
  is('or rollback', () => [outcome(() => db.transaction(() => { insert.run(1); db.run('insert or rollback into t (id) values (1)'); })()), count(), db.inTransaction]);
  is('a deferred constraint', () => { db.run('pragma foreign_keys = on; create table p (id integer primary key); create table c (p references p(id) deferrable initially deferred)'); return [outcome(() => db.transaction(() => db.run('insert into c values (5)'))()), db.inTransaction, db.query('select count(*) as n from c').get()]; });
  for (const [name, fn] of Object.entries({ undefined, null: null, number: 1, object: {}, text: 'select 1' })) is(`of ${name}`, () => db.transaction(fn));
  is('async that throws at once', () => { const before = count(); const result = db.transaction(async () => { insert.run(1); throw new Error('async'); })(); result.catch(() => {}); return [result instanceof Promise, count() - before, db.inTransaction]; });
  is('async', () => { const before = count(); const result = db.transaction(async () => { insert.run(1); await 1; })(); return [result instanceof Promise, count() - before, db.inTransaction]; });
  is('a thenable is not read', () => { const before = count(); db.transaction(() => { insert.run(1); return { get then() { throw new Error('read'); } }; })(); return count() - before; });
  is('a generator', () => { const before = count(); const result = db.transaction(function* () { insert.run(1); })(); return [typeof result.next, count() - before, db.inTransaction]; });
  db.close();
  is('closed', () => [outcome(() => wrapped(1)), outcome(() => db.transaction(() => 1)), outcome(() => db.inTransaction)]);
}

section = 'close';
{
  const open = () => { const db = new Database(); db.run('create table t (a); insert into t values (1), (2)'); return db; };
  for (const [name, use] of Object.entries({
    run: (db) => db.run('select 1'), prepare: (db) => db.prepare('select 1'), query: (db) => db.query('select 1'), inTransaction: (db) => db.inTransaction, serialize: (db) => db.serialize(), loadExtension: (db) => db.loadExtension('x'), fileControl: (db) => db.fileControl(1, 2),
    fileControlNamed: (db) => db.fileControl('main', 1, 2), function: (db) => db.function('f', () => 1), aggregate: (db) => db.aggregate('f', { step: () => 1 }), setHook: (db) => { db.onInsert = () => {}; }, unsetHook: (db) => { db.onInsert = null; }, getHook: (db) => db.onInsert, clearQueryCache: (db) => db.clearQueryCache(),
    filename: (db) => db.filename, close: (db) => db.close(), closeByForce: (db) => db.close(true), dispose: (db) => db[Symbol.dispose](), transaction: (db) => db.transaction(() => 1),
  })) is(`then ${name}`, () => { const db = open(); db.close(); return use(db); });
  is('statements of prepare() go on', () => { const db = open(); const statement = db.prepare('select a from t'), write = db.prepare('insert into t values (3)'); db.close(); return [statement.all(), write.run(), statement.all(), statement.isFinalized, statement.finalize(), outcome(() => statement.all())]; });
  is('those of query() do not', () => { const db = open(); const statement = db.query('select a from t'); statement.all(); db.close(); return [statement.isFinalized, outcome(() => statement.all())]; });
  is('by force', () => { const db = open(); const statement = db.prepare('select a from t'); db.close(true); return [statement.isFinalized, outcome(() => statement.all()), outcome(() => statement.finalize())]; });
  is('first not, then by force', () => { const db = open(); const statement = db.prepare('select a from t'); db.close(); const between = statement.all(); db.close(true); return [between, statement.isFinalized, outcome(() => statement.all())]; });
  is('using', () => { const db = open(); const statement = db.prepare('select a from t'); db[Symbol.dispose](); return [statement.isFinalized, outcome(() => db.run('select 1'))]; });
  is('in a transaction', () => { const db = new Database(file('close.db')); db.run('create table if not exists t (a)'); db.run('begin'); db.run('insert into t values (1)'); db.close(); const again = new Database(file('close.db')); const result = again.query('select count(*) as n from t').get(); again.close(); return result; });
}

section = 'serialize';
{
  const db = new Database();
  db.run("create table t (a, b); insert into t values (1, 'é'), (2, x'00')");
  const image = db.serialize();
  is('a Buffer', () => [Buffer.isBuffer(image), image.length, image.subarray(0, 16).toString('latin1')]);
  for (const name of ['main', undefined, null, '', 'temp', 'nowhere', 1, { toString: () => 'main' }, 'a\0b']) is(`of ${typeof name} ${typeof name === 'object' ? '' : JSON.stringify(name)}`, () => db.serialize(name).length);
  for (const [name, options] of Object.entries({ none: undefined, true: true, false: false, readonly: { readonly: true }, strict: { strict: true }, safeIntegers: { safeIntegers: true }, null: null, number: 1 })) is(`back, ${name}`, () => { const copy = Database.deserialize(image, options); return [copy.filename, copy.query('select * from t').all(), outcome(() => copy.run('insert into t values (3, 4)')), copy.serialize().length, outcome(() => copy.query('select $a as a').get({ a: 1 })), copy.close()]; });
  const shared = new SharedArrayBuffer(image.length);
  new Uint8Array(shared).set(image);
  for (const [name, bytes] of Object.entries({ arrayBuffer: new Uint8Array(image).buffer, uint8: new Uint8Array(image), shared, empty: new Uint8Array(0), garbage: new Uint8Array(1000).fill(7), short: new Uint8Array(image).slice(0, 600), text: 'x', null: null, number: 1 })) is(`from ${name}`, () => { const copy = Database.deserialize(bytes); return [outcome(() => copy.query('select * from t').all()), copy.close()]; });
  is('by the constructor', () => { const copy = new Database(image); return [copy.query('select * from t').all(), copy.filename, copy.close()]; });
  is('of an empty database', () => { const empty = new Database(); return [empty.serialize().length, empty.close()]; });
  is('a copy', () => { const copy = Database.deserialize(image); copy.run('delete from t'); return [copy.query('select count(*) as n from t').get(), db.query('select count(*) as n from t').get(), copy.close()]; });
  db.close();
}

section = 'fileControl';
{
  const db = new Database(file('control.db'));
  db.run('pragma journal_mode = wal; create table t (a)');
  const WAL = constants.SQLITE_FCNTL_PERSIST_WAL;
  const name = (arg) => ArrayBuffer.isView(arg) ? `${arg.constructor.name}(${arg.length})` : typeof arg === 'bigint' ? '1n' : typeof arg === 'object' && arg !== null ? '{}' : typeof arg === 'string' ? JSON.stringify(arg) : String(arg);
  for (const args of [
    [], [1], [WAL], [WAL, 1], [WAL, -1], [WAL, 0], ['main', WAL, 0], ['nowhere', WAL, 0], [null, WAL, 0], [undefined, WAL, 0], ['a\0b', WAL, 0], [WAL, null], [WAL, undefined], [WAL, 'x'], [WAL, {}], [WAL, 1n], [WAL, true], [WAL, new Uint8Array(4)],
    [WAL, new Uint8Array(8)], [WAL, new Int32Array([-1, 0])], ['x', 'y'], [999999, 1], [constants.SQLITE_FCNTL_VFSNAME], [constants.SQLITE_FCNTL_HAS_MOVED, new Int32Array(2)], ['main', 1.9, 0],
  ]) is(args.map(name).join(', ') || 'nothing', () => db.fileControl(...args));
  is('reads back', () => { const value = new Int32Array([-1, 0]); db.fileControl(WAL, 1); db.fileControl(WAL, value); return value; });
  db.close();
}

section = 'loadExtension';
{
  const db = new Database();
  for (const args of [[], [1], ['a\0b'], ['/nonexistent', 'x\0'], [null]]) is(args.map((arg) => JSON.stringify(arg)).join(', '), () => db.loadExtension(...args));
  is('a file that is not there', () => { try { db.loadExtension('/nonexistent'); } catch (error) { return [error.name, /nonexistent/.test(error.message)]; } });
  db.close();
}

for (const [name, text] of lines.entries()) console.log(`${name} ${text}`);
