/* SQL beside Bun's client, postgres (postgres.js) and pg, on one PostgreSQL server: time and CPU of the client per
 * operation. The subjects take turns, round by round, each in a process of its own.
 *
 *   PGPORT=5432 node benchmark/postgres.js [filter of operations]
 *
 * SUBJECTS: a comma-separated list of <name>=<executable>:<client>, where client is uws, bun, postgres or pg
 * CLIENTS: the directory whose node_modules has postgres and pg. BENCH_CLIENT_CPU: the core the clients are pinned to */
const { spawn } = require('child_process');
const path = require('path');
const { createInterface } = require('readline');

const HOST = '127.0.0.1', PORT = Number(process.env.PGPORT || 5432);
const USER = process.env.PGUSER || 'postgres', DATABASE = process.env.PGDATABASE || 'postgres';
const ROUNDS = Number(process.env.ROUNDS || 9), ROUND_MS = Number(process.env.ROUND_MS || 200), WARMUP_MS = Number(process.env.WARMUP_MS || 2500);

const OPERATIONS = ['one row, awaited', 'one row, awaited, prepare: false', '100 at once, max 1', '100 at once, max 10',
    '10,000 rows of 5', '10,000 rows of 5, simple protocol', '10,000 rows of 5, as bytes', '1,000 rows of 60', 'insert',
    'insert 1,000 rows', 'transaction of 10'];

const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
const people = times(1000, (i) => ({ id: i, name: `name ${i}`, score: i / 4, active: i % 2 === 0 }));
const TABLE = 'create temp table t (id int, name text, score float8, active bool)';
const ROWS = `select g as id, 'name ' || g as name, g::float8 / 3 as score, g % 2 = 0 as active,
    timestamptz '2024-01-01' + g * interval '1 min' as at from generate_series(1, 10000) g`;
const WIDE = times(60, (i) => [`g + ${i}`, `'text of column ${i}'`, `g::float8 / ${i}`][i % 3] + ` as c${i}`);
const WIDE_ROWS = `select ${WIDE.join(', ')} from generate_series(1, 1000) g`;

/* ---- The clients: each gives the same operations ---- */

/* what is written the same for SQL and for postgres */
function tagged(open) {
    const sql = open({ max: 1 }), pool = open({ max: 10 }), unprepared = open({ max: 1, prepare: false });
    const one = (client, i) => client`select ${i}::int as id, ${'a name'}::text as name`;
    return {
        setup: () => sql.unsafe(TABLE),
        empty: () => sql`truncate t`,
        'one row, awaited': () => one(sql, 1),
        'one row, awaited, prepare: false': () => one(unprepared, 1),
        '100 at once, max 1': () => Promise.all(times(100, (i) => one(sql, i))),
        '100 at once, max 10': () => Promise.all(times(100, (i) => one(pool, i))),
        '10,000 rows of 5': () => sql`${sql.unsafe(ROWS)}`,
        '10,000 rows of 5, simple protocol': () => sql.unsafe(ROWS).simple(),
        '10,000 rows of 5, as bytes': () => sql`${sql.unsafe(ROWS)}`.raw(),
        '1,000 rows of 60': () => sql`${sql.unsafe(WIDE_ROWS)}`,
        'insert': () => sql`insert into t ${sql(people[5])}`,
        'insert 1,000 rows': () => sql`insert into t ${sql(people)}`,
        'transaction of 10': () => sql.begin(async (tx) => {
            for (let i = 0; i < 10; i++) await tx`select ${i}::int as id`;
        }),
    };
}

async function ofPg() {
    const { Client, Pool } = require(path.resolve(process.env.CLIENTS, 'node_modules/pg'));
    const config = { host: HOST, port: PORT, user: USER, database: DATABASE };
    const client = new Client(config), pool = new Pool({ ...config, max: 10 });
    await client.connect();
    const text = 'select $1::int as id, $2::text as name';
    const one = (client, i) => client.query({ name: 'one', text, values: [i, 'a name'] });
    const insert = (name, rows) => client.query({
        name,
        text: `insert into t (id, name, score, active) values ${rows.map((_, r) => `($${r * 4 + 1}, $${r * 4 + 2}, $${r * 4 + 3}, $${r * 4 + 4})`)}`,
        values: rows.flatMap(Object.values),
    });
    return {
        setup: () => client.query(TABLE),
        empty: () => client.query('truncate t'),
        'one row, awaited': () => one(client, 1),
        'one row, awaited, prepare: false': () => client.query(text, [1, 'a name']),
        '100 at once, max 1': () => Promise.all(times(100, (i) => one(client, i))),
        '100 at once, max 10': () => Promise.all(times(100, (i) => one(pool, i))),
        '10,000 rows of 5': () => client.query({ name: 'rows', text: ROWS }),
        '10,000 rows of 5, simple protocol': () => client.query(ROWS),
        '10,000 rows of 5, as bytes': () => client.query({ name: 'bytes', text: ROWS, types: { getTypeParser: () => Buffer.from } }),
        '1,000 rows of 60': () => client.query({ name: 'wide', text: WIDE_ROWS }),
        'insert': () => insert('insert', [people[5]]),
        'insert 1,000 rows': () => insert('insert many', people),
        'transaction of 10': async () => {
            await client.query('begin');
            for (let i = 0; i < 10; i++) await client.query({ name: 'id', text: 'select $1::int as id', values: [i] });
            await client.query('commit');
        },
    };
}

