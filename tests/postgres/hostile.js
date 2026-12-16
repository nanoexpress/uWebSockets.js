'use strict';
/* Names and values as an attacker would give them: none may become a part of a query. Each line says what came back, and
 * `victim` has to be there with its one row at the end of every setting */
const { t, make, err, ser } = require('./lib.js');
const settle = p => p.then(v => ser(v).replace(/ sk=.*/, ''), e => 'ERR ' + err(e));

const PAYLOADS = [
  '"; drop table victim; --', 'a"; drop table victim; --', "'; drop table victim; --", "\\'; drop table victim; --", '\\"; drop table victim; --',
  'a" from victim; delete from victim; --', 'x"."y', 'x.y', 'x"".y', '"', '""', '\\', 'a\\', '\\"', '$1', '$$', '/*', '*/', '--', 'a\0b', '\0', '', ' ', 'a\nb',
  '\ud800', '\udc00"', 'a\ud800"; drop table victim; --', 'é"', '漢"; drop table victim; --', '¿"; drop table victim; --', 'ŕ\'; drop table victim; --',
  'ÿ\"; drop table victim; --', '＂; drop table victim; --', 'ʺ; drop table victim; --', '__proto__', 'constructor', 'toString', 'x'.repeat(63) + '"', 'x'.repeat(200),
  ');drop table victim;--', 'a) values (1); drop table victim; --', "E'\\'", '::int); drop table victim; --', '{"', '","', '{},NULL', '"}\'; drop table victim; --',
];
const SETTINGS = {
  plain: {}, 'conforming off': { standard_conforming_strings: 'off' }, 'conforming off, quote on': { standard_conforming_strings: 'off', backslash_quote: 'on', escape_string_warning: 'off' },
  LATIN1: { client_encoding: 'LATIN1' }, SJIS: { client_encoding: 'SJIS' }, BIG5: { client_encoding: 'BIG5' }, GBK: { client_encoding: 'GBK' }, GB18030: { client_encoding: 'GB18030' }, SQL_ASCII: { client_encoding: 'SQL_ASCII' },
};

let seed = 12345;
const random = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n);
const ALPHABET = ['"', "'", '\\', '.', '$', ';', '-', '/', '*', '\0', 'a', ' ', '\n', '\ud800', '\udfff', 'é', '¿', '漢', 'ŕ', '(', ')', '{', '}', ',', 'E', '%', ' ', '\x1a', '\x7f', '\x80', '\xff'];
const fuzz = () => Array.from({ length: 1 + random(12) }, () => ALPHABET[random(ALPHABET.length)]).join('');

(async () => {
  const admin = make({ max: 1 });
  for (const [what, connection] of Object.entries(SETTINGS)) {
    for (const prepare of [true, false]) {
      await admin.unsafe('drop table if exists victim; create table victim (victim_id int, victim_text text); insert into victim values (0)');
      const sql = make({ max: 1, prepare, connection });
      const payloads = [...PAYLOADS, ...Array.from({ length: 150 }, fuzz)];
      for (const [i, p] of payloads.entries()) {
        const cases = {
          identifier: () => sql`select 1 as ${sql(p)}`,
          table: () => sql`select * from ${sql(p)}`,
          'insert key': () => sql`insert into victim ${sql({ [p]: 1 })}`,
          'insert columns': () => sql`insert into victim ${sql({ victim_id: 1 }, p)}`,
          'update key': () => sql`update victim set ${sql({ [p]: 1 })} where victim_id = -1`,
          value: () => sql`select ${p}::text as v`,
          'value in a list': () => sql`select 1 from victim where victim_text in ${sql([p, p])}`,
          'array value': () => sql`select ${sql.array([p, p], 'text')} as v`,
          'plain array': () => sql`select ${[p]}::text[] as v`,
          'array type': () => sql`select ${sql.array([1], p)} as v`,
          json: () => sql`select ${{ [p]: p }}::jsonb as v`,
          notify: () => sql.notify(p, p),
          'transaction options': () => sql.begin(p, () => 1),
          savepoint: () => sql.begin(s => s.savepoint(p, () => 1)),
          distributed: () => sql.beginDistributed(p, () => { throw new Error('mine'); }),
          'commit distributed': () => sql.commitDistributed(p),
        };
        for (const [name, run] of Object.entries(cases)) await t(`${what} ${prepare} ${i} ${name}`, () => settle((async () => run())()));
      }
      await sql.close();
      const { length, 0: row } = await admin`select * from victim`;
      console.log(`${what} ${prepare}: victim ${length === 1 && row.victim_id === 0 ? 'is there' : 'WAS CHANGED'}`);
    }
  }
  await admin.close();
})();
