'use strict';

/* On Bun its own module, on Node.js the same API on the addon of this package */
module.exports = process.versions.bun ? require('bun:sqlite') : require('./lib/database.js');