const CLIENTS = {
    uws: () => tagged((options) => new (require('../src/sql/index.js').SQL)({ hostname: HOST, port: PORT, username: USER, database: DATABASE, ...options })),
    bun: () => tagged((options) => new Bun.SQL({ hostname: HOST, port: PORT, username: USER, database: DATABASE, ...options })),
    postgres: () => tagged((options) => require(path.resolve(process.env.CLIENTS, 'node_modules/postgres')).default({ host: HOST, port: PORT, user: USER, database: DATABASE, ...options })),
    pg: ofPg,
};

/* ---- One subject: "<ms>\t<operation>" on stdin, [µs, µs of CPU] per operation on stdout ---- */

async function subject(name) {
    const operations = await CLIENTS[name]();
    await operations.setup();
    console.log('ready');
    for await (const line of createInterface({ input: process.stdin })) {
        const [ms, operation] = line.split('\t');
        await operations.empty();
        const run = operations[operation];
        let count = 0, now;
        const cpu = process.cpuUsage(), start = performance.now();
        do {
            await run();
            count++;
        } while ((now = performance.now()) - start < ms);
        const { user, system } = process.cpuUsage(cpu);
        console.log(JSON.stringify([(now - start) * 1000 / count, (user + system) / count]));
    }
    process.exit();
}

/* ---- The turns ---- */

function start(entry) {
    const [, name, command, client] = /^(.*?)=(.*):(\w+)$/.exec(entry);
    const cpu = process.env.BENCH_CLIENT_CPU;
    const args = [...(cpu ? ['-c', cpu, command] : []), __filename];
    const child = spawn(cpu ? 'taskset' : command, args, { env: { ...process.env, SUBJECT: client }, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => (await lines.next()).value;
    const ask = async (ms, operation) => {
        child.stdin.write(`${ms}\t${operation}\n`);
        return JSON.parse(await next());
    };
    return { name, child, next, ask, samples: [] };
}

async function main() {
    const subjects = (process.env.SUBJECTS || `bun=bun:bun,node=${process.execPath}:uws`).split(',').map(start);
    for (const { next } of subjects) await next();
    const format = (value) => value < 100 ? value.toFixed(1) : Math.round(value).toLocaleString('en-US');
    console.log(`µs per operation, median of ${ROUNDS} rounds (lowest - highest) / µs of CPU of the client\n`);
    console.log(`| |${subjects.map(({ name }) => ` ${name} |`).join('')}\n| --- |${subjects.map(() => ' --- |').join('')}`);
    for (const operation of OPERATIONS.filter((name) => name.includes(process.argv[2] || ''))) {
        for (const one of subjects) {
            one.samples = [];
            await one.ask(WARMUP_MS, operation);
        }
        for (let round = 0; round < ROUNDS; round++) {
            for (let i = 0; i < subjects.length; i++) {
                const one = subjects[(i + round) % subjects.length];
                one.samples.push(await one.ask(ROUND_MS, operation));
            }
        }
        const cells = subjects.map(({ samples }) => {
            const [wall, cpu] = [0, 1].map((at) => samples.map((sample) => sample[at]).sort((a, b) => a - b));
            const middle = samples.length >> 1;
            return ` ${format(wall[middle])} (${format(wall[0])} - ${format(wall[wall.length - 1])}) / ${format(cpu[middle])} |`;
        });
        console.log(`| ${operation} |${cells.join('')}`);
    }
    for (const { child } of subjects) child.kill();
}

if (process.env.SUBJECT) subject(process.env.SUBJECT);
else main();
