'use strict';
/* What there is to call: the names, kinds and lengths of SQL, sql, a client, a reservation, a transaction and a query */
const { SQL, t, make, ser, err } = require('./lib.js');
const { sql: standard } = typeof Bun !== 'undefined' ? Bun : require('../../src/sql/index.js');
const shape = value => {
  const own = Reflect.ownKeys(value).filter(key => typeof key === 'symbol' ? key !== Symbol.for('nodejs.util.inspect.custom') && key.description?.startsWith('Symbol.') : true);
  return own.map(key => {
    const { value: member, get, enumerable } = Object.getOwnPropertyDescriptor(value, key);
    return `${String(key)}:${get ? 'getter' : typeof member}${enumerable ? '' : ' hidden'}`;
  }).sort().join(' ');
};
const settle = p => p.then(v => ser(v), e => 'ERR ' + err(e));
(async () => {
  await t('SQL', () => shape(SQL));
  await t('SQL kinds', () => [typeof SQL, SQL.name, SQL.length, SQL.prototype.constructor === SQL, SQL.PostgresError.prototype instanceof SQL.SQLError, SQL.SQLError.prototype instanceof Error]);
  await t('sql', () => shape(standard));
  await t('sql kinds', () => [typeof standard, standard instanceof SQL, standard instanceof Function, standard.name, standard.length]);
  const sql = make({ max: 2 });
  await t('client', () => shape(sql));
  await t('client kinds', () => [sql instanceof SQL, sql instanceof Function, sql.name, sql.length, sql.constructor === SQL, sql.array === make().array]);
  const reserved = await sql.reserve();
  await t('reserved', () => shape(reserved));
  reserved.release();
  await sql.begin(async tx => {
    await t('transaction', () => shape(tx));
    await t('begin in it', async () => tx.begin(() => 1));
    await tx.savepoint(async point => { await t('savepoint', () => shape(point)); });
  });
  await sql.beginDistributed('surface', async tx => { await t('distributed', () => shape(tx)); });
  await sql.rollbackDistributed('surface');
  const query = sql`select 1 as x`;
  await t('query', () => { const { prototype } = query.constructor; return [...Object.getOwnPropertyNames(prototype)].sort().join(); });
  await t('query kinds', () => [query instanceof Promise, String(query), Object.prototype.toString.call(query), Object.keys(query)]);
  const result = await query;
  await t('result', () => [Object.keys(result), result.map(x => x).constructor.name, result.slice().constructor.name, result.filter(Boolean).constructor.name, JSON.stringify(result), Object.prototype.toString.call(result), Array.isArray(result)]);
  await t('new', () => [new SQL('postgres://a@b/c') instanceof SQL, SQL('postgres://a@b/c') instanceof SQL]);
  await t('subclass', () => { class Mine extends SQL {} return new Mine('postgres://a@b/c'); });
  await t('options', () => { const { options } = new SQL('postgres://us%20er:p%40ss@host:99/d%2Fb?sslmode=require&application_name=x', { max: 3, idleTimeout: 5 }); return options; });
  await t('standard', async () => {
    process.env.PGHOST = '127.0.0.1'; process.env.PGPORT = process.env.PGTEST_PORT; process.env.PGUSER = process.env.PGDATABASE = 'postgres';
    const r = [await settle(standard`select 1 as x`), standard.options.port, await settle(new standard(`postgres://postgres@127.0.0.1:${process.env.PGTEST_PORT}/postgres`)`select 2 as x`)];
    await standard.close();
    r.push(await settle(standard`select 3 as x`));
    return r;
  });
  await sql.close();
  process.exit();
})();
