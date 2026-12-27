/* Runs the test suite of Express 5.3.0, unedited, against this package in place of express (dist/index.js,
 * which is the Express of dist/express next to uWS), served by uWS. Run it with the engine to test:
 * node tests/express/run.js, or bun tests/express/run.js.
 *
 *   run.js [filter] [--grep <pattern>] [--out <file>] [--jobs <n>] [--node-http] [--bridge] [--no-addon]
 *     filter       only the test files whose path (as test/app.use.js, test/acceptance/auth.js) contains it
 *     --grep       only the tests whose full title matches the pattern (mocha --grep)
 *     --out        where the failing tests go, one per line with the first line of their error
 *                  (default failures-<engine>.txt next to the checkout), for comparing runs
 *     --node-http  supertest as it is: it wraps the application in http.createServer, as with Express,
 *                  and uWS serves that server (src/express/take-over.js)
 *     --bridge     the same with UWS_NODE_HTTP=1: node:http serves, and the layer the requests of node:http
 *                  (src/express/node-http.js)
 *     --no-addon   no .node file loads, as on a system without a binary of the package: its Express serves
 *                  with node:http, app.listen() as Express's (src/index.js); supertest as with --node-http
 *
 * The first run fetches Express at tag v5.3.0 (its tests, their support files and the examples the
 * acceptance tests use) into the temporary directory and installs what package-lock.json pins (npm ci),
 * so that the references Express resolves are the same versions on every run. Not under
 * tests/express: send, behind res.sendFile() and express.static(), answers 404 for a path with a part
 * that starts with a dot, and a checkout may well be under one. src/index.js, src/bun.js and src/express
 * are copied to dist first, next to the addon built for this Node.
 *
 * Only module resolution is adapted: express as the tests and the examples require it (the package and
 * lib/express.js) resolves to this package, as when a package manager overrides express with it, and
 * lib/utils.js (for its list of methods, and its helpers) to that of the layer. supertest is given the
 * layer's server instead of wrapping the application in http.createServer, unless --node-http, --bridge or --no-addon.
 * Each test file runs in a process of its own */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawn, execFileSync } = require('child_process');

const VERSION = '5.3.0';
const HERE = __dirname;
const ROOT = path.join(HERE, '..', '..');
const SCRATCH = path.join(os.tmpdir(), 'uws-express-suite');
const EXPRESS = path.join(SCRATCH, `express-${VERSION}`);
const DIST = path.join(ROOT, 'dist');
const LAYER = path.join(DIST, 'express');
const FILE_TIMEOUT_MS = 120000;

const engine = process.versions.bun ? `bun${process.versions.bun.split('.')[0]}` : `node${process.versions.node.split('.')[0]}`;

function options(argv) {
    const result = { filter: '', grep: undefined, out: path.join(SCRATCH, `failures-${engine}.txt`), jobs: 4, child: undefined, nodeHttp: false, bridge: false, noAddon: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--grep') result.grep = argv[++i];
        else if (arg === '--out') result.out = path.resolve(argv[++i]);
        else if (arg === '--jobs') result.jobs = Number(argv[++i]);
        else if (arg === '--child') result.child = argv[++i];
        else if (arg === '--node-http') result.nodeHttp = true;
        else if (arg === '--bridge') result.nodeHttp = result.bridge = true;
        else if (arg === '--no-addon') result.noAddon = true;
        else result.filter = arg;
    }
    return result;
}

/* ---- the parent: fetch, install, run every file, report ---- */

function prepare() {
    if (!fs.existsSync(path.join(EXPRESS, 'test'))) {
        fs.mkdirSync(SCRATCH, { recursive: true });
        fs.rmSync(EXPRESS, { recursive: true, force: true });
        console.log(`fetching express v${VERSION}`);
        execFileSync('git', ['clone', '--quiet', '--depth', '1', '--branch', `v${VERSION}`, 'https://github.com/expressjs/express', EXPRESS], { stdio: 'inherit' });
    }
    if (!installedAsLocked()) {
        console.log('installing the modules of the suite, as package-lock.json pins them');
        execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', path.join(SCRATCH, 'npm-cache')], { cwd: HERE, stdio: 'inherit' });
    }
    fs.copyFileSync(path.join(ROOT, 'src', 'index.js'), path.join(DIST, 'index.js'));
    fs.copyFileSync(path.join(ROOT, 'src', 'bun.js'), path.join(DIST, 'bun.js'));
    fs.copyFileSync(path.join(ROOT, 'src', 'json.js'), path.join(DIST, 'json.js'));
    fs.rmSync(LAYER, { recursive: true, force: true });
    fs.cpSync(path.join(ROOT, 'src', 'express'), LAYER, { recursive: true });
}

/* Whether node_modules has every package at the version package-lock.json pins (npm keeps what it installed in
 * node_modules/.package-lock.json); an optional one npm could not install is not installed again on every run */
function installedAsLocked() {
    let installed;
    try {
        installed = JSON.parse(fs.readFileSync(path.join(HERE, 'node_modules', '.package-lock.json'), 'utf8')).packages;
    } catch (e) {
        return false;
    }
    const locked = require('./package-lock.json').packages;
    return Object.keys(locked).every((key) => key === '' || installed[key]?.version === locked[key].version
        || (locked[key].optional === true && installed[key] === undefined));
}

