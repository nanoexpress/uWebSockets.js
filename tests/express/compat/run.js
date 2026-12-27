/* Do unchanged Express applications behave the same on this package? Each scenario (an ordinary
 * Express program with its client, scenarios/<area>/<name>.js) runs twice, each time in a process of
 * its own: on the reference, Express 5.3.0 over node:http under Node, and on the target, this
 * package standing in for express. What the client observed and what the scenario recorded are
 * compared, with only the differences of lib/normalize.js accepted. Nothing is stored: the
 * reference runs every time. What the package does differently and knows of is in known.js, each
 * difference with its reason, the scenarios it shows in and the lines of lib/compare.js it explains:
 * a scenario fails on a line no known difference explains, and on a known difference it no longer
 * shows.
 *
 *   node tests/express/compat/run.js [--target <file>] [--engine node|bun] [--tls] [--create-server] [--node-http] [--no-addon] [--only <text>] [--list] [--verbose]
 *     --target  the package's main (default dist/index.js, the package as built); "express" puts the
 *               reference on both sides, where every scenario must pass (the check of the scenarios)
 *     --engine  what runs the target (default node; under Bun the package serves with src/bun.js)
 *     --tls     t.listen() serves over TLS and the client speaks TLS to it: the reference on
 *               https.createServer, the target on app.listen(express.SSLApp(...)) (lib/child.js)
 *     --create-server  the target's t.listen() serves with http.createServer(app), as Express's listen() does, and uWS
 *               serves that server (src/express/take-over.js)
 *     --node-http  the same with UWS_NODE_HTTP=1 (with --tls, https.createServer): node:http serves, and the layer
 *               the requests of node:http (src/express/node-http.js); known.js is about uWS and is not used
 *     --no-addon  the target loads no .node file, as on a system without a binary of the package: t.listen() is
 *               its app.listen(), Express's on node:http (with --tls, https.createServer as the reference), with
 *               the warning Express does not give disabled (--disable-warning=UWS_NO_ADDON); known.js is about
 *               uWS and is not used
 *     --only    the scenarios whose name (area/name) contains the text
 *     --list    the names of the scenarios
 *     --verbose every difference of every scenario, each with the known difference that explains it
 *
 * Install the reference first: cd tests/express && npm install --ignore-scripts. One line per failing
 * scenario with its first unexplained difference, and one per known difference gone, then a summary;
 * the exit code is 1 when one failed. To see a whole transcript, run one side by hand (COMPAT_TLS=1 for --tls):
 *   NODE_PATH=tests/express/node_modules node tests/express/compat/lib/child.js <scenario> <express|file> */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { normalize } = require('./lib/normalize');
const { compare } = require('./lib/compare');
const KNOWN = require('./known');

const HERE = __dirname;
const CHILD = path.join(HERE, 'lib', 'child.js');
const SCENARIOS = path.join(HERE, 'scenarios');
const MODULES = path.join(HERE, '..', 'node_modules');
const JOBS = 4;
const CHILD_TIMEOUT_MS = 40000;

function options(argv) {
    const result = { target: path.join(HERE, '..', '..', '..', 'dist', 'index.js'), engine: 'node', tls: false, createServer: false, nodeHttp: false, noAddon: false, only: '', list: false, verbose: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--target') result.target = argv[++i] === 'express' ? 'express' : path.resolve(argv[i]);
        else if (arg === '--engine') result.engine = argv[++i];
        else if (arg === '--tls') result.tls = true;
        else if (arg === '--create-server') result.createServer = true;
        else if (arg === '--node-http') result.createServer = result.nodeHttp = true;
        else if (arg === '--no-addon') result.noAddon = true;
        else if (arg === '--only') result.only = argv[++i];
        else if (arg === '--list') result.list = true;
        else if (arg === '--verbose') result.verbose = true;
        else throw new Error(`unknown argument ${arg}`);
    }
    if (result.engine !== 'node' && result.engine !== 'bun') throw new Error('--engine is node or bun');
    /* a server of node:https, and one under Bun, stays with that */
    if (result.createServer && (result.tls || result.engine === 'bun')) result.nodeHttp = true;
    return result;
}

