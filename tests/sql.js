/* SQL and sql without a PostgreSQL installed: against a server in this file, which speaks the protocol and knows the
 * queries below. On Bun the same checks run on Bun's own client. What a real server answers is compared in
 * tests/postgres/ (see the README there) */
const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const { AsyncLocalStorage } = require('async_hooks');
const { SQL, sql: standard } = require('../dist/index.js');

setTimeout(() => {
    console.error('Test failed: timed out');
    process.exit(1);
}, 60000).unref();

const isBun = !!process.versions.bun;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const INT4 = 23, TEXT = 25, INT8 = 20, BOOL = 16, JSONB = 3802;

/* ---- The server ---- */

const int16 = (value) => { const b = Buffer.alloc(2); b.writeInt16BE(value); return b; };
const int32 = (value) => { const b = Buffer.alloc(4); b.writeInt32BE(value); return b; };
const zero = (text) => Buffer.from(text + '\0');
const message = (type, ...parts) => {
    const body = Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part) : part)));
    return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const failure = (code, text, severity = 'ERROR') => message('E', zero('S' + severity), zero('V' + severity), zero('C' + code), zero('M' + text), '\0');

function cell(value, type, format) {
    if (value === null) return int32(-1);
    let bytes;
    if (format === 1 && type === INT4) bytes = int32(value);
    else if (format === 1 && type === BOOL) bytes = Buffer.from([value ? 1 : 0]);
    else bytes = Buffer.from(type === BOOL ? (value ? 't' : 'f') : type === JSONB ? JSON.stringify(value) : String(value));
    return Buffer.concat([int32(bytes.length), bytes]);
}
const description = (fields, formats) => message('T', int16(fields.length), ...fields.map(([name, type], i) =>
    Buffer.concat([zero(name), int32(0), int16(0), int32(type), int16(-1), int32(-1), int16(formats[i] ?? formats[0] ?? 0)])));

/* What the server knows: the types of the parameters, the columns, and the rows for the values of the parameters */
const QUERIES = {
    'select 1 as x': { fields: [['x', INT4]], rows: () => [[1]] },
    'select $1 ::int as i': { types: [INT4], fields: [['i', INT4]], rows: ([i]) => [[i]] },
    'select $1  as a, $2  as b, $3  as c, $4  as d': {
        types: [TEXT, INT4, BOOL, JSONB],
        fields: [['a', TEXT], ['b', INT4], ['c', BOOL], ['d', JSONB]],
        rows: ([a, b, c, d]) => [[a, b, c, JSON.parse(d)], [null, null, null, null]],
    },
    'select big': { fields: [['n', INT8]], rows: () => [['9007199254740993']] },
    'select twice': { fields: [['a', INT4], ['b', INT4], ['a', INT4]], rows: () => Array.from({ length: 60 }, (_, i) => [1, i, 3]) },
    'select 1/0': { fields: [['x', INT4]], error: ['22012', 'division by zero'] },
    'select slow': { fields: [['x', INT4]], rows: () => [[7]], slow: true },
    'select half a row': { fields: [['x', TEXT]], rows: () => [['x'.repeat(100)]], cut: true },
    'insert into "users"("name", "a""b") VALUES($1, $2),($3, $4) ': { types: [TEXT, INT4, TEXT, INT4], fields: [], rows: () => [], tag: 'INSERT 0 2' },
};

