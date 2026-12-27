/* The package where its addon does not load: musl libc, a Node.js or a platform it has no binary for, an x64
 * processor without AVX2. require() does not throw, its Express serves with node:http (app.listen() is Express's,
 * after one warning), and the uWS API keeps its names and kinds: what needs the addon throws with why it did not
 * load, the rest works as with the addon. Each case runs in a process of its own (this file, given the case): one
 * where loading a .node file fails as on musl (with a second copy of the package, which does not warn again), one as
 * on a processor without AVX2, one as on a glibc older than the addon's (through ESM), one with no binary next to
 * index.js (a copy of dist without them, as for a Node.js without one), one as on musl libc (where the package asks
 * for the binary for musl, none in that copy), and one with the addon, for what must not change. Express's suite
 * and the harness see the rest (run.js --no-addon, compat/run.js --no-addon).
 * Run under Node, after the build copied src to dist: node tests/express/no-addon.js */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const DIST = path.join(__dirname, '..', '..', 'dist');
const host = '127.0.0.1';
/* musl libc has a binary of its own, which index.js tells by the Node.js built for it: one without RTLD_DEEPBIND */
const MUSL = process.platform === 'linux' && !('RTLD_DEEPBIND' in os.constants.dlopen);
const BINARY = `uws_${process.platform}_${process.arch}${MUSL ? '_musl' : ''}_${process.versions.modules}.node`;

/* What dlopen says for the file it loads: on musl, on an x64 processor without AVX2, on a glibc older than the addon's */
const DLOPEN_ERRORS = {
    musl: (file) => `Error loading shared library ld-linux-x86-64.so.2: No such file or directory (needed by ${file})`,
    avx2: (file) => `${file}: CPU ISA level is lower than required`,
    glibc: (file) => `/lib/x86_64-linux-gnu/libc.so.6: version \`GLIBC_2.38' not found (required by ${file})`,
};

/* ---- a case: what the package does in this process ---- */

/* the names in order, as a namespace of ESM has them */
const kinds = (object) => Object.fromEntries(Object.keys(object).filter((key) => key !== 'default').sort()
    .map((key) => [key, typeof object[key] === 'number' ? object[key] : typeof object[key]]));

function thrownBy(f) {
    try {
        f();
        return 'nothing thrown';
    } catch (error) {
        return error.message;
    }
}

/* What the functions of the uWS API that need no server give */
function helpers(express) {
    const bytes = new TextEncoder().encode('bytes');
    const entities = ['', 'hello', 'héllo ☃', '😀', 'x\uD800', bytes, bytes.buffer, new DataView(bytes.buffer)];
    const multipart = '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\none\r\n'
        + '--b\r\nContent-Disposition: form-data; name="f"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\ntwo\r\n--b--\r\n';
    const schema = express.json.compile({ type: 'object', required: ['a'] });
    return {
        etag: entities.flatMap((entity) => [express.etag(entity), express.etag(entity, true)]),
        etagOfNumber: thrownBy(() => express.etag(1)),
        hmac: entities.map((entity) => express.hmac(entity, 'key') + express.hmac('data', entity)),
        hmacOfNumber: thrownBy(() => express.hmac(1, 'key')),
        hmacWithNumber: thrownBy(() => express.hmac('data', 1)),
        parts: express.getParts(multipart, 'multipart/form-data; boundary=b')
            .map((part) => [part.name, part.filename ?? null, part.type ?? null, Buffer.from(part.data).toString()]),
        json: [express.json.validate('{"a":[1,2]}'), express.json.validate('{'), schema('{"a":1}'), schema('{}'), schema.errors,
            express.json.get('{"a":{"b":2}}', '/a/b')],
        declarative: Buffer.from(new express.DeclarativeResponse().writeHeader('a', 'b').writeBody().end('x')).toString('hex'),
    };
}

/* uWS.readFile of a file, of a file larger than maxSize, of no file */
function readFiles(express) {
    const read = (file, maxSize) => new Promise((resolve) => express.readFile(file, maxSize, (error, data, stat) => resolve([
        error && error.code, data === undefined ? null : Buffer.from(data).equals(fs.readFileSync(file)), stat && stat.length, stat && stat[8],
    ])));
    return Promise.all([read(__filename, 1 << 20), read(__filename, 10), read(path.join(__dirname, 'no such file'), 10)]);
}

