'use strict';

/* As api.js, for what SQLite calls back: functions, aggregates and hooks of the user */

const { Database } = require('..');
const { outcome } = require('./show.js');
const { values } = require('./values.js');

let section;
const is = (name, fn) => console.log(`${section} | ${name} | ${outcome(fn)}`);

section = 'function';
for (const safeIntegers of [false, true]) {
  const db = new Database(':memory:', { safeIntegers });
  const label = safeIntegers ? ', safeIntegers' : '';
  db.function('echo', (value) => value);
  const echo = db.prepare('select echo(?) as value, typeof(echo(?1)) as type');
  for (const [name, value] of Object.entries(values)) {
    is(`echo ${name}${label}`, () => echo.get(value));
    is(`returns ${name}${label}`, () => { db.function('gives', () => value); return db.prepare('select gives() as value, typeof(gives()) as type').get(); });
    is(`throws ${name}${label}`, () => { db.function('fails', () => { throw value; }); try { return db.prepare('select fails()').get(); } catch (error) { return Object.is(error, value); } });
  }
  is(`arguments${label}`, () => { let seen; db.function('take', { varargs: true }, (...args) => { seen = args; }); db.prepare("select take(1, 2.5, 'x', x'00', null, 9007199254740993)").get(); return seen; });
  db.close();
}

