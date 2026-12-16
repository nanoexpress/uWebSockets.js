/* The API of `bun:sqlite`, with its names, so that code typed for that module compiles against this one */

// @ts-ignore: an error where the program does not have the types of Node.js (@types/node); then serialize() gives any
import type { Buffer as NodeBuffer } from 'node:buffer';

/** What a parameter of a statement can be */
export type SQLQueryBindings =
  | string
  | bigint
  | number
  | boolean
  | null
  | ArrayBufferView
  | ArrayBufferLike
  | Record<string, string | bigint | number | boolean | null | ArrayBufferView | ArrayBufferLike>;

/** What a function of the user returns to SQLite. Nothing is NULL */
export type SQLFunctionResult = string | bigint | number | boolean | null | undefined | void | ArrayBufferView | ArrayBufferLike;

export interface DatabaseOptions {
  /** Only to read. The file has to be there */
  readonly?: boolean | undefined;
  /** To read and write, and to make the file if it is not there. That is the default */
  create?: boolean | undefined;
  /** To read and write. Alone it does not make the file */
  readwrite?: boolean | undefined;
  /** Integers come as `bigint`, and one that is too large for SQLite is a RangeError instead of cut off */
  safeIntegers?: boolean | undefined;
  /** Parameters by name are given without their prefix, and one that is missing is an error */
  strict?: boolean | undefined;
}

export interface FunctionOptions {
  /** It takes any number of arguments, not as many as `fn.length` says */
  varargs?: boolean | undefined;
  /** It returns the same for the same arguments, and can be used in an index */
  deterministic?: boolean | undefined;
  /** Not for use in views, triggers and the rest of the schema */
  directOnly?: boolean | undefined;
  /** Its arguments come with integers as `bigint` (default: the option of the database) */
  safeIntegers?: boolean | undefined;
}

export interface AggregateOptions<T = any> extends FunctionOptions {
  /** The accumulator of each group to start with, or a function that makes it (default: null) */
  start?: T | (() => T) | undefined;
  /** Called for each row. What it returns is the new accumulator, unless it is undefined */
  step: (accumulator: T, ...args: any[]) => T | void;
  /** Takes a row out again. With it the aggregate is also a window function */
  inverse?: ((accumulator: T, ...args: any[]) => T | void) | null | undefined;
  /** Makes the result of the accumulator (default: the accumulator itself) */
  result?: ((accumulator: T) => SQLFunctionResult) | null | undefined;
}

export type UpdateHook = (this: Database, database: Database, tableName: string, rowid: number | bigint, schemaName: string) => void;

/** What a statement that writes has done */
export interface Changes {
  /** The rows it inserted, updated or deleted, with those of its triggers */
  changes: number;
  /** The rowid of the last row that this database object inserted: a `bigint` under `safeIntegers` */
  lastInsertRowid: number | bigint;
}

export class Database {
  /** Opens a file, or a database in memory without a name or with `:memory:` */
  constructor(filename?: string, options?: number | DatabaseOptions);

  static open(filename: string, options?: number | DatabaseOptions): Database;

  /** A database in memory from what serialize() gave, or from the bytes of a file */
  static deserialize(serialized: ArrayBufferView | ArrayBufferLike, isReadOnly?: boolean): Database;
  static deserialize(serialized: ArrayBufferView | ArrayBufferLike, options?: Pick<DatabaseOptions, 'readonly' | 'strict' | 'safeIntegers'>): Database;

  /** SQLite is part of this package: it checks the path, loads nothing and returns false, like Bun on Linux */
  static setCustomSQLite(path: string): boolean;

  /** How many statements query() keeps (default: 20) */
  static MAX_QUERY_CACHE_SIZE: number;

  /** The name it was opened with */
  readonly filename: string;

  /** A number for this connection */
  readonly handle: number;

  readonly inTransaction: boolean;

  /** A statement, kept for the next query() with the same text */
  query<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>;