/* status, body, ETag and Content-Type of what a server answers */
function answers(port) {
    const ask = (method, pathname, body) => new Promise((resolve) => {
        const req = http.request({ host, port, method, path: pathname, agent: false, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve([res.statusCode, text.length > 100 ? text.length : text, res.headers.etag ?? null, res.headers['content-type'] ?? null]));
        });
        req.on('error', (error) => resolve(error.code));
        req.end(body);
    });
    return Promise.all([ask('GET', '/json'), ask('POST', '/echo', '{"a":[1,"two"]}'), ask('GET', '/file')]);
}

async function observe(spec) {
    const warnings = [];
    process.on('warning', (warning) => warnings.push([warning.code, warning.message, warning.detail]));
    const seen = {};
    const express = spec.esm ? (await import(pathToFileURL(spec.main.replace(/\.js$/, '.mjs')).href)).default : require(spec.main);
    if (spec.esm) seen.esmKinds = kinds(await import(pathToFileURL(spec.main.replace(/\.js$/, '.mjs')).href));
    const withoutAddon = Symbol.for('uWS.nodeHttpServer') in express;
    seen.withoutAddon = withoutAddon;
    seen.kinds = kinds(express);
    if (spec.main === path.join(DIST, 'index.js') && !withoutAddon) {
        const addon = require(path.join(DIST, BINARY));
        seen.needsAddon = Object.keys(addon).filter((key) => typeof addon[key] === 'function' && !['etag', 'getParts', 'hmac', 'readFile'].includes(key));
    }
    seen.thrown = Object.fromEntries(spec.needsAddon.map((name) => [name, thrownBy(() => express[name]())]));
    if (withoutAddon) seen.sslApp = thrownBy(() => express.SSLApp({}));
    seen.helpers = helpers(express);
    seen.fastETag = express.fastETag('hello');
    seen.readFile = await readFiles(express);
    const app = express();
    app.get('/json', (req, res) => res.json({ hello: 'world' }));
    app.post('/echo', express.json(), (req, res) => res.json(req.body));
    /* the checkout may be under a folder whose name starts with a dot */
    app.get('/file', (req, res) => res.sendFile(__filename, { dotfiles: 'allow' }));
    seen.warningsOnRequire = warnings.length;
    const nodeServer = http.createServer(app);
    await new Promise((resolve) => nodeServer.listen(0, host, resolve));
    seen.createServer = await answers(nodeServer.address().port);
    nodeServer.close();
    const response = await require('supertest')(app).get('/json');
    seen.supertest = [response.status, response.text];
    seen.warningsBeforeListen = warnings.length;
    if (withoutAddon) seen.listenUwsApp = thrownBy(() => app.listen({ any() {}, ws() {} }, 0));
    const server = await new Promise((resolve) => {
        const listening = app.listen(0, host, function () {
            resolve(this === listening ? listening : null);
        });
    });
    seen.server = server && { nodeHttp: server.constructor === http.Server, answers: await answers(server.address().port) };
    seen.warningsAfterListen = warnings.slice();
    /* on a port in use, the callback is given the error, as with Express */
    if (withoutAddon) seen.portInUse = await new Promise((resolve) => app.listen(server.address().port, host, (error) => resolve(error ? error.code : 'listening')));
    server.close();
    /* another copy of the package in the process, as from a second install of it */
    if (spec.secondCopy) {
        const copyServer = await new Promise((resolve) => {
            const listening = require(spec.secondCopy)().listen(0, host, () => resolve(listening));
        });
        seen.secondCopy = copyServer.constructor === http.Server;
        copyServer.close();
    }
    seen.warnings = warnings;
    return seen;
}

/* ---- the cases, and what each must show ---- */

const GENERAL = 'This version of uWS.js (v20.70.0) supports only Node.js versions 22, 24 and 26 on (glibc) Linux, macOS and Windows, on Tier 1 platforms (https://github.com/nodejs/node/blob/master/BUILDING.md#platform-list).';
const NO_AVX2 = 'uWebSockets.js cannot run here: on x64 it needs a processor with AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator), which this one or the virtual machine lacks.';
const WORKS = ' Its Express API works without the addon, served by node:http.';
const warningOf = (reason) => `uWebSockets.js does not serve with uWS: ${reason}. app.listen() serves with node:http instead.`;

