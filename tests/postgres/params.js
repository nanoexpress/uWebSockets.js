const { t, make, SQL, ser } = require('./lib.js');
const V = {
  zero: 0, one: 1, neg: -1, nz: -0, half: 1.5, big: 2147483648, safe: 9007199254740991, unsafeInt: 9007199254740992, nan: NaN, inf: Infinity, ninf: -Infinity, tiny: 5e-324, huge: 1e300,
  bi: 1n, bi64: 9223372036854775807n, bibig: 123456789012345678901234567890n, bineg: -5n,
  t: true, f: false, nul: null, undef: undefined, empty: '', str: 'abc', num: '42', numf: '1.5', uni: 'é漢😀', quote: `a'b"c\\d`, nl: 'a\nb\0'.slice(0, 3), lone: 'a\ud800b', json: '{"a":1}', bool: 'true', datestr: '2024-01-02', hex: '\\x00ff', arrstr: '{1,2}',
  date: new Date(Date.UTC(2024, 2, 31, 1, 30, 0, 123)), dold: new Date(-1), dneg: new Date(-62198755200000), dbad: new Date(NaN), dfar: new Date(8.64e15),
  buf: Buffer.from([0, 255, 39]), u8: new Uint8Array([1, 2]), u8e: new Uint8Array(0), ab: new Uint8Array([1, 2]).buffer, dv: new DataView(new ArrayBuffer(2)), f64: new Float64Array([1.5]), i32: new Int32Array([1, 2]), i16: new Int16Array([1, 2]), bi64a: new BigInt64Array([1n]), sab: new SharedArrayBuffer(2), sub: Buffer.from('abcdef').subarray(2, 4),
  arr: [1, 2], arre: [], arrs: ['a', 'b"c', 'd\\e', null, undefined, '', 'NULL'], arrm: [1, 'a', true, null], arrn: [[1, 2], [3, 4]], arro: [{ a: 1 }, { b: [1] }], arrd: [new Date(0)], arrb: [Buffer.from([1])], arrbi: [1n, 2n], sparse: [1, , 3], arrtf: [true, false],
  obj: { a: 1 }, obje: {}, objn: { a: { b: [1, null, undefined, 'x'] }, u: undefined }, objt: { toString() { return 'TS'; } }, objj: { toJSON() { return { j: 1 }; } }, objnull: Object.create(null), cls: new (class A { constructor() { this.x = 1; } })(), err: new Error('boo'),
  sobj: new String('so'), nobj: new Number(1), bobj: new Boolean(true), sym: Symbol('x'), fn() { return 1; }, map: new Map([[1, 2]]), set: new Set([1]), re: /a/g, prom: Promise.resolve(1), prox: new Proxy({ a: 1 }, {}), proxarr: new Proxy([1, 2], {}), wm: new WeakMap(), url: new URL('http://a/b'),
  long: 'x'.repeat(70000), thr: { toString() { throw new Error('ts'); } }, thrj: { toJSON() { throw new RangeError('tj'); } }, circ: (() => { const o = {}; o.o = o; return o; })(), bij: { a: 1n }, tjundef: { toJSON() { return undefined; } }, bigarr: Array.from({ length: 300 }, (_, i) => i),
};
const TY = ['int2', 'int4', 'int8', 'float4', 'float8', 'numeric', 'text', 'varchar', 'bool', 'bytea', 'json', 'jsonb', 'date', 'timestamp', 'timestamptz', 'time', 'uuid', 'int4[]', 'text[]', 'int8[]', 'float8[]', 'bool[]', 'jsonb[]', 'timestamptz[]', 'bytea[]', 'box[]', 'oid', 'interval', 'inet', '"char"', 'char(3)', 'name', 'xml', 'money', 'bit(3)', 'int4range'];
(async () => {
  for (const [vn, o] of Object.entries({ std: {}, unn: { prepare: false }, big: { bigint: true } })) {
    const sql = make({ max: 1, ...o });
    for (const [n, v] of Object.entries(V)) {
      await t(`${vn} ${n} bare`, () => sql`select ${v} as v`);
      await t(`${vn} ${n} typeof`, () => sql`select pg_typeof(${v}) as v`);
      if (vn === 'big') continue;
      for (const ty of TY) {
        await t(`${vn} ${n}::${ty}`, () => sql.unsafe(`select $1::${ty} as v`, [v]));
        if (vn === 'std') await t(`${vn} ${n}::${ty} text`, () => sql.unsafe(`select ($1::${ty})::text as v`, [v]));
        if (vn === 'unn') await t(`${vn} ${n}::${ty} mixed`, () => sql.unsafe(`select $1::${ty} as v, $2::int[] as a, $3::json as j`, [v, [1], 'str']));
      }
      await t(`${vn} ${n} add`, () => sql`select ${v} + 1 as v`);
      await t(`${vn} ${n} coalesce`, () => sql`select coalesce(${v}, 7) as v`);
      await t(`${vn} ${n} any`, () => sql`select 1 = any(${v}) as v`);
    }
    await t(`${vn} same text other types`, async () => [await sql`select ${1} as v`, await sql`select ${'a'} as v`, await sql`select ${null} as v`, await sql`select ${1.5} as v`, await sql`select ${1} as v`, await sql`select ${null} as v`]);
    await t(`${vn} paramcount less`, () => sql.unsafe('select $1::int, $2::int', [1]));
    await t(`${vn} paramcount more`, () => sql.unsafe('select $1::int', [1, 2]));
    await t(`${vn} paramcount none`, () => sql.unsafe('select $1::int', []));
    await t(`${vn} after`, () => sql`select 1 as v`);
    await t(`${vn} many`, () => sql.unsafe(`select ${Array.from({ length: 1000 }, (_, i) => `$${i + 1}::int as a${i}`)}`, Array.from({ length: 1000 }, (_, i) => i)));
    await t(`${vn} 65535`, async () => (await sql.unsafe(`select count(*) from (values ${Array.from({ length: 65535 }, (_, i) => `($${i + 1}::int)`)}) x`, Array.from({ length: 65535 }, (_, i) => i)))[0]);
    await t(`${vn} 65536`, async () => (await sql.unsafe(`select count(*) from (values ${Array.from({ length: 65536 }, (_, i) => `($${i + 1}::int)`)}) x`, Array.from({ length: 65536 }, (_, i) => i)))[0]);
    await t(`${vn} null byte`, () => sql`select ${'a\0b'}::text as v`);
    await t(`${vn} null byte text`, () => sql.unsafe("select 'a\0b' as v"));
    await t(`${vn} null byte text p`, () => sql.unsafe("select 'a\0b' as v, $1::int", [1]));
    await t(`${vn} after2`, () => sql`select 1 as v`);
    await t(`${vn} mutated`, async () => { const a = [1, 2]; const q = sql.unsafe('select $1::int as a, $2::int as b', a); a[0] = 9; a.push(5); return q; });
    await t(`${vn} toString runs a query`, async () => { let q; const r = await sql`select ${{ toString() { q = sql`select 2 as x`.execute(); return 'a'; } }}::text as v`; return [r, await q]; });
    await t(`${vn} toString cancels`, async () => { const q = sql`select ${{ toString() { q.cancel(); return 'a'; } }}::text as v`; return q; });
    await sql.close();
  }
})();