{
  const db = new Database();
  db.run('create table t (a); insert into t values (1), (2), (3), (null)');
  const fn = (a, b) => `${a} ${b}`;
  const ofLength = (length) => Object.defineProperty(() => 1, 'length', { value: length });
  for (const [name, args] of Object.entries({
    nothing: [], noName: [undefined, fn], numberName: [1, fn], emptyName: ['', fn], noFunction: ['f'], textFunction: ['f', 'x'], undefinedOptions: ['f', undefined, fn], nullOptions: ['f', null, fn], numberOptions: ['f', 1, fn], textOptions: ['f', 'x', fn],
    zero: ['a\0b', fn], longest: ['f'.repeat(255), fn], long: ['f'.repeat(256), fn], badFlag: ['f', { deterministic: 1 }, fn], badVarargs: ['f', { varargs: 'yes' }, fn], badSafe: ['f', { safeIntegers: 0 }, fn], badDirect: ['f', { directOnly: null }, fn],
    undefinedFlag: ['f', { deterministic: undefined }, fn], allFlags: ['f', { deterministic: true, directOnly: true, varargs: true, safeIntegers: true }, fn], negativeLength: ['f', ofLength(-1)], fraction: ['f', ofLength(1.5)], textLength: ['f', ofLength('1')],
    manyParameters: ['f', ofLength(200)], mostParameters: ['f', ofLength(100)], wide: ['größe', fn],
  })) is(`define ${name}`, () => db.function(...args) === db);
  db.function('join2', fn);
  is('by its length', () => [db.query('select join2(1, 2) as v').get(), outcome(() => db.query('select join2(1) as v').get())]);
  is('of any length', () => { db.function('count_args', { varargs: true }, (...args) => args.length); return db.query('select count_args() as a, count_args(1, 2, 3) as b').get(); });
  is('by number of arguments', () => { db.function('over', (a) => 'one'); db.function('over', (a, b) => 'two'); return db.query('select over(1) as a, over(1, 2) as b').get(); });
  is('again', () => { db.function('again', () => 1); db.function('AGAIN', () => 2); return db.query('select again() as a').get(); });
  is('in place of one of SQLite', () => { const other = new Database(); other.function('upper', (text) => `mine ${text}`); return [other.query("select upper('x') as a").get(), other.close()]; });
  is('deterministic in an index', () => { db.function('twice', { deterministic: true }, (a) => a * 2); db.function('thrice', (a) => a * 3); return [db.run('create index i on t (twice(a))'), outcome(() => db.run('create index j on t (thrice(a))')), db.run('drop index i')]; });
  is('directOnly in a view', () => { db.function('secret', { directOnly: true }, () => 1); db.run('create view v as select secret() as s'); return [db.query('select secret() as s').get(), outcome(() => db.query('select * from v').get()), db.run('drop view v')]; });
  is('an exception, and after it', () => {
    let calls = 0;
    db.function('third', (a) => { calls++; if (a === 2) throw new RangeError('at two'); return a; });
    const statement = db.prepare('select third(a) as v from t');
    return [outcome(() => statement.all()), calls, outcome(() => statement.get()), outcome(() => [...statement.iterate()]), outcome(() => db.run('insert into t select third(a) from t')), db.query('select count(*) as n from t').get()];
  });
  is('uses its database', () => {
    const uses = [() => db.run('select 1'), () => db.query('select 1').get(), () => db.prepare('select 1'), () => db.close(), () => db.inTransaction, () => db.serialize(), () => db.function('x', () => 1), () => db.handle, () => db.onInsert, () => { db.onInsert = null; }, () => db.transaction(() => 1)(), () => db.fileControl(1, 2), () => db.loadExtension('x')];
    db.function('inside', (i) => outcome(uses[i]));
    return uses.map((_, i) => db.prepare('select inside(?) as v').get(i).v);
  });
  is('uses its statement', () => {
    let statement;
    const names = ['get', 'all', 'values', 'raw', 'run', 'finalize', 'toString', 'toJSON', 'columnNames', 'columnTypes', 'declaredTypes', 'isFinalized', 'safeIntegers', 'as', 'paramsCount', 'reader', 'readonly'];
    db.function('self', (i) => outcome(() => typeof statement[names[i]] === 'function' ? typeof statement[names[i]]() : statement[names[i]]));
    statement = db.prepare('select self(?) as v');
    return [names.map((_, i) => outcome(() => statement.get(i))), statement.isFinalized];
  });
  is('uses another database', () => {
    const other = new Database();
    other.run("create table x (a, b); insert into x values (1, x'0102'), (2, x'0304')");
    db.function('from_other', (n) => other.query('select b from x where a = ?').get(n)?.b ?? other.query('select * from x').all().length);
    return [db.query("select from_other(1) as a, x'aabb' as b, from_other(2) as c, 'text' as d, from_other(3) as e").all(), db.query("select column1 as a, from_other(column1) as b, x'05' as c from (values (1), (2), (3))").all(), [...db.query("select column1 as a, x'05' as c, from_other(column1) as b from (values (1), (2), (3))").iterate()], other.close()];
  });
  is('this', () => { db.function('who', function () { return this === undefined || this === null || this === globalThis ? 'nothing' : typeof this; }); return db.query('select who() as v').get(); });
  is('a class', () => { db.function('klass', class A {}); try { db.query('select klass()').get(); } catch (error) { return error.constructor.name; } });
  is('async', () => { db.function('later', async () => 1); return db.query('select later() as v').get(); });
  is('order of the calls', () => { const calls = []; db.function('note', (a) => { calls.push(a); return a; }); db.query('select note(a) as v from t where note(a) > 1 order by v desc').all(); return calls; });

  section = 'aggregate';
  is('a sum', () => { db.aggregate('total_of', { start: 0, step: (sum, a) => sum + (a ?? 0) }); return [db.query('select total_of(a) as v from t').get(), db.query('select total_of(a) as v from t where 0').get()]; });
  is('without start', () => { db.aggregate('last_of', { step: (sum, a) => a }); return [db.query('select last_of(a) as v from t where a is not null').get(), db.query('select last_of(a) as v from t where 0').get()]; });
  is('that returns nothing', () => { db.aggregate('list_of', { start: () => [], step: (list, a) => { list.push(a); }, result: (list) => JSON.stringify(list) }); return [db.query('select list_of(a) as v from t').get(), db.query('select a > 1 as g, list_of(a) as v from t group by 1').all(), db.query('select list_of(a) as v, list_of(a + 1) as w from t').get()]; });
  is('of two', () => { db.aggregate('sum_of_two', { start: 0, step: (sum, a, b) => sum + a * b }); return db.query('select sum_of_two(a, 2) as v from t where a is not null').get(); });
  is('of any number', () => { db.aggregate('count_all', { start: 0, varargs: true, step: (n, ...args) => n + args.length }); return db.query('select count_all(1, 2, a) as a, count_all() as b from t').get(); });
  is('as a window', () => { db.aggregate('moving', { start: 0, step: (sum, a) => sum + a, inverse: (sum, a) => sum - a, result: (sum) => `=${sum}` }); return db.query('select a, moving(a) over (order by a rows between 1 preceding and current row) as v from t where a is not null').all(); });
  is('as a window without inverse', () => db.query('select total_of(a) over (order by a rows between 1 preceding and current row) as v from t').all());
  const fails = (place) => () => { throw new Error(`in ${place}`); };
  for (const [place, options] of Object.entries({ start: { start: fails('start'), step: () => 1 }, step: { step: fails('step') }, result: { step: () => 1, result: fails('result') }, badResult: { step: () => 1, result: () => Symbol('x') }, badStart: { start: Symbol('x'), step: (a) => a } })) {
    is(`throws, ${place}`, () => { db.aggregate('broken', options); return [outcome(() => db.query('select broken(a) as v from t').get()), outcome(() => db.query('select broken(a) as v from t group by a').all()), outcome(() => db.query('select 1 as v').get())]; });
  }
  for (const [name, args] of Object.entries({
    nothing: [], noOptions: ['f'], nullOptions: ['f', null], noStep: ['f', {}], badStep: ['f', { step: 1 }], badResult: ['f', { step: () => 1, result: 1 }], nullResult: ['f', { step: () => 1, result: null, inverse: null }], badInverse: ['f', { step: () => 1, inverse: {} }],
    numberName: [1, { step: () => 1 }], emptyName: ['', { step: () => 1 }], badVarargs: ['f', { step: () => 1, varargs: 1 }],
  })) is(`define ${name}`, () => db.aggregate(...args) === db);
  db.close();
}