function serve(socket, log, password) {
    const statements = new Map();
    let buffer = Buffer.alloc(0), statement = null, bound = null, isLoggedIn = false, status = 'I', skipping = false;
    let running = null, scram = null;
    const send = (...messages) => socket.write(Buffer.concat(messages));
    const ready = () => send(message('Z', status));
    const fail = (code, text) => {
        if (status === 'T') status = 'E';
        send(failure(code, text));
    };
    const key = int32(log.clients.push({ cancel: () => running?.() }));

    const login = () => {
        isLoggedIn = true;
        send(message('R', int32(0)), message('S', zero('server_version'), zero('16.0')), message('K', key, int32(42)), message('Z', 'I'));
    };
    const authenticate = (body) => {
        const text = body.toString();
        if (scram === null) {
            /* SCRAM-SHA-256\0, a length, n,,n=*,r=<nonce> */
            const bare = text.slice(text.indexOf('n,,') + 3);
            const salt = crypto.randomBytes(16);
            const challenge = `r=${/r=(.*)/.exec(bare)[1]}server,s=${salt.toString('base64')},i=4096`;
            scram = { bare, challenge, salted: crypto.pbkdf2Sync(password, salt, 4096, 32, 'sha256') };
            return send(message('R', int32(11), challenge));
        }
        const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest();
        const [, last, proof] = /^(.*),p=(.*)$/.exec(text);
        const signed = `${scram.bare},${scram.challenge},${last}`;
        const clientKey = hmac(scram.salted, 'Client Key');
        const signature = hmac(crypto.createHash('sha256').update(clientKey).digest(), signed);
        if (Buffer.from(proof, 'base64').compare(clientKey.map((byte, i) => byte ^ signature[i])) !== 0) {
            return socket.end(failure('28P01', 'password authentication failed for user "u"', 'FATAL'));
        }
        send(message('R', int32(12), `v=${hmac(hmac(scram.salted, 'Server Key'), signed).toString('base64')}`));
        login();
    };

    /* the answer to one Execute, or to one statement of a simple query */
    const execute = (query, text, values, formats, done) => {
        const command = /^(begin|commit|rollback|savepoint|release)\b/i.exec(text)?.[1].toUpperCase();
        if (command !== undefined) {
            if (command === 'BEGIN') status = 'T';
            if (command === 'COMMIT' || (command === 'ROLLBACK' && !/ to /i.test(text))) status = 'I';
            else if (command === 'ROLLBACK') status = 'T';
            send(message('C', zero(command)));
            return done();
        }
        if (status === 'E') return fail('25P02', 'current transaction is aborted'), done();
        if (query.error) return fail(...query.error), done();
        const answer = () => {
            const rows = query.rows(values).map((row) => message('D', int16(row.length), ...row.map((value, i) => cell(value, query.fields[i][1], formats[i] ?? formats[0] ?? 0))));
            if (query.cut) return socket.end(rows[0].subarray(0, 40));
            send(...rows, message('C', zero(query.tag ?? `SELECT ${rows.length}`)));
            done();
        };
        if (!query.slow) return answer();
        const timer = setTimeout(() => { running = null; answer(); }, 400);
        running = () => {
            running = null;
            clearTimeout(timer);
            fail('57014', 'canceling statement due to user request');
            done();
        };
    };

    const take = (type, body) => {
        const end = (from) => body.indexOf(0, from);
        if (!isLoggedIn) return type === 'p' && authenticate(scram === null ? body.subarray(body.indexOf('n,,')) : body);
        if (type === 'Q') {
            const text = body.toString('utf8', 0, end(0));
            log.texts.push(text);
            if (/^copy/.test(text)) {
                send(message('H', Buffer.from([0]), int16(0)));
                /* rows that no read of the client ends with */
                send(...Array.from({ length: 3000 }, (_, i) => message('d', `${i}\t${'y'.repeat(i % 97)}\n`)), message('c'), message('C', zero('COPY 3000')));
                return ready();
            }
            const query = QUERIES[text] ?? { fields: [], rows: () => [] };
            if (query.fields.length > 0 && !query.error) send(description(query.fields, [0]));
            return execute(query, text, [], [], ready);
        }
        if (skipping && type !== 'S') return;
        switch (type) {
            case 'P': {
                const name = body.toString('utf8', 0, end(0));
                const text = body.toString('utf8', name.length + 1, end(name.length + 1));
                log.texts.push(text);
                const query = QUERIES[text];
                if (query === undefined && !/^(begin|commit)/i.test(text)) {
                    skipping = true;
                    return fail('42601', `syntax error: ${text}`);
                }
                statement = { text, query: query ?? { fields: [], rows: () => [] } };
                statements.set(name, statement);
                return send(message('1'));
            }
            case 'D': {
                const { types = [], fields } = statements.get(body.toString('utf8', 1, end(1))).query;
                return send(message('t', int16(types.length), ...types.map(int32)), fields.length ? description(fields, [0]) : message('n'));
            }
            case 'B': {
                let at = end(0) + 1;
                const name = body.toString('utf8', at, end(at));
                at = end(at) + 1;
                const list = (read) => Array.from({ length: body.readInt16BE((at += 2) - 2) }, read);
                const given = list(() => body.readInt16BE((at += 2) - 2));
                const { types = [] } = (statement = statements.get(name)).query;
                const values = list((_, i) => {
                    const length = body.readInt32BE((at += 4) - 4);
                    if (length === -1) return null;
                    const bytes = body.subarray(at, at += length);
                    if (types[i] === INT4) return given[i] === 1 ? bytes.readInt32BE(0) : Number(bytes);
                    if (types[i] === BOOL) return given[i] === 1 ? bytes[0] === 1 : bytes.toString() === 'true' || bytes.toString() === 't';
                    return bytes.toString();
                });
                bound = { values, formats: list(() => body.readInt16BE((at += 2) - 2)) };
                return send(message('2'));
            }
            case 'E': {
                let isOver = false;
                socket.pause();
                execute(statement.query, statement.text, bound.values, bound.formats, () => {
                    isOver = true;
                    if (statement.query.error) skipping = true;
                    socket.resume();
                    queueMicrotask(read);
                });
                return isOver ? undefined : 'wait';
            }
            case 'S':
                skipping = false;
                return ready();
            case 'X':
                return socket.end();
        }
    };
    let waits = false;
    function read() {
        waits = false;
        while (!waits) {
            const start = isLoggedIn || log.started.has(socket) ? 1 : 0;
            if (buffer.length < start + 4 || buffer.length < start + buffer.readInt32BE(start)) return;
            const length = start + buffer.readInt32BE(start);
            const type = String.fromCharCode(buffer[0]), body = buffer.subarray(start + 4, length);
            buffer = buffer.subarray(length);
            if (start === 1) {
                waits = take(type, body) === 'wait';
            } else if (body.readInt32BE(0) === 80877102) {
                log.cancels++;
                log.clients[body.readInt32BE(4) - 1].cancel();
                socket.end();
            } else {
                log.started.add(socket);
                log.logins++;
                if (password === undefined) login();
                else send(message('R', int32(10), zero('SCRAM-SHA-256'), '\0'));
            }
        }
    }
    socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!waits) read();
    });
    socket.on('error', () => {});
}

