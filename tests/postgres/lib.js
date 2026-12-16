'use strict';
const isBun = typeof Bun !== 'undefined';
const SQL = isBun ? Bun.SQL : require(process.env.SQLMOD || '../../src/sql/index.js').SQL;
function ser(v, depth = 0) {
  if (v === null || v === undefined) return String(v);
  switch (typeof v) {
    case 'string': return v.length > 300 ? `str(${v.length})${JSON.stringify(v.slice(0, 50))}` : JSON.stringify(v);
    case 'number': return Object.is(v, -0) ? '-0' : String(v);
    case 'bigint': return v + 'n';
    case 'boolean': return String(v);
    case 'symbol': return v.toString();
    case 'function': return 'fn:' + (v.prototype && v.name);
  }
  if (depth > 6) return '...';
  if (v instanceof Date) return 'Date(' + (isNaN(v) ? 'Invalid' : v.toISOString()) + ')';
  if (Buffer.isBuffer(v)) return `Buffer<${v.length > 64 ? v.length + ':' + v.toString('hex', 0, 20) : v.toString('hex')}>`;
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}<${[...v].slice(0, 30).map(x => ser(x))}>`;
  if (v instanceof Error) return err(v, depth);
  if (Array.isArray(v)) {
    const name = v.constructor && v.constructor.name;
    const own = Object.keys(v).filter(k => !/^\d+$/.test(k)).map(k => `${k}=${ser(v[k], depth + 1)}`);
    const extra = name !== 'Array' && 'statement' in v ? ` columns=${ser(v.columns, depth + 1)} types=${ser(v.statement && v.statement.types, depth + 1)} text=${ser(v.statement && v.statement.string)} sk=${ser(v.statement && Object.keys(v.statement))}` : '';
    return `${name === 'Array' ? '' : name}[${v.slice ? Array.from(v, x => ser(x, depth + 1)).join(', ') : ''}${own.length ? ' | ' + own.join(' ') : ''}${extra}]`;
  }
  const proto = Object.getPrototypeOf(v);
  const name = proto === Object.prototype ? '' : proto === null ? 'null:' : (proto.constructor && proto.constructor.name) + ':';
  return `${name}{${Reflect.ownKeys(v).map(k => `${String(k)}: ${ser(v[k], depth + 1)}`).join(', ')}}`;
}
function err(e, depth = 0) {
  if (e === null || typeof e !== 'object') return 'thrown ' + ser(e, depth);
  const skip = new Set(['stack', 'sourceURL', 'originalLine', 'originalColumn', 'message', 'name', 'code']);
  const isPg = e.name === 'PostgresError';
  const keys = Reflect.ownKeys(e).filter(k => !skip.has(k));
  const body = keys.filter(k => isPg || !['line', 'column'].includes(k)).sort().map(k => `${String(k)}=${ser(e[k], depth + 1)}`).join(' ');
  return `${e.constructor && e.constructor.name}/${e.name}(${e.message}) code=${ser(e.code)} ${body}`;
}
const only = process.env.ONLY;
async function t(name, fn, ms = 5000) {
  if (only && !name.startsWith(only)) return;
  let timer, out;
  try {
    const r = await Promise.race([(async () => ({ v: await fn() }))(), new Promise(r => { timer = setTimeout(r, ms, null); })]);
    out = r === null ? 'TIMEOUT' : ser(r.v);
  } catch (e) { out = 'ERR ' + err(e); }
  clearTimeout(timer);
  console.log(name + ' => ' + out.replace(/\n/g, '\\n').replace(/table: 1[6-9]\d{3}\b/g, 'table: T'));
}
process.on('unhandledRejection', e => console.log('UNHANDLED', err(e)));
process.on('uncaughtException', e => console.log('UNCAUGHT', err(e)));
const port = process.env.PGTEST_PORT;
const make = (o = {}) => new SQL({ hostname: '127.0.0.1', port, username: 'postgres', database: 'postgres', ...o });
const sleep = ms => new Promise(r => setTimeout(r, ms));
module.exports = { SQL, ser, err, t, make, sleep, isBun, port };
