/* Memory of SQL beside Bun's client, postgres (postgres.js) and pg, on one PostgreSQL server. Every cell is a process of
 * its own, the median of ROUNDS.
 *
 *   PGPORT=5432 node benchmark/postgres-memory.js [filter of cases]
 *
 * SUBJECTS, CLIENTS: as in postgres.js. Held: what the resident memory has grown by since the client was loaded, after a
 * garbage collection, and in brackets the JavaScript heap with the buffers outside of it. Peak: the most the process had,
 * less what it had then */
const { spawnSync } = require('child_process');
const path = require('path');

const ROUNDS = Number(process.env.ROUNDS || 3);
const address = { port: Number(process.env.PGPORT || 5432), host: '127.0.0.1', database: process.env.PGDATABASE || 'postgres' };
const USER = process.env.PGUSER || 'postgres';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

/* ---- The clients: { query(text, values), transaction(), close() } ---- */

const tagged = (SQL) => (max) => {
    const sql = SQL({ ...address, hostname: address.host, username: USER, user: USER, max });
    return { query: (text, values) => sql.unsafe(text, values, { prepare: true }), close: () => sql.end() };
};
const CLIENTS = {
    uws: () => tagged(require('../src/sql/index.js').SQL),
    bun: () => tagged((options) => new Bun.SQL(options)),
    postgres: () => tagged(require(path.resolve(process.env.CLIENTS || '.', 'node_modules/postgres')).default),
    pg() {
        const { Pool } = require(path.resolve(process.env.CLIENTS || '.', 'node_modules/pg'));
        return (max) => {
            const pool = new Pool({ ...address, user: USER, max, idleTimeoutMillis: 0 });
            return { query: (text, values) => pool.query({ text, values, name: values && text }), close: () => pool.end() };
        };
    },
};

/* ---- The cases. What they return is kept until the memory is read ---- */

const ONE = 'select $1::int as id, $2::text as name';
async function queries(client, count) {
    for (let i = 0; i < count; i += 100) await Promise.all(times(100, (j) => client.query(ONE, [i + j, 'a name'])));
}
/* one query on each connection, so that all of them are open */
const openAll = (client, size) => Promise.all(times(size, () => client.query('select pg_sleep(0.1)')));
const rows = (count) => `select g as id, 'name ' || g as name, g::float8 / 3 as score, g % 2 = 0 as active from generate_series(1, ${count}) g`;

const CASES = {
    async 'a pool of 10, idle'(open) {
        const client = open(10);
        await openAll(client, 10);
        return client;
    },
    async 'a pool of 100, idle'(open) {
        const client = open(100);
        await openAll(client, 100);
        return client;
    },
    async 'a pool of 10 after 100,000 queries'(open) {
        const client = open(10);
        await queries(client, 1e5);
        return client;
    },
    async 'a pool of 10 after 1,000,000 queries'(open) {
        const client = open(10);
        await queries(client, 1e6);
        return client;
    },
    async '200 pools of 1, idle'(open) {
        const clients = times(200, () => open(1));
        await Promise.all(clients.map((client) => client.query(ONE, [1, 'a name'])));
        return clients;
    },
    async 'after 1,000 pools that came and went'(open) {
        await comeAndGo(open, 1000);
    },
    async 'after 10,000 pools that came and went'(open) {
        await comeAndGo(open, 10000);
    },
    async '100,000 queries at once'(open) {
        const client = open(10);
        await Promise.all(times(1e5, (i) => client.query(ONE, [i, 'a name'])));
        return client;
    },
    async 'a result of 1,000,000 rows, held'(open) {
        const client = open(1);
        return [client, await client.query(rows(1e6))];
    },
    async 'a row with a text of 100 MB, held'(open) {
        const client = open(1);
        return [client, await client.query(`select repeat('x', 100000000) as value`)];
    },
    async 'a row with a bytea of 100 MB, held'(open) {
        const client = open(1);
        return [client, await client.query(`select decode(repeat('ab', 100000000), 'hex') as value`)];
    },
    async 'after that row'(open) {
        const client = open(1);
        await client.query(`select repeat('x', 100000000) as value`);
        return client;
    },
};
async function comeAndGo(open, count) {
    for (let i = 0; i < count; i += 10) {
        await Promise.all(times(10, async () => {
            const client = open(1);
            await client.query(ONE, [1, 'a name']);
            await client.close();
        }));
    }
}

async function subject(name, what) {
    const open = CLIENTS[name]();
    const collect = async () => {
        for (let i = 0; i < 4; i++) {
            typeof Bun !== 'undefined' ? Bun.gc(true) : global.gc();
            await sleep(50);
        }
    };
    const used = () => {
        const { heapUsed, external } = process.memoryUsage();
        return heapUsed + external;
    };
    await collect();
    const rss = process.memoryUsage.rss(), heap = used(), start = performance.now();
    const kept = await CASES[what](open);
    const ms = performance.now() - start;
    await collect();
    console.log(JSON.stringify([process.memoryUsage.rss() - rss, used() - heap, process.resourceUsage().maxRSS * 1024 - rss, ms, kept === null]));
    process.exit();
}

/* ---- One process for each ---- */

function main() {
    const subjects = (process.env.SUBJECTS || `bun=bun:bun,node=${process.execPath}:uws`).split(',').map((entry) => /^(.*?)=(.*):(\w+)$/.exec(entry));
    console.log(`MB held (heap and buffers) / peak, seconds. Median of ${ROUNDS}\n\n| |${subjects.map(([, name]) => ` ${name} |`).join('')}`);
    console.log(`| --- |${subjects.map(() => ' --- |').join('')}`);
    for (const what of Object.keys(CASES).filter((name) => name.includes(process.argv[2] || ''))) {
        const cells = subjects.map(([, , command, client]) => {
            const runs = times(ROUNDS, () => {
                const { stdout, stderr, status, signal } = spawnSync(command, [...(client === 'bun' ? [] : ['--expose-gc']), __filename],
                    { env: { ...process.env, SUBJECT: client, CASE: what }, encoding: 'utf8', timeout: 240000 });
                try {
                    return JSON.parse(stdout);
                } catch {
                    return (stderr.match(/^.*(Error|heap out of memory).*$/m)?.[0] ?? `ended with ${signal ?? status}`).slice(0, 60);
                }
            });
            const failed = runs.find((run) => typeof run === 'string');
            if (failed) return ` ${failed} |`;
            const [held, heap, peak, ms] = [0, 1, 2, 3].map((at) => runs.map((run) => run[at]).sort((a, b) => a - b)[ROUNDS >> 1]);
            const mb = (bytes) => (bytes / 1e6).toFixed(Math.abs(bytes) < 1e8 ? 1 : 0);
            return ` ${mb(held)} (${mb(heap)}) / ${mb(peak)}, ${(ms / 1000).toFixed(1)} s |`;
        });
        console.log(`| ${what} |${cells.join('')}`);
    }
}

if (process.env.SUBJECT) subject(process.env.SUBJECT, process.env.CASE);
else main();