  /** A statement of its own each time */
  prepare<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string, params?: ParamsType): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]>;

  /** Runs one or more statements. Parameters are for the first one that has any */
  run<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType[]): Changes;
  /** The same as run() */
  exec<ParamsType extends SQLQueryBindings[]>(sql: string, ...bindings: ParamsType[]): Changes;

  /** A function that runs `insideTransaction` in a transaction, or in a savepoint when one is open. What it throws rolls
   * back. `deferred`, `immediate` and `exclusive` say how the transaction begins */
  transaction<A extends any[], T>(insideTransaction: (...args: A) => T): {
    (...args: A): T;
    deferred: (...args: A) => T;
    immediate: (...args: A) => T;
    exclusive: (...args: A) => T;
  };

  /** Defines a function for SQL */
  function(name: string, fn: (...args: any[]) => SQLFunctionResult): this;
  function(name: string, options: FunctionOptions, fn: (...args: any[]) => SQLFunctionResult): this;

  /** Defines an aggregate, and with `inverse` a window function, for SQL */
  aggregate<T = any>(name: string, options: AggregateOptions<T>): this;

  /** Called for each row that this connection inserts */
  get onInsert(): UpdateHook | null;
  set onInsert(hook: UpdateHook | null | undefined);
  get onUpdate(): UpdateHook | null;
  set onUpdate(hook: UpdateHook | null | undefined);
  get onDelete(): UpdateHook | null;
  set onDelete(hook: UpdateHook | null | undefined);

  /** The bytes of the file that the database would be */
  serialize(name?: string): NodeBuffer;

  loadExtension(extension: string, entryPoint?: string): void;

  fileControl(op: number, arg?: ArrayBufferView | number | null): number;
  fileControl(zDbName: string, op: number, arg?: ArrayBufferView | number | null): number;

  /** Finalizes the statements that query() keeps */
  clearQueryCache(): void;

  /** Statements of prepare() stay usable, and the file stays open until the last of them is gone. With `true` they are
   * finalized, and an error is thrown when something still runs */
  close(throwOnError?: boolean): void;
  // @ts-ignore: an error where the `lib` of the program is older than `using`
  [Symbol.dispose](): void;
}

export class Statement<ReturnType = unknown, ParamsType extends SQLQueryBindings[] = any[]> {
  /** Made by query() and prepare() only */
  constructor(nativeHandle: any);

  /** All rows as objects. Without arguments the values of the last call stay bound, here and in the other methods */
  all(...params: ParamsType): ReturnType[];
  /** The first row, or null */
  get(...params: ParamsType): ReturnType | null;
  /** The rows one after the other */
  iterate(...params: ParamsType): IterableIterator<ReturnType>;
  [Symbol.iterator](): IterableIterator<ReturnType>;
  /** Runs it without a look at its rows */
  run(...params: ParamsType): Changes;
  /** All rows as arrays */
  values(...params: ParamsType): Array<Array<string | bigint | number | Uint8Array | null>>;
  /** All rows as arrays of the bytes of each value */
  raw(...params: ParamsType): Array<Array<Uint8Array | null>>;

  /** The rows get the prototype of the class. Its constructor is not called */
  as<T = unknown>(Class: new (...args: any[]) => T): Statement<T, ParamsType>;

  /** Integers as `bigint` for this statement alone */
  safeIntegers(enabled: boolean): this;
  safeIntegers(): boolean;

  readonly columnNames: string[];
  readonly paramsCount: number;
  /** It returns rows */
  readonly reader: boolean;
  /** It writes nothing */
  readonly readonly: boolean;
  readonly isFinalized: boolean;
  /** The types of the values in the first row, for a statement that reads. It runs the statement */
  readonly columnTypes: Array<'INTEGER' | 'FLOAT' | 'TEXT' | 'BLOB' | 'NULL' | null>;
  /** The types that the columns have in CREATE TABLE. Known once the statement has run */
  readonly declaredTypes: Array<string | null>;

  finalize(): void;
  // @ts-ignore: an error where the `lib` of the program is older than `using`
  [Symbol.dispose](): void;

  /** The SQL with the values that are bound */
  toString(): string;
  toJSON(): { sql: string; isFinalized: boolean; paramsCount: number; columnNames: string[] };

  /** The object of the addon, whose members are not part of the API */
  readonly native: any;
}

/** What SQLite says is wrong */
export class SQLiteError extends Error {
  readonly name: 'SQLiteError';
  /** The extended result code */
  errno: number;
  /** Its name, like SQLITE_CONSTRAINT_UNIQUE */
  code?: string;
  /** Where in the SQL, in bytes, or -1 */
  readonly byteOffset: number;
}