let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

function run(spec, execArgv = []) {
    const child = spawnSync(process.execPath, [...execArgv, __filename, JSON.stringify(spec)], { encoding: 'utf8', timeout: 60000 });
    const last = child.stdout.trim().split('\n').pop();
    if (child.status !== 0 || !last) throw new Error(`the case ${spec.name} ended with ${child.status ?? child.signal}: ${child.stderr}`);
    return { seen: JSON.parse(last), stderr: child.stderr };
}

/* A case without the addon against the case with it: the same exports, helpers and answers; what needs the addon
 * throws message, the warning comes once, at the first app.listen(), with reason and detail */
function checkWithoutAddon(name, { seen, stderr }, withAddon, message, reason, detail) {
    check(`${name}: the exports have the names, kinds and values they have with the addon`, seen.kinds, withAddon.kinds);
    for (const [key, thrown] of Object.entries(seen.thrown)) check(`${name}: uWS.${key}() throws why`, thrown, message);
    check(`${name}: SSLApp() throws why`, seen.sslApp, message);
    check(`${name}: app.listen(uwsApp, ...) throws why`, seen.listenUwsApp, message);
    check(`${name}: etag, hmac, getParts, the JSON functions and DeclarativeResponse give what they give with the addon`, seen.helpers, withAddon.helpers);
    check(`${name}: fastETag gives the tag of etag, the faster there`, seen.fastETag, withAddon.helpers.etag[3]);
    check(`${name}: readFile reads, stats and fails as with the addon`, seen.readFile, withAddon.readFile);
    check(`${name}: http.createServer(app) answers as the addon's server`, seen.createServer, withAddon.server.answers);
    check(`${name}: supertest(app)`, seen.supertest, withAddon.supertest);
    check(`${name}: no warning on require(), express(), http.createServer(app) and supertest(app)`, [seen.warningsOnRequire, seen.warningsBeforeListen], [0, 0]);
    check(`${name}: app.listen() is a server of node:http, given to its callback as this`, seen.server && seen.server.nodeHttp, true);
    check(`${name}: app.listen() answers as the addon's server`, seen.server && seen.server.answers, withAddon.server.answers);
    check(`${name}: the warning at the first app.listen()`, seen.warningsAfterListen, [['UWS_NO_ADDON', warningOf(reason), detail]]);
    check(`${name}: on a port in use, the callback of app.listen() is given the error`, seen.portInUse, 'EADDRINUSE');
    check(`${name}: no second warning`, seen.warnings.length, 1);
    check(`${name}: the warning printed once`, stderr.split('[UWS_NO_ADDON]').length - 1, 1);
}