function testFiles(filter) {
    const list = (dir) => fs.readdirSync(path.join(EXPRESS, dir)).filter((f) => f.endsWith('.js')).sort().map((f) => `${dir}/${f}`);
    return [...list('test'), ...list('test/acceptance')].filter((f) => f.includes(filter));
}

function runFile(file, opts, folder) {
    return new Promise((resolve) => {
        const resultFile = path.join(folder, `${file.replace(/\W/g, '_')}.json`);
        const args = [__filename, '--child', file, '--out', resultFile];
        if (opts.grep !== undefined) args.push('--grep', opts.grep);
        if (opts.nodeHttp) args.push('--node-http');
        if (opts.noAddon) args.push('--no-addon');
        /* what the tests, the examples and the layer require by name (view engines) is found where the suite's modules are */
        const env = { ...process.env, NODE_PATH: [path.join(HERE, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };
        if (opts.bridge) env.UWS_NODE_HTTP = '1';
        const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
        let output = '';
        child.stdout.on('data', (d) => { output += d; });
        child.stderr.on('data', (d) => { output += d; });
        const timer = setTimeout(() => child.kill('SIGKILL'), FILE_TIMEOUT_MS);
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            let result;
            try {
                result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
                fs.rmSync(resultFile);
            } catch (e) {
                const reason = signal ? `killed by ${signal}` : `exited with ${code}`;
                const last = output.trim().split('\n').slice(-3).join(' | ');
                result = { passed: 0, failed: 1, pending: 0, failures: [{ title: `${file} (the file did not finish: ${reason})`, error: last }] };
            }
            resolve(result);
        });
    });
}

async function main(opts) {
    prepare();
    const files = testFiles(opts.filter);
    const results = new Array(files.length);
    /* the results of the files in a folder of this run's own: runs at the same time share SCRATCH, and those in
     * containers can have the same process id */
    const folder = fs.mkdtempSync(path.join(SCRATCH, 'results-'));
    let next = 0;
    const worker = async () => {
        while (next < files.length) {
            const i = next++;
            results[i] = await runFile(files[i], opts, folder);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.jobs) }, worker));
    fs.rmSync(folder, { recursive: true, force: true });

    const width = Math.max(...files.map((f) => f.length), 5);
    const line = (name, p, f, s) => `${name.padEnd(width)}  ${String(p).padStart(6)}  ${String(f).padStart(6)}  ${String(s).padStart(7)}`;
    console.log(line('file', 'passed', 'failed', 'pending'));
    const total = { passed: 0, failed: 0, pending: 0 };
    const failures = [];
    files.forEach((file, i) => {
        const r = results[i];
        console.log(line(file, r.passed, r.failed, r.pending));
        total.passed += r.passed;
        total.failed += r.failed;
        total.pending += r.pending;
        for (const failure of r.failures) failures.push(`${file} :: ${failure.title} :: ${failure.error}`);
    });
    console.log(line(`total (${engine})`, total.passed, total.failed, total.pending));
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, failures.join('\n') + (failures.length ? '\n' : ''));
    console.log(`failures: ${opts.out}`);
    process.exitCode = total.failed === 0 ? 0 : 1;
}

/* ---- a child: one file under mocha, with the module resolution of the layer ---- */

function adaptResolution(opts) {
    const layerOf = new Map([
        [path.join(EXPRESS, 'index.js'), path.join(DIST, 'index.js')],
        [path.join(EXPRESS, 'lib', 'express.js'), path.join(DIST, 'index.js')],
        [path.join(EXPRESS, 'lib', 'utils.js'), path.join(LAYER, 'utils.js')],
    ]);
    const supertest = path.join(HERE, 'supertest.js');
    process.env.EXPRESS_LAYER_SERVER = path.join(LAYER, 'server.js');
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, ...rest) {
        if (request === 'supertest' && !opts.nodeHttp && !opts.noAddon && parent && parent.filename && parent.filename.startsWith(EXPRESS)) return supertest;
        const file = resolve.call(this, request, parent, ...rest);
        return layerOf.get(file) ?? file;
    };
}

function child(opts) {
    if (opts.noAddon) process.dlopen = (module, filename) => {
        throw new Error(`${filename}: not loaded (--no-addon)`);
    };
    adaptResolution(opts);
    process.chdir(EXPRESS);
    require(path.join(EXPRESS, 'test', 'support', 'env.js'));
    const Mocha = require(require.resolve('mocha', { paths: [HERE] }));
    const result = { passed: 0, failed: 0, pending: 0, failures: [] };
    function Reporter(runner) {
        runner.on('pass', () => { result.passed++; });
        runner.on('pending', () => { result.pending++; });
        runner.on('fail', (test, err) => {
            result.failed++;
            const message = err && (err.message || String(err));
            result.failures.push({ title: test.fullTitle(), error: String(message).split('\n')[0] });
        });
    }
    const mocha = new Mocha({ reporter: Reporter, checkLeaks: true, grep: opts.grep });
    mocha.addFile(path.join(EXPRESS, opts.child));
    mocha.run(() => {
        fs.writeFileSync(opts.out, JSON.stringify(result));
        process.exit(0);
    });
}

const opts = options(process.argv.slice(2));
if (opts.child !== undefined) child(opts);
else main(opts);
