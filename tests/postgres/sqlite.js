/* SQL on SQLite, Bun's against this one: no server. Run from the root of the repository:
 *   bun tests/postgres/sqlite.js > a; node tests/postgres/sqlite.js > b; diff a b
 * On Node.js the package in ../../sqlite (built: sqlite/dist) is found as @nanoexpress/sqlite */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-sqlite-'));
if (typeof Bun === 'undefined') {
  fs.mkdirSync(path.join(dir, 'modules', '@nanoexpress'), { recursive: true });
  fs.symlinkSync(path.join(__dirname, '..', '..', 'sqlite'), path.join(dir, 'modules', '@nanoexpress', 'sqlite'), 'junction');
  process.env.NODE_PATH = path.join(dir, 'modules');
  require('module').Module._initPaths();
}
const { t, SQL, ser, err } = require('./lib.js');
/* the folder differs from run to run. Relative names are files in it */
const log = console.log;
console.log = (...args) => log(...args.map(arg => typeof arg === 'string' ? arg.replaceAll(dir, 'DIR') : arg));
process.chdir(dir);
/* Node.js warns of a rejection that is handled after it was reported, which Bun does not */
process.on('rejectionHandled', () => {});
const settle = p => p.then(v => ser(v), e => 'ERR ' + err(e));
const file = name => path.join(dir, name);
const memory = (options) => new SQL({ adapter: 'sqlite', filename: ':memory:', ...options });
const options = sql => { const { onconnect, onclose, transform, ...rest } = sql.options; return { ...rest, onconnect: typeof onconnect, onclose: typeof onclose, transform: transform && Object.keys(transform) }; };

