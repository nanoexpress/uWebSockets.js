/* uWS.sqlite: typed by the package @nanoexpress/sqlite where that is installed, and any where it is not. */
import uWS from 'uWebSockets.js';

const db = new uWS.sqlite.Database(':memory:', { strict: true });
const rows: unknown[] = db.query('select 1 as a').all();
const count: number = rows.length;
db.close();
console.log(count);