section = 'hook';
for (const safeIntegers of [false, true]) {
  const db = new Database(':memory:', { safeIntegers });
  const label = safeIntegers ? ', safeIntegers' : '';
  db.run('create table t (id integer primary key, a); create table w (a primary key) without rowid');
  const calls = [];
  const hook = (kind) => function (...args) { calls.push([kind, this === db, args[0] === db, ...args.slice(1)]); };
  is(`none${label}`, () => [db.onInsert, db.onUpdate, db.onDelete]);
  db.onInsert = hook('insert');
  db.onUpdate = hook('update');
  db.onDelete = hook('delete');
  for (const sql of ['insert into t values (1, 1), (9007199254740993, 2)', 'update t set a = 3', 'delete from t where id = 1', 'delete from t', 'insert into w values (1)', 'create temp table u (a)', 'insert into u values (1)', 'insert or replace into t values (1, 1)', 'insert or replace into t values (1, 2)']) {
    is(`${sql}${label}`, () => [db.run(sql), calls.splice(0)]);
  }
  is(`read${label}`, () => [typeof db.onInsert, db.onInsert === db.onInsert]);
  for (const value of [null, undefined, 1, 'x', {}]) is(`set to ${typeof value} ${value === null}${label}`, () => { db.onUpdate = value; return db.onUpdate; });
  is(`one less${label}`, () => { db.onDelete = null; db.run('insert into t values (5, 5)'); db.run('update t set a = 4'); db.run('delete from t'); return calls.splice(0); });
  is(`uses its database${label}`, () => { db.onInsert = () => { calls.push([outcome(() => db.run('select 1')), outcome(() => { db.onInsert = null; }), outcome(() => db.onInsert), outcome(() => db.close())]); }; db.run('insert into t values (6, 6)'); return calls.splice(0); });
  db.onInsert = null;
  is(`without${label}`, () => { db.run('insert into t values (7, 7)'); return calls; });
  db.close();
}
{
  /* What a hook throws is an uncaught exception, at once, and the statement goes on */
  const db = new Database();
  const seen = [];
  db.run('create table t (a)');
  process.on('uncaughtException', (error) => seen.push(error.message));
  db.onInsert = (database, table, rowid) => { seen.push(rowid); throw new Error(`of row ${rowid}`); };
  is('throws', () => [db.run('insert into t values (1), (2)'), seen, db.query('select count(*) as n from t').get()]);
  db.onInsert = null;
  db.close();
}