function scenarios(only) {
    const names = [];
    for (const area of fs.readdirSync(SCENARIOS).sort()) {
        for (const file of fs.readdirSync(path.join(SCENARIOS, area)).sort()) {
            if (file.endsWith('.js')) names.push(`${area}/${file.slice(0, -3)}`);
        }
    }
    return names.filter((name) => name.includes(only));
}

/* One side of a scenario: its transcript, or what happened instead */
function runChild(executable, name, express, dir, { tls, createServer, nodeHttp, noAddon }) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const out = `${dir}.json`;
    /* NODE_PATH: as if the package were installed as node_modules/express beside the modules of the
     * applications, where what it requires by name (a view engine) is found */
    const env = { ...process.env, COMPAT_SCRATCH: dir, NODE_PATH: MODULES };
    for (const variable of ['NODE_ENV', 'DEBUG', 'FORCE_COLOR', 'NODE_OPTIONS', 'COMPAT_TLS', 'COMPAT_CREATE_SERVER', 'COMPAT_NO_ADDON', 'UWS_NODE_HTTP']) delete env[variable];
    if (tls) env.COMPAT_TLS = '1';
    if (createServer) env.COMPAT_CREATE_SERVER = '1';
    if (nodeHttp) env.UWS_NODE_HTTP = '1';
    if (noAddon) env.COMPAT_NO_ADDON = '1';
    return new Promise((resolve) => {
        const args = [CHILD, path.join(SCENARIOS, `${name}.js`), express, out];
        if (noAddon) args.unshift('--disable-warning=UWS_NO_ADDON');
        const child = spawn(executable, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        const keep = (data) => {
            output = (output + data).slice(-4000);
        };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            try {
                resolve(JSON.parse(fs.readFileSync(out, 'utf8')));
            } catch {
                const how = signal ? `killed by ${signal}` : `exit code ${code}`;
                const last = output.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
                resolve({ crashed: `${how}: ${last}`, exchanges: [], records: [], ports: { server: [], client: [] } });
            }
            fs.rmSync(out, { force: true });
        });
    });
}

async function runScenario(name, opts, scratch) {
    const dir = path.join(scratch, name.replace('/', '__'));
    const reference = await runChild(process.execPath, name, 'express', dir, { tls: opts.tls });
    const target = await runChild(opts.engine === 'bun' ? 'bun' : process.execPath, name, opts.target, dir, opts);
    fs.rmSync(dir, { recursive: true, force: true });
    const [ref, tgt] = normalize(reference, target);
    if (ref.crashed !== undefined || ref.error !== undefined) {
        return { name, broken: `the scenario fails on the reference: ${ref.crashed ?? ref.error.message}` };
    }
    return { name, differences: compare(ref, tgt) };
}

/* The target must load before anything is compared */
function probe(opts) {
    if (opts.target === 'express') return null;
    if (!fs.existsSync(opts.target)) return `${opts.target} does not exist`;
    const run = spawnSync(opts.engine === 'bun' ? 'bun' : process.execPath, ['-e', `require(${JSON.stringify(opts.target)})()`], { encoding: 'utf8', timeout: 30000 });
    if (run.status === 0) return null;
    return (run.stderr || run.error?.message || '').trim().split('\n').filter((line) => /Error|error/.test(line))[0] || `exit code ${run.status}`;
}

const matches = (line, difference) => (typeof line === 'string' ? difference === line : line.test(difference));

/* The known differences that explain what differs: result.known[i] is the one of differences[i], or
 * null. A known difference none of whose lines shows in a scenario it lists is gone, as is a line of
 * it that shows in none of them; with the reference on both sides, nothing is known */
