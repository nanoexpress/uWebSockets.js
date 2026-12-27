'use strict';

/* One scenario on one side: [COMPAT_TLS=1] [COMPAT_NO_ADDON=1] node|bun lib/child.js <scenario file> <express> [<transcript file>]
 * <express> is what 'express' is in this process: "express" for the reference (Express 5.3.0 as
 * installed in tests/express), else the file of the target, the package's main. As with a package
 * manager override, every require('express') and import 'express' gets it, in the scenario and in
 * any middleware; an import gets the .mjs next to the main when there is one, as the package's
 * exports map has it. Only the target's own files are left to the usual resolution: an unfinished
 * layer has stand-ins there that find the npm modules through the installed Express. The transcript
 * (JSON) goes to the file, or to stdout. The working directory is $COMPAT_SCRATCH, or a temporary
 * folder made for the run and removed after it */

const environment = require('./environment');

environment.install();

/* With COMPAT_NO_ADDON=1 (run.js --no-addon) no .node file loads, as on a system without a binary of the package */
if (process.env.COMPAT_NO_ADDON === '1') process.dlopen = (module, filename) => {
    throw new Error(`${filename}: not loaded (--no-addon)`);
};

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { pathToFileURL } = require('url');
const { Toolkit } = require('./toolkit');
const { serialize } = require('./serialize');

const SCENARIO_TIMEOUT_MS = 20000;
const REFERENCE = require.resolve('express', { paths: [path.join(__dirname, '..', '..')] });

const [scenarioArg, expressArg, transcriptFile] = process.argv.slice(2);
const scenarioFile = path.resolve(scenarioArg);
const main = expressArg === 'express' ? REFERENCE : path.resolve(expressArg);
const mjs = main.replace(/\.c?js$/, '.mjs');
const esmMain = main !== REFERENCE && fs.existsSync(mjs) ? mjs : main;
const targetDir = path.dirname(main) + path.sep;

/* With COMPAT_TLS=1 (run.js --tls) t.listen() serves over TLS: the reference on https.createServer({ key, cert },
 * app), as its app.listen() serves on http.createServer, the target as the package serves over TLS, on
 * app.listen(express.SSLApp({ key_file_name, cert_file_name }), ...), or with COMPAT_CREATE_SERVER (--node-http) or
 * COMPAT_NO_ADDON (--no-addon) on https.createServer as the reference. The certificate is one of tests/tls/ */
const TLS_KEY = path.join(__dirname, '..', '..', '..', 'tls', 'a.test-key.pem');
const TLS_CERT = path.join(__dirname, '..', '..', '..', 'tls', 'a.test.pem');

/* args end with the callback */
function listenOverTls(app, args) {
    if (main === REFERENCE || process.env.COMPAT_CREATE_SERVER !== undefined || process.env.COMPAT_NO_ADDON !== undefined) {
        const server = require('https').createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) }, app);
        server.once('error', args[args.length - 1]);
        return server.listen(...args);
    }
    return app.listen(require(main).SSLApp({ key_file_name: TLS_KEY, cert_file_name: TLS_CERT }), ...args);
}

function overrideExpress() {
    if (process.versions.bun === undefined) {
        Module.registerHooks({
            resolve(specifier, context, nextResolve) {
                if (specifier !== 'express' || (context.parentURL && context.parentURL.startsWith(pathToFileURL(targetDir).href))) {
                    return nextResolve(specifier, context);
                }
                const file = context.conditions.includes('require') ? main : esmMain;
                return { url: pathToFileURL(file).href, shortCircuit: true };
            },
        });
        return;
    }
    /* Bun: require goes through _resolveFilename; an import of express lands on the installed one,
     * whose source then becomes the target's ESM entry */
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, ...rest) {
        const inTarget = parent && parent.filename && parent.filename.startsWith(targetDir);
        return request === 'express' && !inTarget ? main : resolve.call(this, request, parent, ...rest);
    };
    if (main !== REFERENCE) {
        const escaped = REFERENCE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        Bun.plugin({
            name: 'express override',
            setup(build) {
                build.onLoad({ filter: new RegExp(`^${escaped}$`) }, () => ({
                    contents: `export * from ${JSON.stringify(esmMain)}; export { default } from ${JSON.stringify(esmMain)};`,
                    loader: 'js',
                }));
            },
        });
    }
}

const dir = process.env.COMPAT_SCRATCH || fs.mkdtempSync(path.join(os.tmpdir(), 'compat-'));
/* where libraries put temporary files: random names are seeded, so two processes choose the same */
process.env.TMPDIR = dir;
process.chdir(dir);
overrideExpress();

const t = new Toolkit(dir, process.env.COMPAT_TLS === '1' ? listenOverTls : undefined);
let finished = false;

function errorValue(err) {
    return serialize(err instanceof Error ? err : new Error(String(err)));
}

process.on('uncaughtException', (err) => t.record('uncaught exception', errorValue(err)));
process.on('unhandledRejection', (err) => t.record('unhandled rejection', errorValue(err)));

/* Events already due (nextTick, immediates, short timers) are let in before the transcript is taken */
async function finish(error) {
    if (finished) return;
    finished = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const transcript = {
        scenario: scenarioArg,
        express: expressArg,
        engine: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
        ports: t.ports,
        exchanges: t.exchanges.map((entry) => entry ?? { kind: 'unfinished' }),
        records: t.records,
    };
    if (error !== undefined) transcript.error = errorValue(error);
    const json = JSON.stringify(transcript, null, 1);
    if (transcriptFile) fs.writeFileSync(transcriptFile, json);
    else process.stdout.write(json + '\n');
    t.close();
    if (!process.env.COMPAT_SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
    process.exit(0);
}

setTimeout(() => finish(new Error(`the scenario did not finish within ${SCENARIO_TIMEOUT_MS} ms`)), SCENARIO_TIMEOUT_MS);
Promise.resolve()
    .then(() => require(scenarioFile)(t))
    .then(() => finish(), (err) => finish(err));
