'use strict';
/* A reply that is cut off, changed or split at every byte: FAULT=cut|xor|chunk tests/postgres/withpg 16 node tests/postgres/faults.js */
const { t, make, err, ser, sleep } = require('./lib.js');
const { spawn } = require('child_process');

const PORT = 54412;
const WHAT = process.env.FAULT || 'cut';
const STEP = Number(process.env.STEP || 1);
const settle = p => p.then(v => ser(v), e => 'ERR ' + err(e));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => 'HANGS')]);

/* what is asked for through the proxy: a login, an unprepared query, a prepared one, a pipeline, and an error */
async function work(mode, options) {
  const sql = make({ port: PORT, max: 1, connectionTimeout: 0.4, ...options, connection: { application_name: mode } });
  const query = n => settle(sql`select ${n}::int as i, 'text' as t, null as n, array[1, 2] as a, 1.5::float8 as f from generate_series(1, 3)`);
  const done = [];
  const run = async () => {
    done.push(await query(1));
    done.push(...await Promise.all([query(2), query(3), settle(sql`select 1/${0}::int`), query(4)]));
  };
  const all = await within(run(), 3000);
  if (all === 'HANGS') done.push(all);
  done.push(await within(settle(sql.close({ timeout: 0.1 })), 2000));
  return done;
}

(async () => {
  const proxy = spawn('node', [`${__dirname}/proxy.js`, String(PORT)], { stdio: 'inherit' });
  await sleep(300);
  const { length } = await countBytes();
  const positions = Array.from({ length: Math.ceil(length / STEP) }, (_, i) => i * STEP);
  const modes = WHAT === 'chunk' ? [1, 2, 3, 5, 7, 11, 64].map(n => `chunk:${n}`)
    : WHAT === 'xor' ? positions.flatMap(n => [1, 128, 255].map(v => `xor:${n}:${v}`))
    : positions.map(n => `${WHAT}:${n}`);
  for (let i = 0; i < modes.length; i += 40) {
    const results = await Promise.all(modes.slice(i, i + 40).map(mode => work(mode)));
    results.forEach((result, at) => console.log(`${modes[i + at]} => ${result.join(' ; ').replace(/\n/g, '\\n')}`));
  }
  await t('after', () => make({ max: 1 })`select 1 as x`);
  proxy.kill();
  process.exit();
})();

/* how many bytes the server sends for work() */
async function countBytes() {
  const net = require('net');
  let length = 0;
  const counter = net.createServer(client => {
    const server = net.connect(process.env.PGTEST_PORT, '127.0.0.1');
    client.pipe(server);
    server.on('data', chunk => { length += chunk.length; client.write(chunk); });
    server.on('error', () => {});
    client.on('error', () => {});
  });
  await new Promise(resolve => counter.listen(0, '127.0.0.1', resolve));
  await work('cut:100000', { port: counter.address().port });
  counter.close();
  return { length };
}