async function withServer(run, password) {
    const log = { texts: [], logins: 0, cancels: 0, clients: [], started: new Set() };
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        serve(socket, log, password);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const connect = (options) => new SQL({ hostname: '127.0.0.1', port, username: 'u', database: 'd', tls: false, max: 1, ...options });
    try {
        await run(connect, log, port);
    } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
    }
}

/* ---- The tests ---- */

const tests = {
    async 'a query and what its result says'(connect) {
        const sql = connect();
        const rows = await sql`select 1 as x`;
        assert.deepStrictEqual([...rows], [{ x: 1 }]);
        assert.strictEqual(rows.count, 1);
        assert.strictEqual(rows.command, 'SELECT');
        assert.deepStrictEqual([...await sql`select 1 as x`.values()], [[1]]);
        await sql.close();
    },
    async 'values are parameters, of their types'(connect, log) {
        const sql = connect();
        const hostile = `'; drop table users; -- \\" é漢`;
        const rows = await sql`select ${hostile} as a, ${5} as b, ${true} as c, ${{ k: [1, null] }} as d`;
        assert.deepStrictEqual([...rows], [{ a: hostile, b: 5, c: true, d: { k: [1, null] } }, { a: null, b: null, c: null, d: null }]);
        assert.deepStrictEqual(log.texts, ['select $1  as a, $2  as b, $3  as c, $4  as d']);
        /* their content would be lost */
        for (const value of [new Map([[1, 2]]), new Blob(['a']), new URLSearchParams('a=1'), [1].values()]) {
            await assert.rejects(async () => { await sql`select ${value} as a`; }, { code: 'ERR_INVALID_ARG_TYPE' });
        }
        await sql.close();
    },
    async 'sql(rows) and quoted names'(connect) {
        const sql = connect();
        const rows = [{ name: 'a', 'a"b': 1 }, { name: 'b', 'a"b': 2 }];
        assert.strictEqual((await sql`insert into ${sql('users')}${sql(rows)}`).count, 2);
        await assert.rejects(async () => { await sql`select * from ${sql('a\0b')}`; }, { code: 'ERR_INVALID_ARG_VALUE' });
        await sql.close();
    },
    async 'numbers beyond 2^53'(connect) {
        const plain = connect(), big = connect({ bigint: true });
        assert.strictEqual((await plain`select big`)[0].n, '9007199254740993');
        assert.strictEqual((await big`select big`)[0].n, 9007199254740993n);
        await Promise.all([plain.close(), big.close()]);
    },
    async 'many queries in one tick keep their order on one connection'(connect, log) {
        const sql = connect();
        const got = await Promise.all(Array.from({ length: 200 }, (_, i) => sql`select ${i}::int as i`));
        assert.deepStrictEqual(got.map(([{ i }]) => i), Array.from({ length: 200 }, (_, i) => i));
        assert.strictEqual(log.logins, 1);
        await sql.close();
    },
    async 'two columns of one name: the place and the value of the last'(connect) {
        const sql = connect();
        /* read before and after the reader of the rows is compiled */
        for (let round = 0; round < 3; round++) {
            const rows = await sql`select twice`;
            for (const row of rows) assert.strictEqual(JSON.stringify(row), `{"b":${row.b},"a":3}`);
        }
        await sql.close();
    },
    async 'an error has the fields of the server, and the connection goes on'(connect, log) {
        const sql = connect();
        const results = await Promise.allSettled([sql`select 1 as x`, sql`select 1/0`, sql`select 1 as x`]);
        assert.deepStrictEqual(results.map(({ status }) => status), ['fulfilled', 'rejected', 'fulfilled']);
        const { reason } = results[1];
        assert.ok(reason instanceof SQL.PostgresError && reason instanceof SQL.SQLError && reason instanceof Error);
        assert.deepStrictEqual([reason.code, reason.errno, reason.severity, reason.message], ['ERR_POSTGRES_SERVER_ERROR', '22012', 'ERROR', 'division by zero']);
        assert.strictEqual(log.logins, 1);
        await sql.close();
    },
    async 'begin() commits, rolls back, and nests'(connect, log) {
        const sql = connect();
        assert.strictEqual(await sql.begin(async (tx) => (await tx`select 1 as x`)[0].x), 1);
        await assert.rejects(sql.begin(async () => { throw new RangeError('mine'); }), RangeError);
        await sql.begin(async (tx) => {
            await tx.savepoint(async (point) => { await point`select 1 as x`; });
            await assert.rejects(tx.savepoint(async () => { throw new Error('inner'); }), /inner/);
        });
        assert.deepStrictEqual(log.texts.filter((text) => !text.startsWith('select')),
            ['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK', 'BEGIN', 'SAVEPOINT s0', 'RELEASE SAVEPOINT s0', 'SAVEPOINT s1', 'ROLLBACK TO SAVEPOINT s1', 'COMMIT']);
        await sql.close();
    },
    async 'the callback of begin() runs in the context of its call, whether it waited or not'(connect) {
        const sql = connect(), storage = new AsyncLocalStorage();
        await sql`select 1 as x`;
        const seen = await Promise.all([1, 2, 3].map((i) => storage.run(i, () => sql.begin(async (tx) => {
            await tx`select 1 as x`;
            return storage.getStore();
        }))));
        assert.deepStrictEqual(seen, [1, 2, 3]);
        await sql.close();
    },
    async 'reserve() has a connection for itself'(connect, log) {
        const sql = connect({ max: 2 });
        const reserved = await sql.reserve();
        const [[a], [b]] = await Promise.all([reserved`select 1 as x`, sql`select 1 as x`]);
        assert.deepStrictEqual([a, b], [{ x: 1 }, { x: 1 }]);
        assert.strictEqual(log.logins, 2);
        reserved.release();
        await assert.rejects(async () => { await reserved`select 1 as x`; }, { code: 'ERR_POSTGRES_CONNECTION_CLOSED' });
        await sql.close();
    },
    async 'cancel() of a running query stops it on the server'(connect, log) {
        const sql = connect();
        await sql`select 1 as x`;
        const query = sql`select slow`;
        const settled = query.catch((error) => error);
        await sleep(60);
        query.cancel();
        assert.strictEqual((await settled).errno, '57014');
        assert.strictEqual(log.cancels, 1);
        assert.deepStrictEqual([...await sql`select 1 as x`], [{ x: 1 }]);
        await sql.close();
    },
    /* it was counted as over twice, and close() waited for ever */
    async 'cancel() of a query that is over changes nothing'(connect) {
        const sql = connect();
        const query = sql`select 1 as x`;
        await query;
        query.cancel();
        assert.strictEqual(query.cancelled, true);
        assert.deepStrictEqual([...await query], [{ x: 1 }]);
        assert.deepStrictEqual([...await sql`select 1 as x`], [{ x: 1 }]);
        assert.strictEqual(await Promise.race([sql.close().then(() => 'closed'), sleep(2000)]), 'closed');
    },
    /* the chunk was made for the first message only where that came in two reads */
    async 'COPY TO STDOUT as a stream'(connect) {
        const sql = connect();
        const chunks = [];
        for await (const chunk of sql`copy t to stdout`.readable()) chunks.push(Buffer.from(chunk));
        assert.strictEqual(Buffer.concat(chunks).toString(), Array.from({ length: 3000 }, (_, i) => `${i}\t${'y'.repeat(i % 97)}\n`).join(''));
        await sql.close();
    },
    async 'a server that hangs up in the middle of a row'(connect) {
        const sql = connect();
        await sql`select 1 as x`;
        await assert.rejects(async () => { await sql`select half a row`; }, { code: 'ERR_POSTGRES_CONNECTION_CLOSED' });
        assert.deepStrictEqual([...await sql`select 1 as x`], [{ x: 1 }]);
        await sql.close();
    },
    async 'close() waits for what runs, and with a timeout does not'(connect) {
        const patient = connect();
        const done = patient`select slow`.execute();
        await patient.close();
        assert.deepStrictEqual([...await done], [{ x: 7 }]);
        await assert.rejects(async () => { await patient`select 1 as x`; }, { code: 'ERR_POSTGRES_CONNECTION_CLOSED' });

        const hasty = connect();
        await hasty`select 1 as x`;
        const stopped = hasty`select slow`.catch((error) => error.code);
        await hasty.close({ timeout: 0 });
        assert.strictEqual(await stopped, 'ERR_POSTGRES_CONNECTION_CLOSED');
    },
    async 'nobody listens'(connect, log, port) {
        const free = await new Promise((resolve) => {
            const server = net.createServer().listen(0, '127.0.0.1', () => {
                const { port } = server.address();
                server.close(() => resolve(port));
            });
        });
        assert.notStrictEqual(free, port);
        const sql = connect({ port: free });
        await assert.rejects(async () => { await sql`select 1 as x`; }, { code: 'ERR_POSTGRES_CONNECTION_REFUSED' });
        await sql.close();
    },
    async 'the address, and the client of the environment'(connect, log, port) {
        const sql = new SQL(`postgres://u:secret@127.0.0.1:${port}/d?sslmode=disable`, { max: 1 });
        assert.deepStrictEqual([...await sql`select 1 as x`], [{ x: 1 }]);
        assert.ok(!require('util').inspect(sql.options).includes('secret') || isBun);
        await sql.close();

        const { DATABASE_URL } = process.env;
        process.env.DATABASE_URL = `postgres://u@127.0.0.1:${port}/d`;
        try {
            assert.deepStrictEqual([...await standard`select 1 as x`], [{ x: 1 }]);
            await standard.close();
        } finally {
            if (DATABASE_URL === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = DATABASE_URL;
        }
    },
};

(async () => {
    for (const [name, test] of Object.entries(tests)) {
        await withServer(test);
        console.log(`Test passed: ${name}`);
    }
    await withServer(async (connect) => {
        for (const password of ['pencil', () => 'pencil', async () => 'pencil']) {
            const sql = connect({ password });
            assert.deepStrictEqual([...await sql`select 1 as x`], [{ x: 1 }]);
            await sql.close();
        }
        const sql = connect({ password: 'Wr0ng' });
        const error = await sql`select 1 as x`.catch((reason) => reason);
        assert.strictEqual(error.errno, '28P01');
        assert.ok(!require('util').inspect(error).includes('Wr0ng'));
        await sql.close();
    }, 'pencil');
    console.log('Test passed: SCRAM-SHA-256, a password from a function, a wrong one');
    if (!isBun) {
        assert.throws(() => new SQL('sqlite://x'), /does not open SQLite/);
        assert.throws(() => new SQL('mysql://a/b'), /does not connect to MySQL/);
        console.log('Test passed: other databases are refused');
    }
    console.log('\nAll SQL tests passed');
    process.exit(0);
})().catch((error) => {
    console.error('Test failed:', error);
    process.exit(1);
});
