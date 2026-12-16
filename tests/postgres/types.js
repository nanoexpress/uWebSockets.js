const { t, make } = require('./lib.js');
const T = {
  int2: ['1', '-32768', '32767'], int4: ['0', '2147483647', '-2147483648'], int8: ['1', '9223372036854775807', '-9223372036854775808', '9007199254740993'],
  float4: ['1.5', '0.1', 'NaN', 'Infinity', '-Infinity', '-0', '3.4e38', '1e-45'], float8: ['1.5', '0.1', 'NaN', 'Infinity', '-Infinity', '-0', '1.7976931348623157e308', '5e-324', '123456789.123456789'],
  numeric: ['0', '1.10', '-0.00001', '123456789012345678901234567890.123456789', 'NaN', 'Infinity', '-Infinity', '1e100', '10000', '0.0000', '1e-20'],
  'numeric(10,4)': ['1.5', '99999.9999'], money: ['1234.56', '-5'], bool: ['t', 'f'], text: ['', 'abc', 'é漢字😀', 'a"b\\c', ' '], varchar: ['x'], 'char(5)': ['ab'], '"char"': ['a', ''], name: ['nm'], bytea: ['', '\\x00ff10', '\\xdeadbeef', 'abc\\\\def'],
  json: ['{"a":1}', '[1,2]', 'null', '"s"', '1', '1.0', '12345678901234567890', '{"__proto__":{"x":1}}', '{"a":1,"a":2}', ' [ ] '], jsonb: ['{"b":1,"a":[1,null]}', 'null', '"s"', '12345678901234567890', 'true'], jsonpath: ['$.a'],
  uuid: ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'], date: ['1970-01-01', '1969-12-31', '2024-02-29', '0001-01-01', '0044-03-15 BC', 'infinity', '-infinity', '5874897-12-31', '4713-01-01 BC', '10000-01-01', '1582-10-10', '1900-02-28'],
  time: ['00:00', '23:59:59.999999', '24:00', '12:34:56.5'], timetz: ['12:34:56+05', '00:00:00.123456-03:30'],
  timestamp: ['1970-01-01', '1969-12-31 23:59:59.9999', '2024-03-31 02:30', '2024-01-01 12:34:56.789123', '2024-01-01 12:34:56.0005', 'infinity', '-infinity', '294276-12-31 23:59:59.999999', '4713-01-01 BC', '0044-03-15 12:00 BC', '1883-11-18 12:00', '0099-01-01', '1969-12-31 23:59:59.999999', '275760-09-13', '275760-09-13 00:00:00.001'],
  timestamptz: ['1970-01-01+00', '1969-12-31 23:59:59.9999+00', '2024-03-31 01:30+00', '2024-10-27 01:30+00', '2024-01-01 12:34:56.789123+05:30', 'infinity', '-infinity', '294276-12-31 23:59:59.999999+00', '0001-01-01+00', '0044-03-15 12:00+00 BC', '1883-11-18 12:00+00', '1800-06-01+00'],
  interval: ['1 day', '1 year 2 mons 3 days 04:05:06.789', '-1 day', '0', '1 week ago'], inet: ['10.0.0.1', '10.0.0.0/8', '::1', 'fe80::1/64'], cidr: ['10.0.0.0/8', '::/0'], macaddr: ['08:00:2b:01:02:03'], macaddr8: ['08:00:2b:01:02:03:04:05'],
  'bit(3)': ['101'], varbit: ['', '10101'], bit: ['1'], point: ['(1,2)', '(1.5,-2e10)'], line: ['{1,2,3}'], lseg: ['[(1,2),(3,4)]'], box: ['(1,2),(3,4)'], path: ['[(1,2),(3,4)]', '((1,2),(3,4))'], polygon: ['((1,2),(3,4))'], circle: ['<(1,2),3>'],
  tsvector: ["'a':1 'b':2"], tsquery: ['a & b'], xid: ['5'], cid: ['5'], oid: ['5', '4294967295'], tid: ['(1,2)'], xid8: ['5'], pg_lsn: ['16/B374D848'], regclass: ['pg_class'], regtype: ['int4'], regproc: ['now'], regrole: ['postgres'], aclitem: ['postgres=r/postgres'], int2vector: ['1 2'], oidvector: ['1 2'],
  int4range: ['[1,5)', 'empty', '(,)'], int8range: ['[1,5)'], numrange: ['[1.5,2.5]'], tsrange: ['[2020-01-01,2021-01-01)'], tstzrange: ['[2020-01-01+00,2021-01-01+00)'], daterange: ['[2020-01-01,2021-01-01)'], int4multirange: ['{[1,2),[5,9)}', '{}'], nummultirange: ['{[1,2)}'], tstzmultirange: ['{[2020-01-01+00,2021-01-01+00)}'],
  hstore: ['a=>1, b=>NULL'], citext: ['AbC'], mood: ['happy', "it's"], dom: ['5'], domt: ['x'], domd: ['2020-01-01'], comp: ['(1,"a b")', '(,)'], domarr: ['{1,2}'], mood_dom: ['sad'], range_c: ['[a,b]'],
};
const A = {
  int2: ['{1,2}', '{}', '{NULL,1}'], int4: ['{1,2}', '{}', '{NULL,1}', '{{1,2},{3,4}}', '[2:3]={1,2}', '{{{1}},{{2}}}', '{-2147483648,2147483647}'], int8: ['{1,9223372036854775807}', '{NULL}', '{{1},{2}}'], float4: ['{1.5,NaN,Infinity,-Infinity,0.1}', '{{1},{2}}'], float8: ['{1.5,NaN,-0}', '{}'], numeric: ['{1.10,NaN,NULL}'],
  bool: ['{t,f,NULL}', '{{t},{f}}'], text: ['{a,"b c","d\\"e","f\\\\g",NULL,"NULL","",é}', '{}', '{{a,b},{c,d}}', '{"{}",",",";","}"}'], varchar: ['{a}'], 'char(3)': ['{a}'], '"char"': ['{a}'], name: ['{a}'], bytea: ['{"\\\\x00ff","\\\\x",NULL}', '{{"\\\\x01"}}'], json: ['{"{\\"a\\":1}",null,"null","[1,2]","\\"s\\""}'], jsonb: ['{"{\\"a\\":[1,\\"x\\"]}",null,"null"}', '{}'],
  uuid: ['{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11,NULL}'], date: ['{2024-01-01,infinity,-infinity,NULL,"0044-03-15 BC"}'], timestamp: ['{"2024-01-01 12:34:56.789",infinity,NULL,"1969-12-31 23:59:59.9999"}'], timestamptz: ['{"2024-01-01 12:34:56.789+05",-infinity,NULL}'], time: ['{12:34}'], timetz: ['{12:34+05}'], interval: ['{"1 day",NULL}'],
  inet: ['{10.0.0.1}'], cidr: ['{10.0.0.0/8}'], macaddr: ['{08:00:2b:01:02:03}'], point: ['{"(1,2)"}'], box: ['{(1,2),(3,4);(5,6),(7,8)}', '{}'], circle: ['{"<(1,2),3>"}'], money: ['{1.5}'], bit: ['{1}'], varbit: ['{101}'], int4range: ['{"[1,5)",empty}'], mood: ['{happy,NULL}'], comp: ['{"(1,\\"a b\\")",NULL}'], citext: ['{a}'], hstore: ['{"a=>1"}'], oid: ['{5}'], xid: ['{5}'], regclass: ['{pg_class}'], tsvector: ['{a}'], dom: ['{5}'], jsonpath: ['{$.a}'], tid: ['{"(1,2)"}'], xid8: ['{5}'], polygon: ['{"((1,2),(3,4))"}'], line: ['{"{1,2,3}"}'],
};
(async () => {
  const tz = process.env.DTZ || 'UTC';
  const setup = make({ max: 1 });
  await setup.unsafe(`create extension if not exists hstore; create extension if not exists citext;
   do $$ begin if not exists (select from pg_type where typname='mood') then create type mood as enum ('happy','sad','it''s'); create domain dom as int; create domain domt as text; create domain domd as date; create domain mood_dom as mood; create type comp as (a int, b text); create domain domarr as int[]; create type range_c as range (subtype = text); end if; end $$`);
  await setup.close();
  const variants = { std: {}, big: { bigint: true }, unn: { prepare: false } };
  for (const [vn, o] of Object.entries(variants)) {
    const sql = make({ max: 1, ...o, connection: { TimeZone: tz } });
    for (const [type, vals] of Object.entries(T)) for (const v of vals) {
      const lit = `'${v.replace(/'/g, "''")}'::${type}`;
      const text = `select ${lit} as v, null::${type} as n`, q = `select $1::int as p, ${lit} as v`;
      await t(`${vn} ${type} ${v} simple`, () => sql.unsafe(text));
      await t(`${vn} ${type} ${v} prep`, () => sql.unsafe(q, [1]));
      await t(`${vn} ${type} ${v} prep2`, () => sql.unsafe(q, [2]));
      await t(`${vn} ${type} ${v} values`, () => sql.unsafe(q, [2]).values());
      await t(`${vn} ${type} ${v} raw`, () => sql.unsafe(q, [2]).raw());
      await t(`${vn} ${type} ${v} rawsimple`, () => sql.unsafe(text).raw());
    }
    for (const [type, vals] of Object.entries(A)) for (const v of vals) {
      const lit = `'${v.replace(/'/g, "''")}'::${type}[]`;
      await t(`${vn} ${type}[] ${v} simple`, () => sql.unsafe(`select ${lit} as v`));
      await t(`${vn} ${type}[] ${v} prep`, () => sql.unsafe(`select $1::int as p, ${lit} as v`, [1]));
      await t(`${vn} ${type}[] ${v} prep2`, () => sql.unsafe(`select $1::int as p, ${lit} as v`, [1]));
      await t(`${vn} ${type}[] ${v} raw`, () => sql.unsafe(`select $1::int as p, ${lit} as v`, [1]).raw());
    }
    await t(`${vn} record`, () => sql`select row(1,'a',null) as r, array[row(1,2)] as ra, (select array_agg(x) from generate_series(1,3) x) as s`);
    await t(`${vn} void`, () => sql`select pg_sleep(0) as v, pg_sleep(0)::text`);
    await t(`${vn} unk`, () => sql`select 'abc', null, ${null}::text`);
    await t(`${vn} cols`, () => sql`select relname, relnamespace, 1 as x from pg_class limit 1`);
    await t(`${vn} nocols`, () => sql`select from generate_series(1,3)`);
    await sql.close();
  }
})();
