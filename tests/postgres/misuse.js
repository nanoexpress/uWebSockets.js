'use strict';
/* Calls and options that are refused, none of which needs a server */
process.on('unhandledRejection', e => console.log('UNHANDLED', e.code, e.message));
const S = globalThis.Bun ? Bun.SQL : require(process.env.SQLMOD || '../../src/sql/index.js').SQL;
const sql = new S({ hostname:'127.0.0.1', port: 1, username:'postgres', max:1 });
const t = async (n, f) => { try { const r = await f(); console.log(n, 'OK', typeof r) } catch (e) { console.log(n, 'ERR', e && e.name, e && e.constructor?.name, e && e.code, e && e.message, Object.keys(e||{}).join()); } };
(async()=>{
await t(1, () => sql('a\0b')); await t(2, () => new S({max:0})); await t(3, () => new S({max:'x'})); await t(4, () => new S({onconnect:5})); await t(5, () => new S({onclose:{}}));
await t(6, () => new S({transform:5})); await t(7, () => new S({transform:{column:5}})); await t(8, () => new S({transform:{column:{from:'x'}}})); await t(9, () => new S({channelBinding:'x'}));
await t(10, () => new S('postgres://h/?sslmode=foo')); await t(11, () => new S({port:70000,host:'h'})); await t(12, () => new S({idleTimeout:-1})); await t(13, () => new S({connectionTimeout:NaN})); await t(14, () => new S({connection:{a:'x\0y'}}));
await t(15, () => sql.begin(5)); await t(16, () => sql.begin('read only')); await t(17, () => sql.begin('read;x', ()=>{})); await t(18, () => sql.beginDistributed(5,()=>{})); await t(19, () => sql.beginDistributed("a'b",()=>{}));
await t(20, () => sql.listen('', ()=>{})); await t(21, () => sql.listen('a\0', ()=>{})); await t(22, () => sql.listen('a'.repeat(64), ()=>{})); await t(23, () => sql.listen('a')); await t(24, () => sql.listen('a',()=>{},5)); await t(25, () => sql.notify('a',5)); await t(26, () => sql.notify(5));
await t(27, () => sql.close({timeout:-1})); await t(28, () => sql.array([1],'a;b')); await t(29, () => sql.reserve({signal:5})); await t(30, () => sql`select ${{}}`.execute().readable()); 
await t(31, () => new S('foo://bar')); await t(32, () => new S('postgres://u:secret@h:99999/x')); await t(33, () => new S({adapter:'foo'})); await t(34, () => new S('postgres://h',{tls:{checkServerIdentity:5}}));
await t(35, () => sql`select ${sql('x')}`.x ); await t(36, () => sql`${sql({a:1})}`); await t(37, () => sql`insert into x ${sql([{}])}`); await t(38, () => sql`insert into x ${sql([null])}`); await t(39, () => sql`insert into x ${sql({a:undefined})}`);
await t(40, () => sql`update x set ${sql([{a:1},{a:2}])}`); await t(41, () => sql`update x set ${sql({a:undefined})}`); await t(42, () => sql`select 1 where a in ${sql([{a:1,b:2}],'a','b')}`); await t(43, () => sql`select 1 where a in ${sql([null],'a')}`);
await t(44, () => sql([{a:1}], {})); await t(45, () => sql('x')); await t(46, () => sql`select ${sql`a`} ${sql.unsafe('x')}`); await t(47, () => sql`select ${1} ${sql.unsafe('$1',[5])}`); await t(48, () => sql.unsafe('begin')); 
await t(49, () => sql`select ${sql.file('/x')}`); await t(50, () => sql.file('/nonexistent')); await t(51, () => new (class X extends S{})()); await t(52, () => sql(Object.assign(['a'],{raw:['a']})));
await t(53, () => sql.unsafe(5)); await t(54, () => sql.unsafe('select 1', 'abc')); await t(55, () => sql(5)); await t(56, () => sql(null)); await t(57, () => sql(undefined)); await t(58, ()=>sql.reserve({signal:AbortSignal.abort()})); await t(59, ()=>sql.commitDistributed(5)); await t(60, ()=>sql.commitDistributed("a'b"));
await t(61, ()=>sql.unsafe('select $1',{a:1})); await t(62, ()=>sql`select ${Array(70000).fill(1)} `); await t(63, ()=>sql`select 1`); await t(64, ()=>sql.connect()); await t(65,()=>sql.close(5)); await t(66,()=>sql`select 1`); await t(67,()=>sql.begin(()=>{})); await t(68,()=>sql.reserve()); await t(69,()=>sql.listen('a',()=>{})); await t(70,()=>sql.connect()); await t(71, ()=>sql.notify('a','b'));
await t(72, () => S('postgres://h').options.x);
})()
