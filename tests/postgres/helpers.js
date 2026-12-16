const { t, make, SQL, ser } = require('./lib.js');
(async () => {
  const sql = make({ max: 1 });
  await sql.unsafe('drop table if exists u; create table u (id int primary key, name text, age int default 7, data jsonb, "we""ird" text, tags text[], d timestamptz); create table if not exists "Cap s" (a int)');
  const T = (n, f) => t(n, f);
  const clear = () => sql`delete from u`;
  await T('ins1', () => sql`insert into u ${sql({ id: 1, name: 'a' })} returning *`);
  await T('ins2', () => sql`insert into u ${sql([{ id: 2, name: 'b' }, { id: 3, name: 'c', age: 5 }])} returning *`);
  await T('ins3', () => sql`insert into u ${sql([{ id: 4, name: 'b', age: 1 }, { id: 5 }])} returning *`);
  await T('ins cols', () => sql`insert into u ${sql({ id: 6, name: 'a', age: 9 }, 'id', 'name')} returning *`);
  await T('ins cols arr', () => sql`insert into u ${sql([{ id: 7, name: 'a', age: 9 }, { id: 8, name: 'z', age: 3 }], 'id', 'age')} returning *`);
  await T('ins missing col', () => sql`insert into u ${sql({ id: 9 }, 'id', 'name')} returning *`);
  await T('ins weird', () => sql`insert into u ${sql({ id: 10, 'we"ird': 'x' })} returning *`);
  await T('ins json', () => sql`insert into u ${sql({ id: 11, data: { a: [1] }, tags: ['a', 'b,c'], d: new Date(0) })} returning *`);
  await T('ins undefined', () => sql`insert into u ${sql({ id: 12, name: undefined })} returning *`);
  await T('ins empty', () => sql`insert into u ${sql({})}`);
  await T('ins empty arr', () => sql`insert into u ${sql([])}`);
  await T('ins arr of empty', () => sql`insert into u ${sql([{}])}`);
  await T('ins null', () => sql`insert into u ${sql(null)}`);
  await T('ins num', () => sql`insert into u ${sql(5)}`);
  await T('ins mixed', () => sql`insert into u ${sql([{ id: 13 }, null])}`);
  await T('ins sym', () => sql`insert into u ${sql({ id: 14, [Symbol('a')]: 1 })} returning id`);
  await T('ins inherit', () => sql`insert into u ${sql(Object.create({ name: 'in' }, { id: { value: 15, enumerable: true } }))} returning id, name`);
  await T('ins nul key', () => sql`insert into u ${sql({ id: 16, 'na\0me': 'x' })}`);
  await T('ins helper in value', () => sql`insert into u ${sql({ id: 17, name: sql`upper('abc')` })} returning *`);
  await T('ins helper in value2', () => sql`insert into u ${sql({ id: 18, name: sql('x') })} returning *`);
  await T('ins arrparam', () => sql`insert into u ${sql({ id: 19, tags: sql.array(['q', 'r'], 'text') })} returning *`);
  await T('ins json param', () => sql`insert into u ${sql({ id: 20, data: sql.json('str') })} returning *`);
  await T('ins lower', () => sql`INSERT INTO u ${sql({ id: 21 })} RETURNING id`);
  await T('ins returning helper', () => sql`insert into u ${sql({ id: 22 })} returning ${sql(['id', 'name'])}`);
  await T('ins on conflict', () => sql`insert into u ${sql({ id: 22, name: 'k' })} on conflict (id) do update set ${sql({ name: 'kk' })} returning id, name`);
  await T('ins select', () => sql`insert into u (id) select ${23}`);
  await T('upd', () => sql`update u set ${sql({ name: 'z', age: 1 })} where id = ${1} returning *`);
  await T('upd cols', () => sql`update u set ${sql({ name: 'y', age: 2 }, 'age')} where id = ${1} returning *`);
  await T('upd bare', () => sql`update u ${sql({ name: 'q' })} where id = ${1} returning *`);
  await T('upd arr', () => sql`update u set ${sql([{ name: 'q' }])} where id = ${1} returning *`);
  await T('upd arr2', () => sql`update u set ${sql([{ name: 'q' }, { name: 'r' }])} where id = ${1} returning *`);
  await T('upd empty', () => sql`update u set ${sql({})} where id = 1`);
  await T('upd undefined', () => sql`update u set ${sql({ name: undefined, age: 3 })} where id = 1 returning *`);
  await T('upd all undefined', () => sql`update u set ${sql({ name: undefined })} where id = 1 returning *`);
  await T('where in', () => sql`select id from u where id in ${sql([1, 2, 3])} order by id`);
  await T('where in paren', () => sql`select id from u where id in (${sql([1, 2, 3])}) order by id`);
  await T('where in empty', () => sql`select id from u where id in ${sql([])}`);
  await T('where in objs', () => sql`select id from u where id in ${sql([{ id: 1 }, { id: 2 }], 'id')} order by id`);
  await T('where in objs2', () => sql`select id from u where id in ${sql([{ id: 1, a: 1 }, { id: 2 }], 'id', 'a')} order by id`);
  await T('where in objs nocol', () => sql`select id from u where id in ${sql([{ id: 1 }])} order by id`);
  await T('where in str', () => sql`select id from u where name in ${sql(['z', 'b'])} order by id`);
  await T('where in null', () => sql`select id from u where name in ${sql(['z', null, undefined])} order by id`);
  await T('where not in', () => sql`select count(*) from u where id not in ${sql([1])}`);
  await T('where obj', () => sql`select id from u where ${sql({ id: 1 })}`);
  await T('any', () => sql`select id from u where id = any(${[1, 2]}) order by id`);
  await T('any sql.array', () => sql`select id from u where id = any(${sql.array([1, 2], 'int')}) order by id`);
  await T('ident', () => sql`select ${sql('id')}, ${sql('u.name')} from ${sql('u')} where id = 1`);
  await T('ident arr', () => sql`select ${sql(['id', 'name'])} from u where id = 1`);
  await T('ident quote', () => sql`select ${sql('we"ird')} from u where id = 10`);
  await T('ident cap', () => sql`select * from ${sql('Cap s')}`);
  await T('ident schema', () => sql`select count(*) > 0 as v from ${sql('public.u')}`);
  await T('ident star', () => sql`select ${sql('*')} from u`);
  await T('ident empty', () => sql`select ${sql('')} from u`);
  await T('ident dot', () => sql`select ${sql('.')} from u`);
  await T('ident obj cols', () => sql`select ${sql({ id: 1, name: 2 })} from u where id = 1`);
  await T('ident alias', () => sql`select id as ${sql('x y')} from u where id = 1`);
  await T('order by', () => sql`select id from u order by ${sql('id')} desc limit 2`);
  await T('frag', () => sql`select id from u where ${sql`id = ${1}`} or ${sql`id = ${2} and ${true}`} order by id`);
  await T('frag nested', () => { const f = sql`(id = ${1} or ${sql`id = ${2}`})`; return sql`select id from u where ${f} and ${f} order by id`; });
  await T('frag empty', () => sql`select id from u where id = 1 ${sql``}`);
  await T('frag arr', () => sql`select id from u where id in (${[sql`1`, sql`2`]}) order by id`);
  await T('frag unsafe', () => sql`select id from u where ${sql.unsafe('id = 1')}`);
  await T('frag unsafe params', () => sql`select id from u where id = ${2} or ${sql.unsafe('id = $1', [1])} order by id`);
  await T('cond', () => sql`select id from u ${true ? sql`where id = ${1}` : sql``}`);
  await T('undefined value', () => sql`select ${undefined}::int as v`);
  await T('undefined in where', () => sql`select id from u where name is not distinct from ${undefined} order by id limit 1`);
  await T('values helper', () => sql`select * from (values ${sql([[1, 2], [3, 4]])}) as x(a, b)`);
  await T('values helper arr', () => sql`insert into u (id, name) values ${sql([[31, 'a'], [32, 'b']])} returning id, name`);
  await T('values helper obj', () => sql`insert into u (id, name) values ${sql({ id: 33, name: 'a' })} returning id, name`);
  await T('helper alone', () => sql`${sql({ a: 1 })}`);
  await T('helper misuse', () => sql`delete from u where ${sql({ a: 1 })}`);
  await T('helper awaited', async () => { const h = sql({ a: 1 }); return [h.constructor.name, Object.keys(h)]; });
  await T('ident awaited', () => sql('x'));
  await T('array call', () => sql([1, 2]));
  await T('merge', () => sql`merge into u using (select 1 as i) s on u.id = s.i when matched then update set age = 100`);
  await T('delete', () => sql`delete from u where id = ${1}`);
  await T('delete ret', () => sql`delete from u where id = ${2} returning id`);
  await T('with insert', () => sql`with x as (select 1) insert into u ${sql({ id: 50 })} returning id`);
  await T('comment insert', () => sql`/* select */ insert into u ${sql({ id: 51 })} returning id`);
  await T('line comment', () => sql`-- insert
   update u set ${sql({ age: 5 })} where id = 51 returning id, age`);
  await T('string with keyword', () => sql`select 'insert into', ${sql('id')} from u where id = 51`);
  await T('replace into', () => sql`replace into u ${sql({ id: 1 })}`);
  for (const [n, v, ty] of [['ints', [1, 2, 3], 'int'], ['text', ['a', 'b"', null, undefined], 'text'], ['num id', [1, 2], 1007], ['json', [{ a: 1 }, 'x', null, undefined], 'json'], ['jsonb', [{ a: 1 }, 'x', 1], 'JSONB'], ['nested', [[1], [2]], 'int'], ['none', [1, 'a'], undefined], ['dates', [new Date(0)], 'timestamptz'], ['bytea', [Buffer.from('a')], 'bytea'], ['box', ['(1,2),(3,4)', '(5,6),(7,8)'], 'box'], ['bool', [true, false, null], 'boolean'], ['numeric', ['1.5', 2n], 'numeric(10,2)'], ['typed', new Int16Array([1, 2]), 'smallint'], ['notarr', 5, 'int'], ['unkid', [1], 99999], ['tz', ['2020-01-01'], 'timestamp(3) with time zone'], ['bad', [1], 'int); drop table u; --'], ['bad2', [1], 'int[]'], ['bad3', [1], ''], ['empty', [], 'int'], ['null', null, 'int'], ['dv', new DataView(new ArrayBuffer(2)), 'int'], ['big', new BigInt64Array([5n]), 'bigint']]) {
    await T(`sql.array ${n}`, () => sql`select ${sql.array(v, ty)} as v`);
    await T(`sql.array ${n} keys`, () => { const a = sql.array(v, ty); return [a.constructor.name, Object.keys(a), a.serializedValues, a.arrayType]; });
  }
  for (const [n, v] of Object.entries({ obj: { a: 1 }, str: 'x', num: 1, nul: null, undef: undefined, arr: [1, 'a'], date: new Date(0), tj: { toJSON() { return 5; } }, bool: false, url: new URL('http://a/') })) {
    await T(`sql.json ${n}`, () => sql`select ${sql.json(v)}::jsonb as v`);
    await T(`sql.json ${n} bare`, () => sql`select ${sql.json(v)} as v`);
    await T(`sql.json ${n} text`, () => sql`select ${sql.json(v)}::text as v`);
  }
  for (const fn of ['camel', 'pascal', 'kebab', 'snake', 'toCamel', 'toPascal', 'toKebab', 'fromCamel', 'fromPascal', 'fromKebab']) {
    const f = SQL[fn];
    await T(`transform ${fn}`, () => typeof f === 'function' ? ['a_b', 'user_id', 'UserId', 'userId', 'user-id', '_a', 'a__b', 'A', '', 'x_1', 'URL', 'a_b_c_', 'é_x'].map(x => f(x)) : f === undefined ? 'none' : [Object.keys(f), Object.keys(f.column || {}).map(k => [k, ['a_b', 'userId'].map(x => f.column[k](x))])]);
  }
  for (const n of ['camel', 'pascal', 'kebab']) {
    const s2 = make({ max: 1, transform: SQL[n] });
    await t(`tr ${n}`, () => s2`select 1 as user_id, 2 as a_b_c, 3 as "Foo"`);
    await t(`tr ${n} ins`, () => s2`insert into u ${s2({ id: 60, name: 'x' })} returning id as my_id, "we""ird"`);
    await t(`tr ${n} ident`, () => s2`select ${s2('userId')} from (select 5 as user_id) x`);
    await t(`tr ${n} cols`, () => s2`select ${s2(['userId', 'user-id', 'UserId'])} from (select 5 as user_id) x`);
    await t(`tr ${n} unsafe`, () => s2.unsafe('select 1 as user_id; select 2 as b_c'));
    await t(`tr ${n} json`, () => s2`select '{"a_b":1}'::json as my_json`);
    await t(`tr ${n} del`, () => s2`delete from u where id = 60`);
    await s2.close();
  }
  const s3 = make({ max: 1, transform: { undefined: null, column: { from: x => { if (x === 'bad') throw new Error('tr'); return x.toUpperCase(); }, to: x => x.toLowerCase() } } });
  await t('tr own', () => s3`select 1 as abc, ${undefined}::int as d`);
  await t('tr own bad', () => s3`select 1 as bad`);
  await t('tr own bad again', () => s3`select 1 as bad`);
  await t('tr own bad param', () => s3`select ${1}::int as bad`);
  await t('tr own after', () => s3`select 1 as ok`);
  await t('tr own to', () => s3`insert into u ${s3({ ID: 70, NAME: 'q' })} returning id`);
  await s3.close();
  for (const [n, tr] of Object.entries({ undefinedStr: { undefined: 'x' }, columnFn: { column: x => x + '_' }, valueFn: { value: x => x }, rowFn: { row: x => x }, nul: null, num: 5, fromNum: { column: { from: 5 } }, fromRet: { column: { from: () => 5 } } })) {
    await t(`tr opt ${n}`, async () => { const s = make({ max: 1, transform: tr }); try { return await s`select 1 as a, ${undefined}::text as u`; } finally { await s.close(); } });
  }
  await sql.close();
})();