(async () => {
  /* ---- Addresses and options ---- */
  const addresses = [':memory:', 'sqlite://:memory:', 'sqlite::memory:', 'sqlite:memory', 'SQLITE://:memory:', 'file::memory:',
    'sqlite://a.db', 'sqlite:a.db', 'file:a.db', 'file://' + file('b.db'), 'file:///nonexistent%20dir/x.db', 'sqlite://DIR/c.db?mode=rwc',
    'sqlite://x.db?mode=ro', 'sqlite://x.db?mode=rw', 'sqlite://x.db?mode=ro&mode=rwc', 'sqlite://x.db?mode=memory', 'sqlite://x.db?mode=bad',
    'sqlite://x.db?mode=rw#mode=ro', 'sqlite://x.db?channel_binding=require', 'sqlite://x.db?channel_binding=prefer', '  sqlite://x.db  ',
    'sqlite://', 'file:', 'sqlite:'];
  for (const address of addresses) {
    await t('address ' + address, () => {
      const sql = new SQL(address.replace('DIR', dir));
      const value = ser(options(sql));
      sql.close();
      return value;
    });
  }
  await t('address URL', () => ser(options(new SQL(new URL('file://' + file('u.db'))))));
  await t('address URL sqlite', () => ser(options(new SQL(new URL('sqlite://' + file('u.db'))))));
  const objects = [
    { adapter: 'sqlite' }, { adapter: 'sqlite', filename: file('o.db') }, { filename: file('o.db') },
    { filename: file('o.db'), hostname: 'h' }, { adapter: 'sqlite', url: 'sqlite://o.db' }, { url: 'sqlite://o.db' },
    { adapter: 'sqlite', filename: ':memory:', readonly: true }, { adapter: 'sqlite', filename: ':memory:', readOnly: true },
    { adapter: 'sqlite', filename: ':memory:', readwrite: false }, { adapter: 'sqlite', filename: ':memory:', create: false },
    { adapter: 'sqlite', filename: ':memory:', bigint: true }, { adapter: 'sqlite', filename: ':memory:', safeIntegers: false, bigint: true },
    { adapter: 'sqlite', filename: ':memory:', strict: true }, { adapter: 'sqlite', filename: ':memory:', max: 4, idleTimeout: 1, tls: true },
    { adapter: 'sqlite', filename: ':memory:', transform: SQL.camel }, { adapter: 'sqlite', filename: ':memory:', transform: 5 },
    { adapter: 'sqlite', filename: ':memory:', channelBinding: 'require' }, { adapter: 'sqlite', filename: ':memory:', readonly: 'yes' },
    { adapter: 'sqlite', filename: ':memory:', safeIntegers: 1 }, { adapter: 'sqlite', filename: 5 },
    { adapter: 'sqlite', filename: 'sqlite://o.db?mode=ro' }, { adapter: 'sqlite', filename: 'sqlite://o.db?mode=rw', create: true },
  ];
  for (const o of objects) {
    await t('options ' + ser(o).replaceAll(dir, 'DIR'), () => {
      const sql = new SQL(o);
      const value = ser(options(sql));
      sql.close();
      return value;
    });
  }
  await t('options string and object', () => ser(options(new SQL('sqlite://s.db', { readonly: true, filename: ':memory:' }))));
  await t('options inherited', () => {
    class Settings { get adapter() { return 'sqlite'; } get filename() { return ':memory:'; } get readonly() { return true; } get max() { return 3; } }
    return ser(options(new SQL(undefined, new Settings())));
  });
  await t('subclass', () => { class Mine extends SQL {} return new Mine(':memory:'); });
  await t('inspect options', () => require('util').inspect(memory().options));

  /* ---- Opening ---- */
  fs.writeFileSync(file('existing.db'), '');
  await t('readonly write', async () => {
    const sql = new SQL({ adapter: 'sqlite', filename: file('existing.db'), readonly: true });
    return [await settle(sql`select 1 as a`), await settle(sql`create table x (a)`)];
  });
  await t('mode=ro write', async () => {
    const sql = new SQL('sqlite://' + file('existing.db') + '?mode=ro');
    return [await settle(sql`select 1 as a`), await settle(sql`create table x (a)`)];
  });
  await t('missing create false', async () => {
    const calls = [];
    const sql = new SQL({ adapter: 'sqlite', filename: file('missing.db'), create: false, onconnect: e => calls.push(ser(e)) });
    const results = [await settle(sql`select 1`), await settle(sql`select 2`), await settle(sql.connect()),
      await settle(sql.begin(tx => tx`select 1`)), fs.existsSync(file('missing.db'))];
    const same = await sql`select 1`.catch(a => sql`select 1`.catch(b => a === b));
    await sql.close();
    return [calls, results, same, await settle(sql`select 1`)];
  });
  await t('missing mode=rw', async () => settle(new SQL('sqlite://' + file('missing2.db') + '?mode=rw')`select 1`));
  await t('missing directory', async () => settle(new SQL('sqlite://' + file('no/such/dir.db'))`select 1`));
  await t('creates file', async () => {
    const sql = new SQL('sqlite://' + file('made.db'));
    await sql`create table t (a)`;
    await sql`insert into t values (1)`;
    await sql.close();
    const again = new SQL({ filename: file('made.db') });
    return [fs.existsSync(file('made.db')), await settle(again`select * from t`)];
  });
  await t('onconnect onclose', async () => {
    const calls = [];
    const sql = new SQL({ adapter: 'sqlite', filename: ':memory:', onconnect(e) { calls.push(['connect', ser(e), typeof this]); }, onclose(e) { calls.push(['close', ser(e), typeof this]); } });
    calls.push('made');
    await sql`select 1`;
    await sql.close();
    await sql.close();
    return calls;
  });
  await t('connect', async () => {
    const sql = memory();
    const handle = await sql.connect();
    return [handle === sql, sql.flush(), await settle(sql.close()), await settle(sql.connect())];
  });

  /* ---- Types ---- */
  {
    const sql = memory();
    const values = [0, 1, -1, 2 ** 31, 2 ** 53 - 1, 2 ** 53 + 2, -(2 ** 63), 1.5, -0, NaN, Infinity, -Infinity, 1e300,
      0n, 1n, 2n ** 60n, -(2n ** 63n), 2n ** 63n - 1n, 2n ** 63n, 'text', '', 'ünïcödé 😀', 'a\0b', true, false, null, undefined,
      new Uint8Array([1, 2, 3]), Buffer.from('buf'), new Uint8Array(0), new Uint16Array([1, 256]), new Float64Array([1.5]),
      new ArrayBuffer(2), new DataView(new ArrayBuffer(2)), new Date(0), { a: 1 }, [1, 2], Symbol('s'), () => 1, new Map(), new String('s'), Object(1n)];
    for (const v of values) {
      /* ser() of lib.js spreads a view */
      const name = v instanceof DataView ? 'DataView' : ser(v);
      await t('type ' + name, () => sql`select ${v} as v, typeof(${v}) as t`);
      await t('type values ' + name, () => sql`select ${v} as v`.values());
    }
    await sql`create table types (i integer, r real, t text, b blob, n numeric, any_ any, j json, bo boolean, d datetime)`;
    await t('insert types', () => sql`insert into types ${sql({ i: 1, r: 2.5, t: 'x', b: new Uint8Array([9]), n: '12', any_: 3, j: sql.json({ a: [1] }), bo: true, d: '2024-01-02' })} returning *`);
    await t('insert types null', () => sql`insert into types ${sql({ i: null, r: undefined, t: null })} returning *`);
    await t('select types', () => sql`select * from types`);
    await t('select types values', () => sql`select * from types`.values());
    await t('select types raw', () => sql`select * from types`.raw());
    await t('json functions', () => sql`select json_extract(${sql.json({ a: { b: [1, 2] } })}, '$.a.b[1]') as x, json(${JSON.stringify({ z: true })}) as j`);
    await t('big integers', () => sql`select 9007199254740993 as a, -9223372036854775808 as b, 9223372036854775807 as c`);
    await t('real', () => sql`select 1.0 as a, 0.1 + 0.2 as b, 1e999 as c`);
    await t('blob literal', () => sql`select x'00ff10' as b, zeroblob(3) as z`);
    await t('dates', () => sql`select datetime(0, 'unixepoch') as d, date('2024-02-30') as e, current_timestamp is not null as now`);
    await t('boolean values', () => sql`select true as t, false as f, 1 = 1 as e`);
    await t('null row', () => sql`select null as a, null as a`);
    await t('duplicate columns', () => sql`select 1 as a, 2 as a, 3 as b`);
    await t('duplicate columns values', () => sql`select 1 as a, 2 as a, 3 as b`.values());
    await t('column names', () => sql`select 1 as "with space", 2 as "1", 3 as "__proto__", 4 as "constructor", 5`);
    await t('no rows', () => sql`select * from types where 0`);
    await t('no rows values', () => sql`select * from types where 0`.values());
    await t('many rows', async () => (await sql`with recursive c(x) as (select 1 union all select x + 1 from c where x < 1000) select x from c`).length);
    await sql.close();
  }
  for (const o of [{ safeIntegers: true }, { bigint: true }, { safeIntegers: false }]) {
    const sql = memory(o);
    await t('integers ' + ser(o), () => sql`select 1 as a, 9007199254740993 as b, 1.5 as c, ${2n ** 62n} as d, ${5} as e`);
    await t('integers values ' + ser(o), () => sql`select 1 as a, 9007199254740993 as b`.values());
    await t('integers insert ' + ser(o), async () => { await sql`create table t (a)`; return sql`insert into t values (1)`; });
    await t('integers update ' + ser(o), () => sql`update t set a = 2`);
    await t('integers multi ' + ser(o), () => sql.unsafe('insert into t values (3); insert into t values (4)'));
    await t('integers big param ' + ser(o), () => sql`select ${2n ** 64n} as a`);
    await sql.close();
  }

  /* ---- Results ---- */
  {
    const sql = memory();
    await t('create', () => sql`create table t (id integer primary key, name text unique not null, n int check (n >= 0), p int references t (id))`);
    await t('insert', () => sql`insert into t (name, n) values (${'a'}, ${1})`);
    await t('insert returning', () => sql`insert into t (name, n) values (${'b'}, ${2}) returning *`);
    await t('insert many', () => sql`insert into t ${sql([{ name: 'c', n: 3 }, { name: 'd', n: 4 }])}`);
    await t('update', () => sql`update t set n = n + 1 where n > ${1}`);
    await t('update returning', () => sql`update t set n = n + 1 where n > ${10} returning id`);
    await t('delete', () => sql`delete from t where name = ${'d'}`);
    await t('select', () => sql`select * from t order by id`);
    await t('values', () => sql`select * from t order by id`.values());
    await t('raw', () => sql`select * from t order by id`.raw());
    await t('raw values', () => sql`select id from t order by id`.raw().values());
    await t('values raw', () => sql`select id from t order by id`.values().raw());
    await t('statement', async () => { const r = await sql`select * from t`; return [r.statement, r.columns, Object.keys(r), r instanceof Array, Object.prototype.toString.call(r), r.map(x => x.id)]; });
    await t('inspect result', async () => require('util').inspect(await sql`select id from t where id = 1`));
    await t('pragma', () => sql`pragma table_info(t)`);
    await t('pragma set', () => sql`pragma user_version = 7`);
    await t('pragma get', () => sql`pragma user_version`);
    await t('explain', async () => (await sql`explain query plan select * from t where id = 1`).map(r => r.detail));
    await t('with', () => sql`with q as (select 1 as a) select * from q`);
    await t('with insert', () => sql`with q as (select 'w' as a) insert into t (name, n) select a, 0 from q`);
    await t('vacuum', () => sql`vacuum`);
    await t('attach', () => sql`attach database ':memory:' as other`);
    await t('drop', () => sql`create table d (a); drop table d`.catch(e => 'ERR ' + err(e)));
    await t('paren select', () => sql`(select 1 as a)`);
    await t('comment first', () => sql`/* c */ -- d
      select 1 as a`);
    await t('values statement', () => sql`values (1, 2), (3, 4)`);
    await t('replace', () => sql`replace into t (id, name, n) values (1, 'aa', 5)`);
    await t('upsert', () => sql`insert into t (name, n) values ('aa', 1) on conflict (name) do update set n = excluded.n + 100 returning n`);
    await t('select changes', () => sql`select changes() as c, total_changes() > 0 as t`);
    await t('last rowid', () => sql`select last_insert_rowid() as r`);
    await sql.close();
  }

  /* ---- Helpers and fragments ---- */
  {
    const sql = memory();
    await sql`create table h (id integer primary key, a text, b int, c blob)`;
    const rows = [{ a: 'x', b: 1 }, { a: 'y', b: 2, c: new Uint8Array([1]) }, { a: 'z', b: undefined }];
    await t('helper insert object', () => sql`insert into h ${sql({ a: 'o', b: 0 })} returning *`);
    await t('helper insert rows', () => sql`insert into h ${sql(rows)} returning *`);
    await t('helper insert columns', () => sql`insert into h ${sql(rows, 'a')} returning *`);
    await t('helper insert columns 2', () => sql`insert into h ${sql(rows, 'b', 'c')} returning id, b, c`);
    await t('helper insert undefined', () => sql`insert into h ${sql({ a: undefined, b: 5 })} returning b`);
    await t('helper insert all undefined', () => sql`insert into h ${sql({ a: undefined })}`);
    await t('helper insert empty', () => sql`insert into h ${sql([])}`);
    await t('helper insert none', () => sql`insert into h ${sql({})}`);
    await t('helper insert null row', () => sql`insert into h ${sql([{ a: 'n' }, null])}`);
    await t('helper insert fragment', () => sql`insert into h ${sql({ a: sql`'frag'`, b: 9 })} returning a, b`);
    await t('helper update', () => sql`update h set ${sql({ a: 'u', b: 10 })} where id = ${1} returning *`);
    await t('helper update keyword', () => sql`update h ${sql({ b: 11 })} where id = ${1} returning b`);
    await t('helper update columns', () => sql`update h set ${sql({ a: 'v', b: 12 }, 'b')} where id = ${1} returning a, b`);
    await t('helper update many', () => sql`update h set ${sql([{ a: 1 }, { a: 2 }])}`);
    await t('helper update none', () => sql`update h set ${sql({ a: undefined })}`);
    await t('helper in', () => sql`select id from h where id in ${sql([1, 2, 3])} order by id`);
    await t('helper in empty', () => sql`select id from h where id in ${sql([])}`);
    await t('helper not in empty', () => sql`select count(*) as c from h where id not in ${sql([])}`);
    await t('helper in column', () => sql`select id from h where id in ${sql([{ id: 2 }, { id: 3 }], 'id')} order by id`);
    await t('helper in null', () => sql`select id from h where id in ${sql([1, null])}`);
    await t('helper in null column', () => sql`select id from h where id in ${sql([null], 'id')}`);
    await t('helper in two columns', () => sql`select id from h where id in ${sql([{ id: 1 }], 'id', 'a')}`);
    await t('helper where', () => sql`select * from h where ${sql({ a: 'x' })}`);
    await t('helper select', () => sql`select ${sql({ a: 1 })}`);
    await t('identifier', () => sql`select ${sql('a')}, ${sql('h.b')} from ${sql('h')} where id = 1`);
    await t('identifier quote', () => sql`select 1 as ${sql('we"ird')}`);
    await t('identifier array', () => sql`select ${sql(['a', 'b'])} from h where id = 1`);
    await t('identifier alone', () => sql('h'));
    await t('identifier null byte', () => sql('a\0b'));
    await t('fragment', () => { const where = sql`where id = ${2}`; return sql`select id, a from h ${where}`; });
    await t('fragment nested', () => sql`select ${sql`${1} + ${sql`${2}`}`} as s`);
    await t('fragment array', () => sql`select 1 as a ${[sql`, ${2} as b`, sql`, ${3} as c`]}`);
    await t('fragment run', async () => { const f = sql`select ${5} as x`; return [await f, await sql`${f}`]; });
    await t('unsafe fragment', () => sql`select ${sql.unsafe('1 + 1')} as a`);
    await t('unsafe fragment values', () => sql`select ${sql.unsafe('? + ?', [1, 2])} as a`);
    await t('unsafe fragment after values', () => sql`select ${5} as x, ${sql.unsafe('? as y', [6])}`);
    await t('unsafe fragment named', () => sql`select ${sql.unsafe('$a as y', { $a: 6 })}`);
    await t('unsafe fragment empty named', () => sql`select ${sql.unsafe('1 as y', {})}`);
    await t('file fragment', () => sql`select ${sql.file(file('q.sql'))}`);
    await t('array', () => sql.array([1, 2]));
    await t('array in query', () => sql`select ${sql.array([1, 2])}`);
    await t('json', () => [sql.json({ a: 1 }), sql.json([1, 'x']), sql.json('s'), sql.json(undefined), sql.json(null)]);
    await t('json bigint', () => sql.json({ a: 1n }));
    await t('json in query', () => sql`select ${sql.json({ a: 1 })} as j, json_type(${sql.json([1])}) as t`);
    await t('template misuse', () => sql(['select 1']));
    await t('template raw enumerable', () => { const s = ['select 1']; s.raw = ['select 1']; return sql(s); });
    await sql.close();
  }
  const transforms = [SQL.camel, SQL.pascal, SQL.kebab, SQL.toCamel, SQL.fromCamel, { undefined: null }, { column: name => name.toUpperCase() },
    { column: { to: name => `x_${name}`, from: name => name.slice(2) } }, { column: () => 'same' }, { column: () => '__proto__' }, { column: name => name.length }];
  for (const [i, transform] of transforms.entries()) {
    const sql = memory({ transform });
    const name = 'transform ' + i;
    await sql.unsafe('create table tr (id integer primary key, first_name text, x_last text, "x_ab-c" int); insert into tr (first_name, x_last) values (\'f\', \'l\')');
    for (const row of [{ firstName: 'a' }, { first_name: 'b' }, { FirstName: 'c' }, { last: 'd' }, { 'ab-c': 5 }, { id: undefined, x_last: 'e' }]) {
      await t(name + ' insert ' + ser(row), () => sql`insert into tr ${sql(row)} returning *`);
    }
    await t(name + ' update', () => sql`update tr set ${sql({ firstName: 'u', first_name: 'v' })} where id = 1 returning first_name`);
    await t(name + ' select', () => sql`select first_name, x_last, 1 as one_two, 2 as "a-b", 3 as Big_Name, 4 as "x_y_" from tr`);
    await t(name + ' values', () => sql`select first_name from tr`.values());
    await t(name + ' undefined', () => sql`select ${undefined} as x_y`);
    await t(name + ' identifier', () => sql`select ${sql('id')} from tr`.catch(e => 'ERR ' + err(e)));
    await sql.close();
  }

  /* ---- sql.unsafe() and sql.file() ---- */
  {
    const sql = memory();
    fs.writeFileSync(file('q.sql'), '﻿select ? as a, ? as b');
    fs.writeFileSync(file('multi.sql'), 'create table f (a); insert into f values (1); insert into f values (2)');
    await sql`create table u (id integer primary key, v)`;
    const texts = [
      ['select ? as a, ? as b', [1, 'x']], ['select $1 as a, $2 as b', [1, 'x']], ['select ?2 as a, ?1 as b', [1, 'x']],
      ['select $a as a', { $a: 5 }], ['select :a as a, @b as b', { ':a': 1, '@b': 2 }], ['select $a as a', { a: 5 }],
      ['select $a as a', {}], ['select ? as a', []], ['select ? as a', [1, 2]], ['select ? as a, ? as b', [1]], ['select 1 as a', [1]],
      ['select 1 as a', null], ['select 1 as a', undefined], ['select 1 as a', 'x'], ['select ? as a', 5],
      ['insert into u (v) values (?)', [1]], ['insert into u (v) values (1)', [1]], ['insert into u (v) values (1)', []],
      ['insert into u (v) values (1); insert into u (v) values (2)', undefined], ['insert into u (v) values (?); insert into u (v) values (?)', [7]],
      ['select 1 as a; select 2 as b', undefined], ['select 1 as a; insert into u (v) values (9)', undefined],
      ['update u set v = 0; select 1', undefined], ['insert into u (v) values (1); selec 2', undefined],
      ['insert into u (v) values (1);\n  select * from nope', undefined], ['select 1;;; ;', undefined], ['select 1; -- c', undefined],
      ['select 1; /* c', undefined], ['select 1 /* c', undefined], ['select \'a;b\' as s; select 2', undefined],
      ['select "a;b" from (select 1 as "a;b"); select 3', undefined], ['select [a;b] from (select 1 as [a;b]); select 3', undefined],
      ['select `a;b` from (select 1 as `a;b`); select 3', undefined], ["select 'unclosed; select 2", undefined],
      ['create table tg (a); create trigger tgr after insert on tg begin insert into u (v) values (100); insert into u (v) values (101); end; insert into tg values (5)', undefined],
      ['create temp trigger tgt after insert on tg begin select 1; end', undefined], ['explain select 1; select 2', undefined],
      ['begin; insert into u (v) values (7); commit', undefined], ['', undefined], ['   ', undefined], ['-- only', undefined],
      [';', undefined], [';select 1 as a', undefined], [' ; select 1 as a; select 2', undefined], ['(select 1 as a)', undefined],
      ['select 1 as a\0select 2', undefined], ['sélect 1', undefined], ['select 1 as é; selec', undefined], ['select ?', [1n]],
      ['savepoint a; release a', undefined], ['select * from u where id = ?', ['1']],
    ];
    for (const [text, values] of texts) await t('unsafe ' + ser(text) + ' ' + ser(values), () => sql.unsafe(text, values));
    await t('unsafe values()', () => sql.unsafe('select 1 as a, 2 as b').values());
    await t('unsafe raw()', () => sql.unsafe('select 1 as a').raw());
    await t('unsafe simple()', () => sql.unsafe('select ? as a', [1]).simple());
    await t('unsafe not string', () => sql.unsafe(5));
    await t('unsafe map index', () => Promise.all(['select 1 as a', 'select 2 as a'].map(sql.unsafe)));
    await t('file', () => sql.file(file('q.sql'), [1, 2]));
    await t('file multi', () => sql.file(file('multi.sql')));
    await t('file missing', () => sql.file(file('none.sql')).catch(e => [e.code, e.constructor.name]));
    await sql.close();
  }

  /* ---- Errors ---- */
  {
    const sql = memory();
    await sql`pragma foreign_keys = on`;
    await sql`create table p (id integer primary key)`;
    await sql`create table e (id integer primary key, u text unique, n text not null, c int check (c > 0), p int references p (id))`;
    const failing = {
      syntax: () => sql`selec 1`, 'syntax later': () => sql`select 1 from`, 'no table': () => sql`select * from nope`,
      'no column': () => sql`select nope from e`, unique: async () => { await sql`insert into e (u, n, c) values ('a', 'n', 1)`; return sql`insert into e (u, n, c) values ('a', 'n', 1)`; },
      'not null': () => sql`insert into e (u) values ('b')`, check: () => sql`insert into e (n, c) values ('n', 0)`,
      'foreign key': () => sql`insert into e (n, p) values ('n', 5)`, primary: () => sql`insert into p (id) values (1), (1)`,
      datatype: () => sql`insert into p (id) values ('x')`, 'too big': () => sql`select zeroblob(2000000000)`,
      'raise': () => sql`select raise(abort, 'mine')`, 'json': () => sql`select json('{')`, 'range': () => sql`select substr()`,
      'date param': () => sql`select ${new Date(0)}`, 'object param': () => sql`select ${{ a: 1 }}`, 'symbol': () => sql`select ${Symbol('x')}`,
      'function param': () => sql`select ${() => 1}`, 'not tagged': () => sql('select 1'), 'not tagged then': async () => sql('select 1').then(),
      'not tagged catch': () => { try { return sql('select 1').catch(() => 'caught'); } catch (e) { return 'threw ' + err(e); } },
      'not tagged execute': async () => { const q = sql('select 1'); q.execute(); return q; },
      'not tagged run': () => sql('select 1').run(), 'readable': () => sql`select 1`.readable(), 'writable': () => sql`select 1`.writable(),
      'readable not tagged': () => sql('x').readable(),
      'reserve': () => sql.reserve(), 'reserve signal': () => sql.reserve({ signal: 5 }), listen: () => sql.listen('c', () => {}),
      'listen bad': () => sql.listen('', () => {}), 'listen no fn': () => sql.listen('c'), notify: () => sql.notify('c', 'x'),
      'notify bad': () => sql.notify(5), 'notify payload': () => sql.notify('c', 5), 'commitDistributed': () => sql.commitDistributed('x'),
      'rollbackDistributed': () => sql.rollbackDistributed("x'"), 'beginDistributed': () => sql.beginDistributed('x', () => 1),
      'distributed bad name': () => sql.distributed(5, () => 1), 'distributed no fn': () => sql.distributed('x'),
    };
    for (const [name, fn] of Object.entries(failing)) {
      await t('error ' + name, async () => {
        try {
          const value = fn();
          return 'returned ' + ser(await value);
        } catch (e) {
          return 'ERR ' + err(e) + ' ' + Object.keys(e) + ' ' + (e instanceof SQL.SQLiteError) + (e instanceof SQL.SQLError) + ' ' + typeof e.stack;
        }
      });
    }
    await t('error is SQLiteError', async () => { const e = await sql`selec`.catch(x => x); return [e.constructor === SQL.SQLiteError, Object.getOwnPropertyDescriptors(e).byteOffset, Object.getOwnPropertyDescriptors(e).code, e.stack.split('\n')[0]]; });
    await t('cancel before', async () => { const q = sql`select 1`; q.cancel(); return [q.cancelled, q.active, await settle(q)]; });
    await t('cancel after', async () => { const q = sql`select 1 as a`; const p = settle(q); q.cancel(); return [q.cancelled, await p]; });
    await t('query state', async () => { const q = sql`select 1`; const before = [q.active, q.cancelled, require('util').inspect(q)]; await q; return [before, q.active, require('util').inspect(q)]; });
    await t('execute', async () => { const q = sql`insert into p (id) values (50)`; const same = q.execute() === q; return [same, ser(await sql`select id from p where id = 50`)]; });
    await t('execute error', async () => { const q = sql`selec`.execute(); await new Promise(r => setTimeout(r, 10)); return settle(q); });
    await t('run', async () => { const q = sql`select 1 as a`; const r = q.run(); return [r instanceof Promise, (await r) === q, await settle(q)]; });
    await t('query is promise', () => [sql`select 1` instanceof Promise, Object.prototype.toString.call(sql`select 1`), Object.keys(sql`x`)]);
    await t('species', () => sql`select 1 as a`.then(r => r).constructor.name);
    await t('finally', async () => [await sql`select 1 as a`.finally(() => 'x'), await settle(sql`selec`.finally(() => {}))]);
    await t('error after error', async () => [await settle(sql`selec`), await settle(sql`select 2 as b`)]);
    await sql.close();
  }

  /* ---- Transactions ---- */
  {
    const sql = memory();
    await sql`create table tt (a int primary key)`;
    const rows = () => sql`select group_concat(a) as a from (select a from tt order by a)`;
    const T = t;
    await T('begin', () => sql.begin(async s => { await s`insert into tt values (1)`; return 5; }));
    await T('rows', rows);
    await T('begin arr', () => sql.begin(s => [s`insert into tt values (2)`, s`select 1 as x`]));
    await T('begin result', () => sql.begin(s => s`select 1 as x`));
    await T('begin undefined', () => sql.begin(() => {}));
    await T('begin throw', () => sql.begin(async s => { await s`insert into tt values (3)`; throw new Error('boo'); }));
    await T('begin throw sync', () => sql.begin(() => { throw new Error('boo'); }));
    await T('begin throw undefined', () => sql.begin(() => { throw undefined; }));
    await T('begin sql error', () => sql.begin(async s => { await s`insert into tt values (3)`; await s`insert into tt values (1)`; }));
    await T('begin sql error caught', () => sql.begin(async s => { await s`insert into tt values (3)`; await s`insert into tt values (1)`.catch(() => {}); return 'x'; }));
    await T('begin arr error', () => sql.begin(s => [s`insert into tt values (4)`, s`insert into tt values (1)`, s`select 1`]));
    await T('rows2', rows);
    for (const o of ['deferred', 'IMMEDIATE', 'exclusive', '', 'readonly', 'READ', 'read only', 'read write', 'nonsense', 'a1', "x'", 'deferred; drop table tt'])
      await T('opt ' + o, () => sql.begin(o, s => s`select 1 as r`));
    for (const a of [[], [1], [null], ['x'], ['x', 1], [{}], [undefined, () => 1]]) await T('begin args ' + ser(a), () => sql.begin(...a));
    await T('transaction alias', () => sql.transaction(s => s`select 1 as a`));
    await T('begin in begin', () => sql.begin(s => s.begin(() => 1)));
    await T('transaction in begin', () => sql.begin(s => s.transaction(() => 1)));
    await T('distributed in begin', () => sql.begin(s => s.beginDistributed('x', () => 1)));
    await T('savepoint', () => sql.begin(async s => { await s`insert into tt values (10)`; const r = await s.savepoint(async p => { await p`insert into tt values (11)`; return 'sp'; }); return [r, await s`select count(*) as c from tt where a >= 10`]; }));
    await T('savepoint rollback', () => sql.begin(async s => { await s.savepoint(async p => { await p`insert into tt values (12)`; throw new Error('sp'); }).catch(e => e.message); return s`select count(*) as c from tt where a = 12`; }));
    await T('savepoint named', () => sql.begin(s => s.savepoint('my name!', p => p`select 1 as a`)));
    await T('savepoint name after', () => sql.begin(s => s.savepoint(p => p`select 1 as a`, 'n')));
    await T('savepoint nested', () => sql.begin(s => s.savepoint(p => p.savepoint(q => q.savepoint(r => r`select 3 as d`)))));
    await T('savepoint no fn', () => sql.begin(s => s.savepoint('x')));
    await T('savepoint sql error', () => sql.begin(async s => { const r = await settle(s.savepoint(p => p`insert into tt values (1)`)); return [r, await s`select 1 as ok`]; }));
    await T('savepoint begin', () => sql.begin(s => s.savepoint(p => p.begin(() => 1))));
    await T('savepoint after', () => sql.begin(async s => { let saved; await s.savepoint(p => { saved = p; }); return settle(saved`select 1`); }));
    await T('rows3', rows);
    await T('after end', async () => { let saved; await sql.begin(s => { saved = s; }); return [await settle(saved`select 1`), await settle(saved.savepoint(() => 1))]; });
    await T('manual commit', () => sql.begin(async s => { await s`insert into tt values (20)`; await s`commit`; return [await settle(s`select 1`), await settle(s`insert into tt values (21)`)]; }));
    await T('manual rollback', () => sql.begin(async s => { await s`insert into tt values (22)`; await s`rollback`; return settle(s`select 1`); }));
    await T('manual rollback throw', () => sql.begin(async s => { await s`rollback`; throw new Error('after'); }));
    await T('manual begin', () => sql`begin`);
    await T('manual begin again', () => sql`begin`);
    await T('in manual', () => sql.begin(s => s`select 1 as a`));
    await T('manual end', () => sql`commit`);
    await T('rows4', rows);
    await T('concurrent', async () => {
      const order = [];
      const a = sql.begin(async s => { order.push('a1'); await s`insert into tt values (30)`; await new Promise(r => setTimeout(r, 20)); order.push('a2'); return 'a'; });
      const b = sql.begin(async s => { order.push('b1'); await s`insert into tt values (31)`; return 'b'; });
      const outside = sql`select count(*) as c from tt where a = 30`;
      return [await a, await b, await outside, order];
    });
    await T('outside sees open', async () => {
      let inside;
      const a = sql.begin(async s => { await s`insert into tt values (32)`; inside = await sql`select count(*) as c from tt where a = 32`; throw new Error('undo'); });
      return [await settle(a), inside, await sql`select count(*) as c from tt where a = 32`];
    });
    await T('outside write rolled back', async () => {
      const a = sql.begin(async s => { await s`select 1`; await sql`insert into tt values (33)`; throw new Error('undo'); });
      return [await settle(a), await sql`select count(*) as c from tt where a = 33`];
    });
    await T('close in transaction', async () => {
      const s2 = memory();
      await s2`create table c (a)`;
      const done = s2.begin(async s => { await s`insert into c values (1)`; await s2.close(); return settle(s`select 1`); });
      const waiting = s2.begin(s => s`select 2`);
      return [await settle(done), await settle(waiting), await settle(s2`select 1`)];
    });
    await T('transaction close', () => sql.begin(async s => { await s`insert into tt values (40)`; await s.close(); return [await settle(s`select 1`)]; }));
    await T('transaction close timeout', () => sql.begin(async s => { await s.close({ timeout: 'x' }); }));
    await T('savepoint close', () => sql.begin(s => s.savepoint(async p => { await p.close(); return settle(p`select 1`); })));
    await T('rows5', rows);
    await T('handles', () => sql.begin(s => [typeof s.savepoint, typeof s.release, typeof s.reserve, typeof s.listen, s.options === sql.options, typeof s.flush(), Object.getPrototypeOf(s) === SQL.prototype]));
    await T('transaction connect', () => sql.begin(async s => (await s.connect()) === s));
    await T('transaction reserve', () => sql.begin(s => s.reserve()));
    await T('async dispose', () => sql.begin(async s => { await s[Symbol.asyncDispose](); return settle(s`select 1`); }));
    await T('context', async () => {
      const { AsyncLocalStorage } = require('async_hooks');
      const als = new AsyncLocalStorage();
      return [await als.run('one', () => sql.begin(() => als.getStore())), await als.run('two', () => sql.begin(async s => { await s`select 1`; return als.getStore(); }))];
    });
    await sql.close();
  }

  /* ---- Close ---- */
  {
    const sql = memory();
    await sql`create table c (a)`;
    await t('close timeout', () => sql.close({ timeout: -1 }));
    await t('close timeout string', () => sql.close({ timeout: 'x' }));
    const pending = sql`select 1 as a`;
    await t('close', () => sql.close());
    await t('closed query', () => sql`select 1`);
    await t('closed pending', () => pending);
    await t('closed unsafe', () => sql.unsafe('select 1'));
    await t('closed begin', () => sql.begin(() => 1));
    await t('closed reserve', () => sql.reserve());
    await t('closed listen', () => sql.listen('x', () => {}));
    await t('closed connect', () => sql.connect());
    await t('closed flush', () => sql.flush());
    await t('closed options', () => options(sql));
    await t('close again', () => sql.close());
    await t('end', async () => { const s = memory(); await s.end(); return settle(s`select 1`); });
    await t('async dispose', async () => { const s = memory(); await s[Symbol.asyncDispose](); return settle(s`select 1`); });
    await t('close running file', async () => {
      const s = new SQL('sqlite://' + file('close.db'));
      await s`create table if not exists x (a)`;
      const q = s`insert into x values (1)`;
      const closing = s.close();
      return [await settle(q), await settle(closing), await settle(s`select 1`)];
    });
  }

  /* ---- The default client ---- */
  await t('default', async () => {
    process.env.DATABASE_URL = 'sqlite://:memory:';
    const { sql: standard } = typeof Bun !== 'undefined' ? Bun : require(process.env.SQLMOD || '../../src/sql/index.js');
    return [await settle(standard`select 1 as a`), standard.options.adapter, standard.options.filename];
  });

  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})();
