import { createRequire } from 'node:module';

/* An import of it would be `exports.default` on Bun and all of `exports` on Node.js */
export const { Database, Statement, constants, SQLiteError } = createRequire(import.meta.url)('./index.js');
export default Database;
