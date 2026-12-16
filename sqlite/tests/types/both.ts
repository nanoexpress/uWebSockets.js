/* What this package declares can stand wherever the types of Bun are expected, member by member */
import type * as bun from 'bun:sqlite';
import type * as here from '@nanoexpress/sqlite';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const holds = <T extends true>(): T | void => {};

/* The same names of everything */
holds<Same<keyof typeof here, keyof typeof bun>>();
holds<Same<keyof typeof here.constants, keyof typeof bun.constants>>();
holds<Same<keyof here.Database, keyof bun.Database>>();
holds<Same<keyof here.Statement, keyof bun.Statement>>();
holds<Same<keyof typeof here.Database, keyof typeof bun.Database>>();

/* What takes or returns objects of the classes is left to usage.ts: each class has its own */
type OfClasses = 'transaction' | 'function' | 'aggregate' | 'query' | 'prepare' | 'safeIntegers' | 'as' | 'onInsert' | 'onUpdate' | 'onDelete';
type Plain<T> = { [Key in Exclude<keyof T, OfClasses>]: T[Key] };
declare const database: Plain<here.Database>, statement: Plain<here.Statement<{ a: 1 }, [number]>>;
const ofDatabase: Plain<bun.Database> = database;
const ofStatement: Plain<bun.Statement<{ a: 1 }, [number]>> = statement;

/* What a program hands over, and what it gets back */
declare const given: [bun.DatabaseOptions, bun.FunctionOptions, bun.AggregateOptions<number>, bun.SQLQueryBindings, bun.SQLFunctionResult];
const taken: [here.DatabaseOptions, here.FunctionOptions, here.AggregateOptions<number>, here.SQLQueryBindings, here.SQLFunctionResult] = given;
declare const made: [here.Changes, here.SQLiteError];
const expected: [bun.Changes, bun.SQLiteError] = made;