/** Numbers of SQLite for the options of a Database, prepare() and fileControl() */
export namespace constants {
  const SQLITE_OPEN_READONLY: number;
  const SQLITE_OPEN_READWRITE: number;
  const SQLITE_OPEN_CREATE: number;
  const SQLITE_OPEN_DELETEONCLOSE: number;
  const SQLITE_OPEN_EXCLUSIVE: number;
  const SQLITE_OPEN_AUTOPROXY: number;
  const SQLITE_OPEN_URI: number;
  const SQLITE_OPEN_MEMORY: number;
  const SQLITE_OPEN_MAIN_DB: number;
  const SQLITE_OPEN_TEMP_DB: number;
  const SQLITE_OPEN_TRANSIENT_DB: number;
  const SQLITE_OPEN_MAIN_JOURNAL: number;
  const SQLITE_OPEN_TEMP_JOURNAL: number;
  const SQLITE_OPEN_SUBJOURNAL: number;
  const SQLITE_OPEN_SUPER_JOURNAL: number;
  const SQLITE_OPEN_NOMUTEX: number;
  const SQLITE_OPEN_FULLMUTEX: number;
  const SQLITE_OPEN_SHAREDCACHE: number;
  const SQLITE_OPEN_PRIVATECACHE: number;
  const SQLITE_OPEN_WAL: number;
  const SQLITE_OPEN_NOFOLLOW: number;
  const SQLITE_OPEN_EXRESCODE: number;
  const SQLITE_PREPARE_PERSISTENT: number;
  const SQLITE_PREPARE_NORMALIZE: number;
  const SQLITE_PREPARE_NO_VTAB: number;
  const SQLITE_FCNTL_LOCKSTATE: number;
  const SQLITE_FCNTL_GET_LOCKPROXYFILE: number;
  const SQLITE_FCNTL_SET_LOCKPROXYFILE: number;
  const SQLITE_FCNTL_LAST_ERRNO: number;
  const SQLITE_FCNTL_SIZE_HINT: number;
  const SQLITE_FCNTL_CHUNK_SIZE: number;
  const SQLITE_FCNTL_FILE_POINTER: number;
  const SQLITE_FCNTL_SYNC_OMITTED: number;
  const SQLITE_FCNTL_WIN32_AV_RETRY: number;
  const SQLITE_FCNTL_PERSIST_WAL: number;
  const SQLITE_FCNTL_OVERWRITE: number;
  const SQLITE_FCNTL_VFSNAME: number;
  const SQLITE_FCNTL_POWERSAFE_OVERWRITE: number;
  const SQLITE_FCNTL_PRAGMA: number;
  const SQLITE_FCNTL_BUSYHANDLER: number;
  const SQLITE_FCNTL_TEMPFILENAME: number;
  const SQLITE_FCNTL_MMAP_SIZE: number;
  const SQLITE_FCNTL_TRACE: number;
  const SQLITE_FCNTL_HAS_MOVED: number;
  const SQLITE_FCNTL_SYNC: number;
  const SQLITE_FCNTL_COMMIT_PHASETWO: number;
  const SQLITE_FCNTL_WIN32_SET_HANDLE: number;
  const SQLITE_FCNTL_WAL_BLOCK: number;
  const SQLITE_FCNTL_ZIPVFS: number;
  const SQLITE_FCNTL_RBU: number;
  const SQLITE_FCNTL_VFS_POINTER: number;
  const SQLITE_FCNTL_JOURNAL_POINTER: number;
  const SQLITE_FCNTL_WIN32_GET_HANDLE: number;
  const SQLITE_FCNTL_PDB: number;
  const SQLITE_FCNTL_BEGIN_ATOMIC_WRITE: number;
  const SQLITE_FCNTL_COMMIT_ATOMIC_WRITE: number;
  const SQLITE_FCNTL_ROLLBACK_ATOMIC_WRITE: number;
  const SQLITE_FCNTL_LOCK_TIMEOUT: number;
  const SQLITE_FCNTL_DATA_VERSION: number;
  const SQLITE_FCNTL_SIZE_LIMIT: number;
  const SQLITE_FCNTL_CKPT_DONE: number;
  const SQLITE_FCNTL_RESERVE_BYTES: number;
  const SQLITE_FCNTL_CKPT_START: number;
  const SQLITE_FCNTL_EXTERNAL_READER: number;
  const SQLITE_FCNTL_CKSM_FILE: number;
  const SQLITE_FCNTL_RESET_CACHE: number;
}

export default Database;