function explain(results, opts, all) {
    const major = Number(process.versions.node.split('.')[0]);
    const known = opts.target === 'express' || opts.nodeHttp || opts.noAddon ? [] : KNOWN.filter((entry) => entry.engines.includes(opts.engine) && (entry.nodes === undefined || entry.nodes.includes(major))
        && (entry.tls === undefined || entry.tls === opts.tls));
    const byName = new Map(results.map((result) => [result.name, result]));
    const gone = [];
    for (const result of results) result.known = result.broken ? [] : result.differences.map(() => null);
    for (const entry of known) {
        const unknown = entry.scenarios.filter((name) => !all.includes(name));
        if (unknown.length) gone.push(`"${entry.difference}" lists scenarios that do not exist: ${unknown.join(', ')}`);
        const shown = new Set();
        let ranAll = true;
        for (const name of entry.scenarios) {
            const result = byName.get(name);
            if (result === undefined || result.broken) {
                ranAll = false;
                continue;
            }
            let explained = 0;
            result.differences.forEach((difference, i) => {
                entry.lines.forEach((line, l) => {
                    if (!matches(line, difference)) return;
                    result.known[i] = entry;
                    shown.add(l);
                    explained++;
                });
            });
            if (explained === 0) gone.push(`${name}: "${entry.difference}" no longer shows`);
        }
        if (ranAll) {
            entry.lines.forEach((line, l) => {
                if (!shown.has(l)) gone.push(`"${entry.difference}": ${line} shows in none of its scenarios`);
            });
        }
    }
    return gone;
}

async function main() {
    const opts = options(process.argv.slice(2));
    const names = scenarios(opts.only);
    if (opts.list) {
        for (const name of names) console.log(name);
        return;
    }
    const problem = probe(opts);
    if (problem) {
        console.log(`the target does not load: ${problem}`);
        process.exitCode = 2;
        return;
    }
    const started = Date.now();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-express-compat-'));
    const results = new Array(names.length);
    let next = 0;
    const worker = async () => {
        while (next < names.length) {
            const i = next++;
            results[i] = await runScenario(names[i], opts, scratch);
        }
    };
    try {
        await Promise.all(Array.from({ length: JOBS }, worker));
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
    const gone = explain(results, opts, scenarios(''));
    let failed = 0;
    let differ = 0;
    for (const result of results) {
        if (result.broken) {
            failed++;
            console.log(`BROKEN ${result.name}: ${result.broken}`);
            continue;
        }
        if (opts.verbose && result.differences.length) {
            console.log(`DIFFERS ${result.name}`);
            result.differences.forEach((difference, i) => console.log(`    ${result.known[i] ? `[known: ${result.known[i].difference}]` : '[NEW]'} ${difference}`));
        }
        const unexplained = result.differences.filter((difference, i) => result.known[i] === null);
        if (unexplained.length) {
            failed++;
            const more = unexplained.length > 1 ? ` (+${unexplained.length - 1} more)` : '';
            console.log(`FAIL ${result.name}: ${unexplained[0]}${more}`);
        } else if (result.differences.length) {
            differ++;
        }
    }
    for (const line of gone) console.log(`GONE ${line}`);
    const target = opts.target === 'express' ? 'the reference' : path.relative(process.cwd(), opts.target) || opts.target;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const known = (differ ? `, ${differ} more only as known.js says` : '') + (gone.length ? `, ${gone.length} known differences gone` : '');
    const made = opts.createServer && !opts.nodeHttp ? ', with http.createServer(app)' : '';
    const served = `${opts.tls ? ' over TLS' : ''}${made}${opts.nodeHttp ? ', served by node:http' : ''}${opts.noAddon ? ', without the addon' : ''}`;
    console.log(`${names.length - failed - differ} of ${names.length} scenarios behave the same${known} (target ${target} on ${opts.engine}${served}, ${seconds} s)`);
    process.exitCode = failed === 0 && gone.length === 0 ? 0 : 1;
}

main();
