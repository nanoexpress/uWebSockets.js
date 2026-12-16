'use strict';
/* Every way to log in, and TLS: PGTEST_HBA=tests/postgres/login.hba tests/postgres/withpg 16 node tests/postgres/login.js */
const { SQL, t, make, err, ser, isBun, port } = require('./lib.js');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { inspect } = require('util');

const SECRET = 'S3cret-';
const settle = p => p.then(v => ser(v), e => {
  if (inspect(e).includes(SECRET) || String(e.stack).includes(SECRET)) return 'PASSWORD IN THE ERROR';
  /* the text of an error of TLS is the engine's */
  return 'ERR ' + (/^(?!ERR_POSTGRES|ERR_INVALID)[A-Z_]+$/.test(e?.code) ? e.code : err(e));
});

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, 'certs-'));
const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
const file = name => path.join(dir, name);
function certificate(name, { cn = name, san, days = ['-days', '3650'], ca = 'ca', sign = [], key = ['-newkey', 'rsa:2048'] } = {}) {
  openssl('req', ...key, '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${cn}`);
  fs.writeFileSync(file(`${name}.ext`), san ? `subjectAltName=${san}\n` : 'basicConstraints=CA:FALSE\n');
  openssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.crt`, '-CAkey', `${ca}.key`, '-CAcreateserial', '-out', `${name}.crt`, '-extfile', `${name}.ext`, ...days, ...sign);
  fs.chmodSync(file(`${name}.key`), 0o600);
}
for (const ca of ['ca', 'otherca']) {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${ca}.key`, '-out', `${ca}.crt`, '-subj', `/CN=${ca}`, '-days', '3650');
}
const here = 'DNS:localhost,IP:127.0.0.1';
certificate('good', { san: here });
certificate('othername', { san: 'DNS:db.example.com' });
certificate('cnonly', { cn: 'localhost' });
certificate('expired', { san: here, days: ['-not_before', '20200101000000Z', '-not_after', '20200102000000Z'] });
certificate('sha384', { san: here, sign: ['-sha384'] });
certificate('sha1', { san: here, sign: ['-sha1'] });
certificate('ecdsa', { san: here, key: ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'] });
certificate('u_cert', { cn: 'u_cert' });
openssl('req', '-x509', '-newkey', 'ed25519', '-nodes', '-keyout', 'ed25519.key', '-out', 'ed25519.crt', '-subj', '/CN=localhost', '-addext', `subjectAltName=${here}`, '-days', '3650');
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'self.key', '-out', 'self.crt', '-subj', '/CN=localhost', '-addext', `subjectAltName=${here}`, '-days', '3650');
for (const name of ['ed25519', 'self']) fs.chmodSync(file(`${name}.key`), 0o600);
const ca = fs.readFileSync(file('ca.crt'), 'utf8');

const users = {
  u_md5: SECRET + 'md5', u_scram: SECRET + 'scram', u_scram8: SECRET + 'é漢😀', u_odd: SECRET + 'ªⅨ ﬁ', u_space: SECRET + 'a b­',
  u_clear: SECRET + "cl'ear", u_reject: SECRET + 'r', u_ssl: SECRET + 's', u_nossl: SECRET + 'n', u_cert: null, u_ident: null, u_peer: null,
};

(async () => {
  const admin = make({ max: 1 });
  for (const [name, password] of Object.entries(users)) {
    await admin.unsafe(`set password_encryption = '${name === 'u_md5' ? 'md5' : 'scram-sha-256'}'`);
    await admin.unsafe(`create role ${name} login ${password === null ? '' : `password '${password.replaceAll("'", "''")}'`}`);
  }
  let serving = null;
  const serve = async name => {
    if (serving === name) return;
    serving = name;
    if (name === null) {
      await admin.unsafe('alter system set ssl = off');
    } else {
      await admin.unsafe(`alter system set ssl_cert_file = '${file(`${name}.crt`)}'`);
      await admin.unsafe(`alter system set ssl_key_file = '${file(`${name}.key`)}'`);
      await admin.unsafe(`alter system set ssl_ca_file = '${file('ca.crt')}'`);
      await admin.unsafe('alter system set ssl = on');
    }
    await admin.unsafe('select pg_reload_conf()');
    await new Promise(resolve => setTimeout(resolve, 300));
  };
  const tell = async sql => {
    const r = await settle(sql`select current_user::text as u, (select ssl from pg_stat_ssl where pid = pg_backend_pid()) as ssl`);
    if (inspect(sql).includes(SECRET) || inspect(sql.options).includes(SECRET)) return 'PASSWORD IN INSPECT';
    await sql.close();
    return r.replace(/ \| count.*/, '');
  };
  const login = (name, username, options = {}) => t(name, () => tell(make({ username, password: users[username] ?? undefined, database: 'postgres', max: 1, connectionTimeout: 4, ...options })));

  // --- passwords, in the clear
  await serve(null);
  for (const name of Object.keys(users)) {
    await login(`plain ${name}`, name);
    if (users[name] === null) continue;
    await login(`plain ${name} wrong`, name, { password: SECRET + 'wrong' });
    await login(`plain ${name} none`, name, { password: undefined });
    await login(`plain ${name} max 3`, name, { max: 3 });
    for (const channelBinding of ['prefer', 'require']) await login(`plain ${name} binding ${channelBinding}`, name, { channelBinding });
  }
  await login('no such role', 'nobody');
  await login('function', 'u_scram', { password: () => users.u_scram });
  await login('async function', 'u_scram', { password: async () => users.u_scram });
  await login('function wrong', 'u_scram', { password: () => SECRET + 'wrong' });
  await login('function throws', 'u_scram', { password() { throw new Error('mine'); } });
  await login('function rejects', 'u_scram', { password: async () => { throw new Error('mine'); } });
  await login('function undefined', 'u_scram', { password: () => undefined });
  await login('function number', 'u_scram', { password: () => 5 });
  await t('address', () => tell(new SQL(`postgres://u_scram8:${encodeURIComponent(users.u_scram8)}@127.0.0.1:${port}/postgres`)));
  await t('many at once', async () => { const sql = make({ username: 'u_scram', password: users.u_scram, max: 8 }); const r = await Promise.all(Array.from({ length: 40 }, (_, i) => sql`select ${i}::int as i, pg_sleep(0.01)`)); await sql.close(); return r.map(([{ i }]) => i); });
  await t('unix', () => process.env.PGTEST_SOCK ? tell(new SQL({ path: `${process.env.PGTEST_SOCK}/.s.PGSQL.${port}`, username: 'postgres', database: 'postgres' })) : 'no socket');

  // --- a server without TLS
  for (const tls of ['disable', 'prefer', 'require', 'verify-ca', 'verify-full', true, false, { rejectUnauthorized: false }, { ca }]) {
    await login(`no tls, ${typeof tls === 'object' ? Object.keys(tls) : tls}`, 'postgres', { tls });
  }

  // --- certificates
  const options = {
    disable: { tls: 'disable' }, prefer: { tls: 'prefer' }, require: { tls: 'require' }, 'verify-ca': { tls: 'verify-ca' }, 'verify-full': { tls: 'verify-full' }, true: { tls: true },
    unverified: { tls: { rejectUnauthorized: false } }, rejectUnauthorized: { tls: { rejectUnauthorized: true } }, ca: { tls: { ca } }, 'ca buffer': { tls: { ca: Buffer.from(ca) } }, 'ca unverified': { tls: { ca, rejectUnauthorized: false } },
    caFile: { tls: { caFile: file('ca.crt') } }, 'other ca': { tls: { ca: fs.readFileSync(file('otherca.crt'), 'utf8') } },
    serverName: { tls: { ca, serverName: 'db.example.com' } }, servername: { tls: { ca, servername: 'db.example.com' } }, 'wrong serverName': { tls: { ca, serverName: 'nope.example.com' } },
    'identity ok': { tls: { ca, checkServerIdentity: () => undefined } }, 'identity error': { tls: { ca, checkServerIdentity: (name, { subject }) => new Error(`mine ${name} ${subject.CN}`) } },
    'identity throws': { tls: { ca, checkServerIdentity() { throw new RangeError('thrown'); } } }, 'identity odd': { tls: { ca, checkServerIdentity: () => 'no' } }, 'identity unverified': { tls: { rejectUnauthorized: false, checkServerIdentity: () => new Error('still mine') } },
  };
  for (const name of ['good', 'othername', 'cnonly', 'expired', 'self', 'ecdsa']) {
    await serve(name);
    for (const [what, option] of Object.entries(options)) {
      for (const hostname of ['127.0.0.1', 'localhost']) await login(`${name}, ${what}, ${hostname}`, 'postgres', { hostname, ...option });
    }
    for (const query of ['sslmode=require', 'sslmode=verify-full', `sslmode=verify-full&sslrootcert=${file('ca.crt')}`, `sslmode=verify-ca&sslrootcert=${file('ca.crt')}`, `sslrootcert=${file('ca.crt')}`, 'sslmode=prefer']) {
      await t(`${name}, ?${query.replaceAll(dir, '')}`, () => tell(new SQL(`postgres://postgres@localhost:${port}/postgres?${query}`, { max: 1 })));
    }
  }

  // --- passwords over TLS, and what the login is bound to
  for (const name of ['good', 'sha384', 'sha1', 'ecdsa', 'ed25519']) {
    await serve(name);
    for (const channelBinding of ['disable', 'prefer', 'require']) {
      for (const user of ['u_scram', 'u_md5', 'u_clear', 'postgres']) await login(`${name}, ${user}, binding ${channelBinding}`, user, { tls: { rejectUnauthorized: false }, channelBinding });
    }
  }
  await serve('good');
  for (const tls of ['disable', 'require']) {
    for (const user of ['u_ssl', 'u_nossl', 'u_scram8', 'u_odd', 'u_space']) await login(`${user} tls ${tls}`, user, { tls });
  }
  const cert = fs.readFileSync(file('u_cert.crt'), 'utf8'), key = fs.readFileSync(file('u_cert.key'), 'utf8');
  await login('client certificate', 'u_cert', { tls: { ca, cert, key } });
  await login('client certificate files', 'u_cert', { tls: { ca, certFile: file('u_cert.crt'), keyFile: file('u_cert.key') } });
  await login('client certificate missing', 'u_cert', { tls: { ca } });
  await login('bad ca', 'postgres', { tls: { ca: 'nonsense' } });
  await login('bad key', 'postgres', { tls: { cert, key: 'nonsense' } });
  await t('no ca file', async () => (await settle((async () => tell(make({ tls: { caFile: '/nonexistent' } })))())));

  // --- work over TLS
  await t('tls many rows', async () => { const sql = make({ max: 2, tls: { ca } }); const r = await sql`select i, repeat('x', i % 300) as x from generate_series(1, 20000) i`; await sql.close(); return [r.length, r.every(({ i, x }, at) => i === at + 1 && x.length === i % 300)]; });
  await t('tls large both ways', async () => { const sql = make({ max: 1, tls: { ca } }); const value = Buffer.alloc(5e6, 'abc'); const [{ v }] = await sql`select ${value}::bytea as v`; await sql.close(); return value.equals(v); });
  await t('tls cancel', async () => { const sql = make({ max: 1, tls: { ca } }); await sql`select 1`; const q = sql`select pg_sleep(3)`; const s = settle(q); await new Promise(r => setTimeout(r, 60)); const at = performance.now(); q.cancel(); const r = [await s, performance.now() - at < 1000, (await sql`select 2 as x`)[0].x]; await sql.close(); return r; });
  await t('tls copy', async () => { const sql = make({ max: 1, tls: { ca } }); let n = 0; for await (const chunk of sql`copy (select repeat('x', 999) from generate_series(1, 20000)) to stdout`.readable()) n += chunk.length; await sql.close(); return n; });
  await t('tls listen', async () => { const sql = make({ tls: { ca } }); const got = []; await sql.listen('c', p => got.push(p)); await sql.notify('c', 'x'); await new Promise(r => setTimeout(r, 60)); await sql.close(); return got; });
  await admin.close();
  fs.rmSync(dir, { recursive: true });
})();