function main() {
    const main = path.join(DIST, 'index.js');
    const addonFile = path.join(DIST, BINARY);

    const withAddon = run({ name: 'with the addon', main, needsAddon: [] });
    const { needsAddon } = withAddon.seen;
    check('with the addon: nothing of the fallback, no warning', [withAddon.seen.withoutAddon, withAddon.seen.warnings, withAddon.stderr], [false, [], '']);
    check('with the addon: app.listen() is the layer\'s server', withAddon.seen.server && withAddon.seen.server.nodeHttp, false);
    check('with the addon: fastETag', withAddon.seen.fastETag, 'W/"5-26c7827d889f6da3"');
    check('with the addon: its uWS functions are there', needsAddon.length > 20 && needsAddon.includes('App') && needsAddon.includes('us_listen_socket_close'), true);
    check('with the addon: http.createServer(app) answers as app.listen()', withAddon.seen.createServer, withAddon.seen.server.answers);

    /* a copy of dist without the binaries: require() finds none for this Node.js */
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'no-addon-'));
    try {
        fs.cpSync(DIST, copy, { recursive: true, filter: (file) => !file.endsWith('.node') });

        const musl = run({ name: 'musl', main, needsAddon, dlopen: 'musl', secondCopy: path.join(copy, 'index.js') });
        const muslCause = `Error: ${DLOPEN_ERRORS.musl(addonFile)}`;
        checkWithoutAddon('dlopen fails as on musl', musl, withAddon.seen, `${GENERAL}${WORKS}\n\n${muslCause}`, 'it has no binary for musl libc', muslCause);
        check('dlopen fails as on musl: a second copy of the package serves with node:http, without a second warning', musl.seen.secondCopy, true);

        const avx2 = run({ name: 'avx2', main, needsAddon, dlopen: 'avx2' });
        const avx2Cause = `Error: ${DLOPEN_ERRORS.avx2(addonFile)}`;
        checkWithoutAddon('dlopen fails as without AVX2', avx2, withAddon.seen, `${NO_AVX2}${WORKS}\n\n${avx2Cause}`, 'this processor lacks AVX2', avx2Cause);

        const noBinary = run({ name: 'no binary', main: path.join(copy, 'index.js'), needsAddon });
        const thrown = noBinary.seen.thrown.App;
        const missing = `Error: Cannot find module './${BINARY}'`;
        check('no binary: the error starts as the general one, with the cause', thrown.startsWith(`${GENERAL}${WORKS}\n\n${missing}`), true);
        checkWithoutAddon('no binary', noBinary, withAddon.seen, thrown, `it has no binary for Node.js ${process.versions.node} on ${process.platform} ${process.arch}${MUSL ? ' musl' : ''}`, missing);

        /* as on musl libc, where the binary for glibc crashes inside dlopen if gcompat is installed: the package asks
         * for the binary for musl, and not for that one */
        if (process.platform === 'linux' && !MUSL) {
            const muslLibc = run({ name: 'musl libc', main: path.join(copy, 'index.js'), needsAddon, musl: true });
            const forMusl = `Error: Cannot find module './uws_linux_${process.arch}_musl_${process.versions.modules}.node'`;
            check('musl libc: require() asks for the binary for musl', muslLibc.seen.thrown.App.startsWith(`${GENERAL}${WORKS}\n\n${forMusl}`), true);
            checkWithoutAddon('musl libc, no binary for it', muslLibc, withAddon.seen, muslLibc.seen.thrown.App,
                `it has no binary for Node.js ${process.versions.node} on linux ${process.arch} musl`, forMusl);
        }
    } finally {
        fs.rmSync(copy, { recursive: true, force: true });
    }

    const esm = run({ name: 'esm', main, needsAddon, dlopen: 'glibc', esm: true });
    const glibcCause = `Error: ${DLOPEN_ERRORS.glibc(addonFile)}`;
    check('ESM (index.mjs) without the addon: the named exports are those of require()', esm.seen.esmKinds, withAddon.seen.kinds);
    checkWithoutAddon('ESM, dlopen fails as on an older glibc', esm, withAddon.seen, `${GENERAL}${WORKS}\n\n${glibcCause}`,
        `its binary for ${process.platform} ${process.arch} does not load here`, glibcCause);

    const silenced = run({ name: 'silenced', main, needsAddon, dlopen: 'glibc' }, ['--disable-warning=UWS_NO_ADDON']);
    /* listeners of 'warning' are still told, as of any warning --disable-warning names */
    check('--disable-warning=UWS_NO_ADDON: nothing printed, and app.listen() serves', [silenced.stderr, silenced.seen.server.answers],
        ['', withAddon.seen.server.answers]);

    if (failures > 0) {
        console.error(`${failures} tests failed`);
        process.exitCode = 1;
    } else {
        console.log('All tests of the package without its addon passed');
    }
}

if (process.argv.length > 2) {
    setTimeout(() => process.exit(2), 30000).unref();
    const spec = JSON.parse(process.argv[2]);
    if (spec.musl) {
        /* what index.js finds in a Node.js built for musl */
        const { RTLD_DEEPBIND, ...dlopen } = os.constants.dlopen;
        os.constants.dlopen = dlopen;
    }
    if (spec.dlopen) {
        process.dlopen = (module, file) => {
            throw new Error(DLOPEN_ERRORS[spec.dlopen](file));
        };
    }
    observe(spec).then((seen) => {
        console.log(JSON.stringify(seen));
        process.exit(0);
    });
} else {
    main();
}
