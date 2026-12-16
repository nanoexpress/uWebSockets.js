/* Compiles without the types of Node.js, and with an old `lib` */
import sqlite, { Database, constants } from '@nanoexpress/sqlite';

const db = new sqlite(':memory:', { strict: true });
const row = db.query<{ a: number }, []>('select 1 as a').get();
const a: number = row === null ? constants.SQLITE_OPEN_CREATE : row.a;
const image = new Database().serialize();
Database.deserialize(image).close();
