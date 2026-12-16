const { t, make, SQL, ser, err, sleep, isBun } = require('./lib.js');
const { spawn, execFileSync } = require('child_process');
const net = require('net');
const settle = p => p.then(v => ser(v), e => 'ERR ' + err(e));
const brief = p => p.then(v => 'ok:' + (v && v.length), e => 'ERR ' + e.code + ' ' + e.message);
const PX = 54411;
const px = (app, o = {}) => make({ port: PX, max: 1, ...o, connection: { application_name: app, ...o.connection } });
const round = (ms, q = 50) => Math.round(ms / q) * q;
const timed = async (p, q) => { const a = performance.now(); const r = await p; return [r, round(performance.now() - a, q)]; };
const events = [];
const ev = name => ({ onconnect(e) { events.push([name, 'connect', this && this.adapter, e === null ? null : err(e)]); }, onclose(e) { events.push([name, 'close', this && this.adapter, e === null ? null : err(e)]); } });
const take = () => events.splice(0);
(async () => {
  const proxy = spawn('node', [__dirname + '/proxy.js', String(PX)], { stdio: 'inherit' });
  await sleep(300);
  const ctl = make({ max: 1 });
  // --- cancel
  for (const max of [1, 2]) {
    const sql = make({ max });
    await sql`select 1`;
    await t(`cancel ${max} running`, async () => { const q = sql`select pg_sleep(5), ${1}::int`; const s = settle(q); await sleep(60); const r = q.cancel(); return [r === q, q.cancelled, q.active, ...(await timed(s)), q.active]; });
    await t(`cancel ${max} running simple`, async () => { const q = sql`select pg_sleep(5)`.simple(); const s = settle(q); await sleep(60); q.cancel(); return timed(s); });
    await t(`cancel ${max} before start`, async () => { const q = sql`select 1`; q.cancel(); return [q.cancelled, await settle(q)]; });
    await t(`cancel ${max} same tick`, async () => { const q = sql`select 1`; const s = settle(q); q.cancel(); return s; });
    await t(`cancel ${max} after`, async () => { const q = sql`select 1 as x`; await q; q.cancel(); return [q.cancelled, await settle(q)]; });
    await t(`cancel ${max} queued`, async () => { const a = settle(sql`select pg_sleep(0.1), 'a' as x`); const b = sql`select pg_sleep(0.1), 'b' as x`, c = sql`select pg_sleep(0.1), 'c' as x`; const bs = settle(b), cs = settle(c); await sleep(20); b.cancel(); c.cancel(); return [await timed(Promise.all([bs, cs]), 100), await a]; });
    await t(`cancel ${max} middle written`, async () => { const mk = () => sql`select pg_sleep(0.08), ${'z'}::text as x`; await mk(); const qs = [mk(), mk(), mk(), mk()]; const ss = qs.map(settle); await sleep(20); qs[1].cancel(); return Promise.all(ss); });
    await t(`cancel ${max} head of pipeline`, async () => { const mk = () => sql`select pg_sleep(0.08), ${'z'}::text as x`; const qs = [mk(), mk(), mk(), mk()]; const ss = qs.map(settle); await sleep(20); qs[0].cancel(); return Promise.all(ss); });
    await t(`cancel ${max} all`, async () => { const mk = () => sql`select pg_sleep(2), ${'z'}::text as x`; const qs = [mk(), mk(), mk(), mk()]; const ss = qs.map(settle); await sleep(50); qs.forEach(q => q.cancel()); return timed(Promise.all(ss), 500); });
    await t(`cancel ${max} then works`, () => sql`select 1 as x`);
    await t(`cancel ${max} in tx`, () => sql.begin(async s => { const q = s`select pg_sleep(3)`; const r = settle(q); await sleep(40); q.cancel(); return [await r, await settle(s`select 1`)]; }));
    await t(`cancel ${max} insert order`, async () => { await sql`create temp table if not exists ct(a int)`; const qs = Array.from({ length: 6 }, (_, i) => sql`select ${i}::int as i`); const ss = qs.map(settle); qs[2].cancel(); qs[4].cancel(); return Promise.all(ss); });
    await t(`cancel ${max} execute`, async () => { const q = sql`select pg_sleep(3)`.execute(); await sleep(30); q.cancel(); await sleep(50); return settle(q); });
    await sql.close();
  }
  await t('cancel not delivered', async () => { const sql = px('hang:100000'); await sql`select 1`; const q = sql`select pg_sleep(0.3), 1 as x`; const s = settle(q); await sleep(30); q.cancel(); const r = await timed(s, 100); await sql.close({ timeout: 1 }); return r; });
  // --- cannot connect
  const free = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
  await t('refused', async () => { const sql = make({ port: free, max: 2, ...ev('r') }); const r = await Promise.all([settle(sql`select 1`), settle(sql`select 2`), settle(sql.connect()), settle(sql.begin(() => 1)), settle(sql.reserve())]); await sleep(10); return [r, take(), await settle(sql`select 3`), await sql.close(), take()]; });
  await t('bad host', async () => { const sql = make({ hostname: 'nope.invalid', max: 1 }); const r = await settle(sql`select 1`); await sql.close(); return r; }, 15000);
  await t('drop in login', async () => { const sql = px('drop', { connectionTimeout: 0.3, ...ev('d') }); const r = await timed(settle(sql`select 1`), 200); await sql.close(); return [r, take()]; });
  await t('drop in login, then there', async () => { const sql = make({ port: PX, max: 1, connection: { application_name: 'drop' } }); const p = settle(sql`select 1`); await sleep(50); await sql.close({ timeout: 0 }); return p; });
  await t('mute', async () => { const sql = px('mute', { connectionTimeout: 0.2, ...ev('m') }); const r = await timed(Promise.all([settle(sql`select 1`), settle(sql`select 1`)]), 100); await sql.close(); return [r, take()]; });
  await t('mute 1.5', async () => { const sql = px('mute', { connectionTimeout: 1.5 }); const r = await timed(settle(sql`select 1`), 500); await sql.close(); return r; });
  await t('mute close', async () => { const sql = px('mute'); const r = settle(sql`select 1`); await sleep(20); await sql.close({ timeout: 0 }); return r; });
  await t('mute close timeout', async () => { const sql = px('mute'); const r = settle(sql`select 1`); await sleep(20); const c = await timed(sql.close({ timeout: 0.1 })); return [await r, c]; });
  for (const hex of ['48545450', '5200000008', '4e', '5300000000', '520000000400', '5200000008000000ff', '5200000008000000ffaa', '5200000008000000025200', '5a0000000549', '45000000085346415400', '520000000800000007', '520000000800000009', '52000000080000000800', '4400000004', '5a00000005495a0000000549', '52000000080000000', '520000000c0000000a41000000', '52000000080000000c', '52000000080000000b', '4b0000000c0000000100000002', '4b000000080000'])
    await t(`say ${hex}`, async () => { const sql = px('say:' + hex, { connectionTimeout: 0.15 }); const r = await settle(sql`select 1`); await sql.close(); return r; });
  await t('no such db', async () => { const sql = make({ database: 'nope', ...ev('n') }); const r = [await settle(sql`select 1`), await settle(sql.connect())]; await sql.close(); return [r, take()]; });
  await t('bad param', async () => { const sql = make({ connection: { nope: '1' } }); const r = await settle(sql`select 1`); await sql.close(); return r; });
  await t('params', async () => { const sql = make({ max: 1, connection: { application_name: "a'b \\ c", search_path: 'pg_temp', statement_timeout: 5000, 'TimeZone': 'Asia/Tokyo' } }); const r = await sql`select current_setting('application_name') as a, current_setting('search_path') as s, current_setting('statement_timeout') as t, current_setting('TimeZone') as z, current_setting('DateStyle') as d, current_setting('client_encoding') as e`; await sql.close(); return r; });
  // --- events, idle, lifetime
  await t('events', async () => { const sql = make({ max: 2, ...ev('e') }); await Promise.all([sql`select pg_sleep(0.02)`, sql`select pg_sleep(0.02)`]); const a = take(); await sql.close(); return [a, take()]; });
  await t('events throw', async () => { const sql = make({ max: 1, onconnect() { throw new Error('oc'); }, onclose() { throw new Error('ocl'); } }); const r = await settle(sql`select 1 as x`); await sql.close(); await sleep(10); return r; });
  await t('idle', async () => { const sql = make({ max: 2, idleTimeout: 0.15, ...ev('i') }); const [{ p }] = await sql`select pg_backend_pid() as p`; await sleep(60); await sql`select 1`; await sleep(100); const still = take(); await sleep(300); const gone = take(); const [{ p: p2 }] = await sql`select pg_backend_pid() as p`; await sql.close(); return [still, gone.map(x => x.slice(0, 2)), gone[0] && gone[0][3], p === p2]; });
  await t('idle not while busy', async () => { const sql = make({ max: 1, idleTimeout: 0.1 }); const r = await settle(sql`select pg_sleep(0.4), 1 as x`); await sql.close(); return r; });
  await t('idle not while reserved', async () => { const sql = make({ max: 1, idleTimeout: 0.1 }); const c = await sql.reserve(); await sleep(300); const r = await settle(c`select 1 as x`); c.release(); await sql.close(); return r; });
  await t('lifetime', async () => { const sql = make({ max: 1, maxLifetime: 0.2, ...ev('l') }); const a = (await sql`select pg_backend_pid() as p`)[0].p; await sleep(400); const e = take(); const b = (await sql`select pg_backend_pid() as p`)[0].p; await sql.close(); return [a === b, e]; });
  await t('lifetime busy', async () => { const sql = make({ max: 1, maxLifetime: 0.1, ...ev('l') }); const r = await settle(sql`select pg_sleep(0.3), 1 as x`); await sleep(30); const e = take(); const r2 = await settle(sql`select 2 as x`); await sql.close(); return [r, e, r2]; });
  await t('lifetime reserved', async () => { const sql = make({ max: 1, maxLifetime: 0.1, ...ev('l') }); const c = await sql.reserve(); await sleep(250); const r = await settle(c`select 1 as x`); const e = take(); c.release(); await sleep(20); const e2 = take(); await sql.close(); return [r, e, e2]; });
  await t('connect', async () => { const sql = make({ max: 1 }); const r = [await sql.connect() === sql, await sql.connect() === sql]; await sql.close(); return r; });
  await t('close timeout while running', async () => { const sql = make({ max: 2 }); const p = [1, 2, 3].map(() => settle(sql`select pg_sleep(2)`)); await sleep(60); const c = await timed(sql.close({ timeout: 0.1 })); return [c, await Promise.all(p)]; });
  await t('close waits', async () => { const sql = make({ max: 2 }); const p = [1, 2, 3].map(i => settle(sql`select pg_sleep(0.1), ${i}::int as i`)); const c = await timed(sql.close(), 100); return [c, await Promise.all(p)]; });
  await t('close unused', async () => { const sql = make(); return [await sql.close(), await settle(sql`select 1`)]; });
  await t('close bad', async () => { const sql = make(); const r = []; for (const x of [-1, 'a', 2 ** 32, NaN, Infinity, null, '1', {}]) r.push(await settle(sql.close({ timeout: x }))); return r; });
  await t('flush', async () => { const sql = make({ max: 1 }); await sql`select 1`; const p = settle(sql`select 1 as x`); const f = sql.flush(); const r = [f, await p]; await sql.close(); return r; });
  await t('order in a tick', async () => { const sql = make({ max: 1 }); const out = []; await Promise.all(Array.from({ length: 50 }, (_, i) => sql`select ${i}::int as i`.then(r => out.push(r[0].i)))); await sql.close(); return out; });
  await t('order in a tick mixed', async () => { const sql = make({ max: 1 }); const out = []; const mk = [i => sql`select ${i}::int as i`, i => sql`select ${i}::int as i, 'a'`, i => sql.unsafe(`select ${i} as i`), i => sql`select ${String(i)}::int as i`, i => sql`select 1/0`, i => sql.unsafe(`select ${i} as i`, []), i => sql`select ${i}::int as i`.simple()]; await Promise.all(Array.from({ length: 70 }, (_, i) => mk[(i * 5 + (i >> 3)) % 7](i).then(r => out.push(r[0].i), e => out.push(e.errno || e.message)))); await sql.close(); return out; });
  // --- server goes away
  const kill = async sql => { const [{ p }] = await sql`select pg_backend_pid() as p`; return async () => { await ctl`select pg_terminate_backend(${p}::int)`; }; };
  await t('terminated idle', async () => { const sql = make({ max: 1, ...ev('t') }); const k = await kill(sql); take(); await k(); await sleep(40); const e = take(); const r = await settle(sql`select 1 as x`); await sql.close(); return [e, r]; });
  await t('terminated running', async () => { const sql = make({ max: 1 }); const k = await kill(sql); const p = [settle(sql`select pg_sleep(3)`), settle(sql`select 1 as x`), settle(sql`select 2 as x`)]; await sleep(30); await k(); const r = await Promise.all(p); await sql.close(); return r; });
  await t('terminated pipeline', async () => { const sql = make({ max: 1 }); await sql`select pg_sleep(${0}::float8), 1 as x`; const k = await kill(sql); const p = [1, 2, 3].map(() => settle(sql`select pg_sleep(${0.5}::float8), 1 as x`)); await sleep(30); await k(); const r = await Promise.all(p); const a = await settle(sql`select 5 as x`); await sql.close(); return [r, a]; });
  // --- prepared statements
  await t('discard all', async () => { const sql = make({ max: 1 }); const q = () => sql`select ${1}::int as x`; const r = [await settle(q())]; await sql`discard all`; r.push(await settle(q()), await settle(q())); await sql.close(); return r; });
  await t('discard all pipelined', async () => { const sql = make({ max: 1 }); const q = () => sql`select ${1}::int as x`; await q(); await sql`discard all`; const r = await Promise.all([settle(q()), settle(q()), settle(q())]); r.push(await settle(q())); await sql.close(); return r; });
  await t('discard all in tx', async () => { const sql = make({ max: 1 }); const r = await settle(sql.begin(async s => { const q = () => s`select ${1}::int as x`; await q(); await s`deallocate all`; return [await settle(q()), await settle(q())]; })); const a = await settle(sql`select ${1}::int as x`); await sql.close(); return [r, a]; });
  await t('schema change', async () => { const sql = make({ max: 1 }); await sql.unsafe('drop table if exists sc; create table sc (a int); insert into sc values (1)'); const q = () => sql`select * from sc where a > ${0}`; const r = [await settle(q()), await settle(q())]; await sql`alter table sc add b text default 'n'`; r.push(await settle(q()), await settle(q())); await sql`alter table sc alter a type text`; r.push(await settle(q()), await settle(q())); await sql`drop table sc`; r.push(await settle(q())); await sql.close(); return r; });
  await t('schema change pipelined', async () => { const sql = make({ max: 1 }); await sql.unsafe('drop table if exists sc; create table sc (a int); insert into sc values (1)'); const q = () => sql`select * from sc where a > ${0}`; await q(); await sql`alter table sc add b text default 'n'`; const r = await Promise.all([settle(q()), settle(q())]); r.push(await settle(q())); await sql.close(); return r; });
  await t('schema change in tx', async () => { const sql = make({ max: 1 }); await sql.unsafe('drop table if exists sc; create table sc (a int); insert into sc values (1)'); const q = s => s`select * from sc where a > ${0}`; await q(sql); const r = await settle(sql.begin(async s => { await s`alter table sc add b text default 'n'`; return [await settle(q(s)), await settle(s`select 1`)]; })); await sql.close(); return r; });
  await t('refused statement again', async () => { const sql = make({ max: 1 }); const q = () => sql`select * from later where a = ${1}`; const r = [await settle(q()), ...await Promise.all([settle(q()), settle(q())])]; await sql`create table later (a int)`; r.push(await settle(q())); await sql`drop table later`; await sql.close(); return r; });
  await t('many statements', async () => { const sql = make({ max: 1 }); for (let i = 0; i < 1100; i++) await sql.unsafe(`select $1::int as x${i}`, [i]); const r = await sql`select count(*)::int as n from pg_prepared_statements`; const a = await settle(sql.unsafe('select $1::int as x0', [5])); await sql.close(); return [r[0], a]; }, 20000);
  await t('prepare false leaves none', async () => { const sql = make({ max: 1, prepare: false }); for (let i = 0; i < 5; i++) await sql`select ${i}::int as x`; const r = await sql`select name from pg_prepared_statements`; await sql.close(); return r; });
  await t('names', async () => { const sql = make({ max: 1 }); await sql`select ${1}::int as x`; await sql`select ${'a'} as x`; const r = await sql`select name, statement, parameter_types::text from pg_prepared_statements order by name`; await sql.close(); return r; });
  // --- listen
  await t('listen', async () => { const sql = make({ max: 2 }); const got = []; const s = await sql.listen('ch1', p => got.push(p), () => got.push('on')); const s2 = await sql.listen('ch1', p => got.push('2:' + p)); await sql.notify('ch1', 'a'); await sql.notify('ch1'); await sql`select pg_notify('ch1', 'é"x')`; await sql.begin(async q => { await q.notify('ch1', 'tx'); }); await sleep(50); const u = await s.unlisten(); await sql.notify('ch1', 'b'); await sleep(50); await s2.unlisten(); await s2.unlisten(); await sql.notify('ch1', 'c'); await sleep(50); const n = (await ctl`select count(*)::int as n from pg_stat_activity where query like 'LISTEN%' or query like 'UNLISTEN%'`)[0]; await sql.close(); return [got, u, ser(s.channel), Object.keys(s), s.constructor.name, n]; });
  await t('listen names', async () => { const sql = make(); const got = []; for (const c of ['We"ird', 'a b', 'é', "q'x", 'UPPER', 'x'.repeat(63)]) { const s = await sql.listen(c, p => got.push(p)); await sql.notify(c, c); await sleep(15); await s[Symbol.asyncDispose](); } await sql.close(); return got; });
  await t('listen reconnect', async () => { const sql = make({ max: 1 }); const got = []; await sql.listen('rc', p => got.push(p), () => got.push('on')); await sql.listen('rc2', p => got.push('2' + p), () => got.push('on2')); const [{ pid }] = await ctl`select pid from pg_stat_activity where query like 'LISTEN "rc%'`; await ctl`select pg_terminate_backend(${pid})`; await sleep(900); await sql.notify('rc', 'x'); await sql.notify('rc2', 'y'); await sleep(50); await sql.close(); return got; });
  await t('listen refused', async () => { const sql = make({ port: free }); const r = await settle(sql.listen('a', () => {})); await sql.close(); return r; });
  await t('listen closed', async () => { const sql = make(); const p = settle(sql.listen('a', () => {})); await sql.close(); return [await p, await settle(sql.listen('a', () => {}))]; });
  await t('listen throw', async () => { const sql = make(); const got = []; await sql.listen('th', () => { throw new Error('cb'); }); await sql.listen('th', p => got.push(p)); await sql.notify('th', 'x'); await sleep(50); await sql.close(); return got; });
  await t('listen big payload', async () => { const sql = make(); const got = []; await sql.listen('bp', p => got.push(p.length)); await sql.notify('bp', 'x'.repeat(7999)); const e = await settle(sql.notify('bp', 'x'.repeat(8000))); await sleep(30); await sql.close(); return [got, e]; });
  // --- COPY
  const sql = make({ max: 1 });
  await sql.unsafe('create temp table cp (a int, b text)');
  const read = async stream => { const parts = []; for await (const c of stream) parts.push(Buffer.from(c)); return Buffer.concat(parts).toString(); };
  await t('copy in', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); await w.write('1\ta\n'); await w.write(Buffer.from('2\tb\n3\t')); await w.write(new TextEncoder().encode('c\n')); const c = await w.close(); return [c, await settle(q), await sql`select * from cp order by a`]; });
  await t('copy out', async () => { const q = sql`copy cp to stdout`; const r = await read(q.readable()); return [r, await settle(q)]; });
  await t('copy out csv', async () => read(sql`copy (select ${sql.unsafe('1')} as x, 'a"b' as y) to stdout with (format csv, header)`.readable()));
  await t('copy out big', async () => { const r = await read(sql`copy (select i, repeat('x', 100) from generate_series(1, 50000) i) to stdout`.readable()); return [r.length, r.slice(0, 20), r.slice(-110)]; });
  await t('copy in big', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); for (let i = 0; i < 200; i++) { await w.ready; w.write(('5\t' + 'y'.repeat(1000) + '\n').repeat(50)); } await w.close(); return [await settle(q), await sql`select count(*)::int as n from cp`]; });
  await t('copy in error', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); w.closed.catch(() => {}); w.write('x\ta\n').catch(() => {}); return [await settle(w.close()), await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy in abort', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); w.closed.catch(() => {}); await w.write('9\ta\n'); return [await settle(w.abort(new Error('mine'))), await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy in bad chunk', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); w.closed.catch(() => {}); return [await settle(w.write(5)), await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy no stream in', () => sql`copy cp from stdin`);
  await t('copy no stream out', () => sql`copy cp to stdout`);
  await t('copy after no stream', () => sql`select 1 as x`);
  await t('copy wrong way', async () => [await settle(read(sql`copy cp from stdin`.readable())), await settle(sql`copy cp to stdout`.writable().getWriter().ready.then(() => 1)), await settle(sql`select 1 as x`)]);
  await t('copy not a copy', async () => { const w = sql`select 1`.writable().getWriter(); w.closed.catch(() => {}); return [await settle(read(sql`select 1`.readable())), await settle(w.write('a'))]; });
  await t('copy bad table', async () => [await settle(read(sql`copy nope to stdout`.readable()))]);
  await t('copy out cancel', async () => { const q = sql`copy (select i, repeat('x', 1000) from generate_series(1, 100000) i) to stdout`; const rd = q.readable().getReader(); await rd.read(); await rd.cancel(); return [await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy out q.cancel', async () => { const q = sql`copy (select i, repeat('x', 1000) from generate_series(1, 100000) i) to stdout`; const rd = q.readable().getReader(); await rd.read(); q.cancel(); return [await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy in q.cancel', async () => { const q = sql`copy cp from stdin`; const w = q.writable().getWriter(); w.closed.catch(() => {}); await w.write('9\ta\n'); q.cancel(); return [await settle(q), await settle(sql`select 1 as x`)]; });
  await t('copy in tx ends', async () => settle(sql.begin(async s => { const w = s`copy cp from stdin`.writable().getWriter(); w.closed.catch(() => {}); await w.write('9\ta\n'); return 1; })));
  await t('copy out tx ends', async () => settle(sql.begin(async s => { const rd = s`copy (select i, repeat('x', 1000) from generate_series(1, 100000) i) to stdout`.readable().getReader(); rd.closed.catch(() => {}); await rd.read(); return 1; })));
  await t('copy works after', () => sql`select 1 as x`);
  await t('copy two', async () => { const q = sql`copy cp from stdin`; const w = q.writable(); const r = await settle((async () => q.readable())()); await w.abort(new Error('done')).catch(() => {}); await settle(q); return r; });
  await t('copy from tx', async () => sql.begin(async s => { const q = s`copy cp from stdin`; const w = q.writable().getWriter(); await w.write('100\tz\n'); await w.close(); return (await s`select * from cp where a = 100`)[0]; }));
  await t('copy file pgm', () => sql`copy cp to '/nonexistent/x'`);
  await sql.close();
  // --- multi
  const m = make({ max: 1 });
  for (const q of ['', ' ', ';', ';;', '-- x', 'select 1 as a; select 2 as b, 3 as c', 'select 1 as a; select 1/0; select 2', 'create temp table if not exists m1 (a int); insert into m1 values (1),(2); update m1 set a = 3; delete from m1 where a = 3; select * from m1; drop table m1', 'begin; select 1; commit', 'select 1 as a;', 'values (1),(2)', 'table pg_am limit 0', 'show server_encoding', 'explain select 1', 'set x.y = 1', 'vacuum pg_am', 'declare c cursor for select 1', 'do $$ begin raise notice \'hi\'; end $$', 'select $1', 'notify a', 'prepare p1 as select $1::int as z', 'execute p1(5)', 'fetch 1 from c', 'call x()', 'create function pg_temp.f() returns void language sql as $$ select $$', 'select pg_temp.f()', 'checkpoint', 'savepoint a']) {
    await t(`multi ${q}`, () => m.unsafe(q));
    await t(`multi p ${q}`, () => m.unsafe(q, [1]));
    await t(`multi tag ${q}`, () => m(Object.assign([q], { raw: [q] }) && Object.defineProperty([q], 'raw', { value: [q] })));
  }
  await t('raise', () => m.unsafe("do $$ begin raise exception 'ex' using detail = 'd', hint = 'h', errcode = 'P0042', column = 'c', constraint = 'k', datatype = 'dt', table = 't', schema = 's'; end $$"));
  await t('check violation', async () => { await m.unsafe('create temp table cv (a int constraint pos check (a > 0), b int not null default 1)'); return m`insert into cv values (${-1})`; });
  await t('not null', () => m`insert into cv values (1, null)`);
  await t('position', () => m`selec 1`);
  await t('internal q', async () => { await m.unsafe("create function pg_temp.g() returns int language plpgsql as $$ begin return (select nope); end $$"); return m`select pg_temp.g()`; });
  await t('warn', () => m`select 1 as x from (select set_config('client_min_messages', 'debug5', false)) y`);
  await t('with debug', () => m`select 2 as x`);
  await m.close();
  await t('file', async () => { const f = require('path').join(process.env.TMPDIR, 'q.sql'); require('fs').writeFileSync(f, '﻿select 1 as a; select 2 as b'); const s = make({ max: 1 }); const r = [await settle(s.file(f)), await settle(s.file(f, [1])), await settle(s.file(f).values()), await settle(s.file('/nope'))]; require('fs').writeFileSync(f, 'select $1::int as a'); r.push(await settle(s.file(f, [4])), await settle(s.file(f, 5))); await s.close(); return r; });
  await t('unsafe args', async () => { const s = make({ max: 1 }); const r = []; for (const [a, b] of [['select 1', {}], ['select 1', 5], ['select 1', 0], ['select 1', ''], ['select 1', 'abc'], [5], [null], [undefined], [{}], [['select 1']]]) r.push(await settle((async () => s.unsafe(a, b))())); await s.close(); return r; });
  await t('query state', async () => { const s = make({ max: 1 }); const q = s`select pg_sleep(0.05), 1 as x`; const r = [q.active, q.cancelled]; const e = q.execute(); r.push(e === q, q.active); await sleep(30); r.push(q.active); await q; r.push(q.active, (await q.run()) === undefined); r.push(await settle(q.values()), await settle(q.raw())); await s.close(); return r; });
  await t('query twice', async () => { const s = make({ max: 1 }); const q = s`select random() as x`; const [a, b] = await Promise.all([q, q]); const c = await q; await s.close(); return [a === b, b === c]; });
  await t('error twice', async () => { const s = make({ max: 1 }); const q = s`select 1/0`; const r = [await settle(q), await settle(q)]; await s.close(); return r; });
  await t('finally', async () => { const s = make({ max: 1 }); const o = []; const r = await s`select 1 as x`.finally(() => { o.push('f'); }); const e = await settle(s`select 1/0`.finally(() => { o.push('g'); })); await s.close(); return [r, e, o]; });
  await t('unhandled', async () => { const s = make({ max: 1 }); s`select 1/0`.execute(); s`select 1/0`.then(() => {}); await sleep(60); await s.close(); });
  await t('max1 begin left open', async () => { const s = make({ max: 1 }); await s`begin`; const r = [await settle(s`select 1 as x`)]; r.push(await settle(s.begin(() => 1))); r.push(await settle(s`rollback`)); await s.close(); return r; });
  await t('left open on max 2', async () => { const s = make({ max: 2 }); await settle(s.unsafe('select 1; begin')); await sleep(10); const r = await settle(s`select 1 as x`); await s.close(); return r; });
  await t('not supported', async () => ['sqlite://:memory:', 'mysql://a/b'].map(u => { try { const s = new SQL(u); return isBun ? 'made' : 'made'; } catch (e) { return 'threw'; } }));
  await ctl.close();
  proxy.kill();
})();
