/* uWS.sqlite: `bun:sqlite` itself on Bun, and on Node.js the package in ../sqlite, installed or not.
 * Run with both: node sqlite.js, bun sqlite.js. Installed only after `make sqlite_addon` */
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const uWS = require('../dist/index.js');

assert(!Object.keys(uWS).includes('sqlite'), 'what lists the exports does not load it');

if (process.versions.bun) {
    assert.strictEqual(uWS.sqlite, require('bun:sqlite'));
} else {
    assert.throws(() => uWS.sqlite, /uWS\.sqlite needs the package @nanoexpress\/sqlite, which is not installed: npm install @nanoexpress\/sqlite/);

    /* A folder of packages with it, as after npm install */
    const modules = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-sqlite-'));
    const run = (code) => execFileSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))}); ${code}`], { env: { ...process.env, NODE_PATH: modules } }).toString();
    try {
        fs.mkdirSync(path.join(modules, '@nanoexpress'));
        const installed = path.join(modules, '@nanoexpress', 'sqlite');
        const sqlite = path.join(__dirname, '..', 'sqlite');
        if (fs.existsSync(path.join(sqlite, 'dist'))) {
            fs.symlinkSync(sqlite, installed, 'junction');
            assert.strictEqual(run("console.log(JSON.stringify(new uWS.sqlite.Database().query('select 1 as a').all()), uWS.sqlite === require('@nanoexpress/sqlite'))"), '[{"a":1}] true\n');
            assert.strictEqual(run("console.log(Object.keys(require.cache).some((file) => /sqlite/.test(file)))"), 'false\n');
            fs.unlinkSync(installed);
        } else {
            console.log('sqlite/dist is not built: only without the package');
        }

        /* One that does not load is not one that is missing */
        fs.mkdirSync(installed);
        fs.writeFileSync(path.join(installed, 'index.js'), "require('./missing.js');");
        assert.match(run("try { uWS.sqlite; } catch (error) { console.log(error.message); }"), /^Cannot find module '.\/missing\.js'/);
    } finally {
        fs.rmSync(modules, { recursive: true });
    }
}
console.log('ok');
