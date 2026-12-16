'use strict';
/* Random queries in random company: SEED=1 ROUNDS=400 tests/postgres/withpg 16 node tests/postgres/random.js. The same seed asks the
 * same on both engines */
const { make, err, ser } = require('./lib.js');
const settle = p => p.then(v => ser(v), e => 'ERR ' + err(e));

let seed = Number(process.env.SEED || 1);
const random = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n);
const one = list => list[random(list.length)];
const int = () => one([0, 1, -1, 2147483647, -2147483648, random(1e6), -random(1e6)]);
const CHARACTERS = ['a', 'Z', '0', ' ', '"', '\\', ',', '{', '}', 'é', '漢', '😀', '\n', "'"];
const text = () => Array.from({ length: one([0, 1, 5, 12, 13, 14, 60, 4000]) }, () => one(CHARACTERS)).join('');
const number = () => one([() => int(), () => int() / 1000, () => Math.fround(int() / 7), () => 1e300, () => -0, () => NaN, () => Infinity])();
const date = () => new Date(one([0, -1, 951782400000, 253402300799999, -62135596800000, int() * 1000, int()]));
const list = make => () => Array.from({ length: random(5) }, () => random(6) === 0 ? null : make());
function value(depth) {
  const kind = random(depth > 2 ? 5 : 7);
  if (kind === 5) return Array.from({ length: random(4) }, () => value(depth + 1));
  if (kind === 6) return Object.fromEntries(Array.from({ length: random(4) }, (_, i) => [`k${i}${one(['', '"', ' '])}`, value(depth + 1)]));
  return [int, text, () => null, () => random(2) === 1, () => int() / 4][kind]();
}

/* a cast and what makes a value for it */
const TYPES = {
  int2: () => random(60000) - 30000,
  int4: int,
  int8: () => one([BigInt(int()) * 4294967296n, int(), String(int())]),
  float4: number,
  float8: number,
  numeric: () => one([`${int()}.${random(1e9)}`, 'NaN', int()]),
  text,
  varchar: text,
  'char(7)': () => 'ab',
  bool: () => random(2) === 1,
  bytea: () => Buffer.from(text()),
  json: () => ({ a: value(0) }),
  jsonb: () => ({ a: value(0) }),
  date,
  timestamp: date,
  timestamptz: date,
  uuid: () => '00000000-0000-4000-8000-' + String(random(1e9)).padStart(12, '0'),
  interval: () => `${int()} seconds`,
  inet: () => `10.0.${random(255)}.1`,
  'int4[]': list(int),
  'float8[]': list(number),
  'text[]': list(text),
  'bool[]': list(() => random(2) === 1),
  'timestamptz[]': list(date),
  'numeric[]': list(() => int() / 100),
  'jsonb[]': list(() => ({ a: value(1) })),
  'bytea[]': list(() => Buffer.from(text())),
};
const NAMES = ['a', 'b', 'a', '__proto__', 'x y', 'é"q', '0', '7', 'constructor', 'length'];
const UNPREPARED = ['select 1 as a; select 2 as b, 3 as c', 'select 1/0', 'selec', '', 'values (1), (2)', 'select 1 as a; select 1/0',
  'select null as a, 5 as a', 'select from generate_series(1, 3)'];

function query(sql) {
  const columns = Array.from({ length: one([0, 1, 1, 2, 3, 5, 9, 60]) }, (_, i) => {
    const type = one(Object.keys(TYPES));
    return { type, name: random(2) === 0 ? one(NAMES) : `c${i}`, value: random(8) === 0 ? null : TYPES[type]() };
  });
  const rows = one([0, 1, 1, 1, 2, 10, 80, 300]);
  const kind = random(12);
  let q;
  if (kind === 0) {
    q = sql.unsafe(one(UNPREPARED));
  } else {
    const names = columns.map(({ type, name }, i) => `$${i + 1}::${type} as "${name.replaceAll('"', '""')}"`);
    const where = kind === 1 ? ' g where 1 / (3 - g) >= 0' : '';
    q = sql.unsafe(`select ${names.join(', ')} from generate_series(1, ${rows})${where}`, columns.map(column => column.value));
  }
  const mode = random(8);
  if (mode === 0) return q.values();
  return mode === 1 ? q.raw() : q;
}

async function main() {
  for (const options of [{ max: 1 }, { max: 1, prepare: false }, { max: 1, bigint: true }, { max: 4 }]) {
    const sql = make(options);
    for (let round = 0; round < Number(process.env.ROUNDS || 400); round++) {
      const queries = Array.from({ length: one([1, 1, 2, 5, 20]) }, () => query(sql));
      const settled = queries.map(settle);
      /* what a cancelled query answers depends on when it is, but those around it are to answer as ever */
      const stopped = random(5) === 0 ? random(queries.length) : -1;
      if (stopped !== -1) queries[stopped].cancel();
      const results = await Promise.all(settled);
      results.forEach((result, i) => {
        console.log(`${JSON.stringify(options)} ${round} ${i} => ${i === stopped ? 'stopped' : result.replace(/\n/g, '\\n')}`);
      });
    }
    await sql.close();
  }
}
main();
