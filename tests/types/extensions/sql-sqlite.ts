/* SQL on SQLite: sqlite://, file:, :memory: and its options. */
import { SQL } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const memory = new SQL(':memory:');
const onFile = new SQL('sqlite://app.db?mode=ro');
const opened = SQL({ adapter: 'sqlite', filename: 'app.db', create: false, safeIntegers: true, onconnect: (error) => error?.message });
const alone = new SQL({ filename: 'app.db', readonly: true, strict: true, transform: SQL.camel });

async function main() {
    const result = await memory`INSERT INTO users ${memory({ name: 'Ada' })}`;
    const id: number | bigint | null = result.lastInsertRowid;
    const named = await onFile.unsafe<{ id: number }[]>('SELECT $id AS id', { $id: 1 });
    type Named = Expect<Equal<typeof named, SQL.Result<{ id: number }[]>>>;
    const rows = await alone.unsafe('SELECT ? AS a', [1]);
    await opened.begin('immediate', (tx) => tx.savepoint((point) => point`SELECT ${rows.count}`));
    try {
        await memory`SELECT nope`;
    } catch (error) {
        if (error instanceof SQL.SQLiteError && error.code === 'SQLITE_ERROR') return [id, error.errno, error.byteOffset];
    }
    await memory.close();
    return undefined;
}
main();

// @ts-expect-error a pool is of PostgreSQL
new SQL({ adapter: 'sqlite', filename: 'app.db', max: 4 });
