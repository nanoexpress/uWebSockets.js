'use strict';

/* The operations of the benchmark through the API of each subject. What an API has no word for is undefined */

const open = {
  /* bun:sqlite on Bun and this package on Node.js */
  sqlite(filename) {
    const { Database } = require('..');
    const db = new Database(filename);
    return {
      exec: (sql) => db.run(sql),
      runOnce: (sql, values) => db.run(sql, values),
      prepare: (sql) => db.prepare(sql),
      query: (sql) => db.query(sql),
      arrays: (sql) => { const statement = db.prepare(sql); return (...values) => statement.values(...values); },
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
    };
  },

  'node:sqlite'(filename) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(filename);
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.prepare(sql),
      arrays: (sql) => {
        const statement = db.prepare(sql);
        if (statement.setReturnArrays === undefined) return undefined;
        statement.setReturnArrays(true);
        return (...values) => statement.all(...values);
      },
      transaction: (fn) => {
        const begin = db.prepare('BEGIN'), commit = db.prepare('COMMIT');
        return (...args) => { begin.run(); const result = fn(...args); commit.run(); return result; };
      },
      close: () => db.close(),
    };
  },

  'better-sqlite3'(filename) {
    const Database = require(process.env.BETTER_SQLITE3);
    const db = new Database(filename, { nativeBinding: process.env.BETTER_SQLITE3_BINDING.replace('%abi%', process.versions.modules) });
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.prepare(sql),
      arrays: (sql) => { const statement = db.prepare(sql).raw(true); return (...values) => statement.all(...values); },
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
      takesPrefix: false,
    };
  },
};

module.exports = { open };
