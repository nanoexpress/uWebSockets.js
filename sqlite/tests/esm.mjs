/* What an import gives, on Node.js and on Bun: node sqlite/tests/esm.mjs */

import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';

import Default, { Database, Statement, SQLiteError, constants } from '../index.mjs';

const required = createRequire(import.meta.url)('../index.js');
assert.equal(Default, Database);
assert.deepEqual([Database, Statement, SQLiteError, constants], [required.Database, required.Statement, required.SQLiteError, required.constants]);
assert.deepEqual(new Database().query('select 1 as one').all(), [{ one: 1 }]);
console.log('ok  an import gives what require() gives');
