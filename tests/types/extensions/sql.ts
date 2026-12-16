/* SQL and sql, the PostgreSQL client with the API of Bun. */
import { SQL, sql } from 'uWebSockets.js';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const db = new SQL('postgres://localhost/shop', { max: 20, idleTimeout: 30, tls: { ca: 'pem', rejectUnauthorized: true }, transform: SQL.camel });
const same: SQL = uWS.SQL({ hostname: 'localhost', port: 5432, password: async () => 'token', onclose: (error) => error?.message });
const isClient: boolean = same instanceof SQL;

interface User {
    id: number;
    name: string;
}

async function main(id: number, rows: User[]) {
    const users = await db<User[]>`SELECT * FROM users WHERE id = ${id} AND name IN ${db(['a', 'b'])}`;
    type Users = Expect<Equal<typeof users, SQL.Result<User[]>>>;
    const { name }: User = users[0]!;
    const count: number = users.count;
    const type: number | undefined = users.columns?.[0]?.type;

    await sql`INSERT INTO ${sql('users')} ${sql(rows, 'id', 'name')}`;
    await sql`UPDATE users SET ${sql({ name })} WHERE id = ANY(${sql.array([1, 2], 'int')}) ${id ? sql`AND true` : sql``}`;
    const cells = await db`SELECT 1`.values();
    type Cells = Expect<Equal<typeof cells, SQL.Result<any[][]>>>;
    const typed = await db.unsafe<User[]>('SELECT * FROM users WHERE id = $1', [id]);
    type Typed = Expect<Equal<typeof typed, SQL.Result<User[]>>>;

    const made = await db.begin(async (tx) => {
        await tx.savepoint('before', async (point) => point`SELECT 1`);
        return (await tx<[User]>`SELECT * FROM users LIMIT 1`)[0];
    });
    type Made = Expect<Equal<typeof made, User>>;
    const both = await db.begin('read only', (tx) => [tx<User[]>`SELECT 1`, tx`SELECT 2`] as const);
    const first: User | undefined = both[0][0];
    const two: [number, string] = await db.begin(async (): Promise<[number, string]> => [count, name]);

    const reserved = await db.reserve();
    try {
        await reserved`SELECT ${first} ${two} ${type}`;
    } finally {
        reserved.release();
    }

    const query = db`SELECT pg_sleep(10)`.execute();
    query.cancel();
    if (query.active || !query.cancelled) await query.catch((error: SQL.PostgresError) => `${error.errno} ${error.constraint}`);

    const subscription = await db.listen('news', (payload) => payload.toUpperCase());
    await db.notify('news', 'hello');
    await subscription.unlisten();
    await db.close({ timeout: 5 });

    try {
        await db`SELECT 1`;
    } catch (error) {
        if (error instanceof SQL.PostgresError && error.errno === '23505') return error.detail;
    }
    return undefined;
}
main(1, []);

// @ts-expect-error a savepoint is a part of a transaction
db.savepoint(() => 1);
// @ts-expect-error a transaction has savepoints, not transactions
db.begin((tx) => tx.begin(() => 1));
// @ts-expect-error seconds are a number
db.close({ timeout: '5' });
