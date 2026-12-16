/* What programs write for `bun:sqlite`, with the types that Bun declares. run.js compiles it against both */
import defaultExport, { Database, SQLiteError, Statement, constants } from 'bun:sqlite';
import type { AggregateOptions, Changes, DatabaseOptions, FunctionOptions, SQLFunctionResult, SQLQueryBindings, UpdateHook } from 'bun:sqlite';

const same: typeof Database = defaultExport;

const options: DatabaseOptions = { readonly: false, create: true, readwrite: undefined, safeIntegers: true, strict: true };
const db = new Database('file.db', options);
const memory = new Database();
const numbered = new Database(':memory:', constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE);
const opened: Database = Database.open('file.db', { strict: true });
Database.MAX_QUERY_CACHE_SIZE = 40;
const isCustom: boolean = Database.setCustomSQLite('/usr/lib/libsqlite3.dylib');

interface User {
  id: number;
  name: string | null;
}

const byName = db.query<User, { $name: string }>('select * from user where name = $name');
const user: User | null = byName.get({ $name: 'x' });
const users: User[] = db.query<User, [number, string]>('select * from user where id = ? and name = ?').all(1, 'x');
const one = db.prepare<User, string>('select * from user where name = ?', 'x').get('y');
const untyped = db.prepare('select 1 as a').get() as { a: number };
// @ts-expect-error: a number for a text
byName.get({ $name: 1 });
// @ts-expect-error: one value less
db.query<User, [number, string]>('select 1').all(1);

const changes: Changes = db.run('insert into user values (?, ?)', [1, 'x']);
const changed: number = changes.changes;
const rowid: number | bigint = db.exec('delete from user').lastInsertRowid;

for (const row of db.query<User, []>('select * from user').iterate()) row.name?.length;
for (const row of db.query<User, []>('select * from user')) row.id.toFixed();

class Person {
  id = 0;
  get label(): string { return `#${this.id}`; }
}
const label: string | undefined = db.query('select * from user').as(Person).get()?.label;

const statement: Statement<User, [bigint, Uint8Array, boolean, null]> = db.query('select 1');
const rows: Array<Array<string | bigint | number | Uint8Array | null>> = statement.values(1n, new Uint8Array(1), true, null);
const bytes: Array<Array<Uint8Array | null>> = statement.raw(1n, new Uint8Array(1), true, null);
const names: string[] = statement.columnNames;
const types: Array<'INTEGER' | 'FLOAT' | 'TEXT' | 'BLOB' | 'NULL' | null> = statement.columnTypes;
const declared: Array<string | null> = statement.declaredTypes;
const count: number = statement.paramsCount;
const flags: boolean[] = [statement.reader, statement.readonly, statement.isFinalized, statement.safeIntegers()];
const chained: typeof statement = statement.safeIntegers(true);
const text: string = statement.toString() + statement.toJSON().sql;
statement.finalize();

const move = db.transaction((from: number, to: number) => from + to);
const moved: number = move(1, 2) + move.immediate(1, 2) + move.deferred(1, 2) + move.exclusive(1, 2);
// @ts-expect-error: one argument less
move(1);

const functionOptions: FunctionOptions = { varargs: true, deterministic: true, directOnly: false, safeIntegers: undefined };
const result = (value: unknown): SQLFunctionResult => typeof value === 'string' ? value.length : null;
db.function('size', result).function('any', functionOptions, (...args) => args.length);
const total: AggregateOptions<number> = { start: 0, step: (sum, value: number) => sum + value, inverse: (sum, value: number) => sum - value, result: (sum) => sum * 2 };
db.aggregate('total_of', total).aggregate<string[]>('list_of', { start: () => [], step: (list, value) => { list.push(value); }, result: (list) => list.join() });

const hook: UpdateHook = (database, table, id, schema) => console.log(database.filename, table.length, schema.length, typeof id);
db.onInsert = hook;
db.onUpdate = null;
db.onDelete = undefined;
const current: UpdateHook | null = db.onInsert;

const image: Buffer = db.serialize('main');
const copies = [Database.deserialize(image), Database.deserialize(image, true), Database.deserialize(image.buffer, { readonly: true, strict: true })];
const controlled: number = db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0) + db.fileControl('main', constants.SQLITE_FCNTL_DATA_VERSION, new Int32Array(1));
db.loadExtension('./extension', 'entry');
db.clearQueryCache();
const state: [string, number, boolean] = [db.filename, db.handle, db.inTransaction];

try {
  db.run('nothing');
} catch (error) {
  if (error instanceof SQLiteError) {
    const name: 'SQLiteError' = error.name;
    const parts: [string | undefined, number, number, string] = [error.code, error.errno, error.byteOffset, error.message];
  }
}

const binding: SQLQueryBindings[] = ['x', 1, 1n, true, null, new Float32Array(1), new ArrayBuffer(1), { a: 1, $b: null, ':c': new Uint8Array(1) }];
// @ts-expect-error: a Date is no value of SQLite
const noBinding: SQLQueryBindings = [new Date()];

{
  using scoped = new Database();
  using prepared = scoped.prepare('select 1');
}
db.close(true);
memory.close();
