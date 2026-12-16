/* express.static() on a folder that changes, the layer against Express (express@5.3.0 with its serve-static and send):
 *   between  random changes of the folder (files, folders and links made, removed, renamed, put in the place of one another,
 *            the folder itself too), one after the other without a pause, then at once the same requests to both: the
 *            same status, headers but Date, bytes, or for what comes to next(): the same error with all its properties,
 *            in the async context of the call, and after what the caller did next or, where it is, before
 *   during   paths that another thread changes on and on while requests for them run, each change one call to the
 *            kernel: every answer is one of a state that the path had between the request and its answer. The layer, and
 *            Express too, to see that it is so there
 * STATIC_CHANGES (default 6000) is the number of requests of each, STATIC_SEED (default 1) the seed, TMPDIR says on which
 * file system. The layer is the one of dist/index.js or of --target <index.js>; --against <index.js> has another build of
 * it in the place of Express. Run with Node and with Bun. */

'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Worker, isMainThread, workerData } = require('worker_threads');
const diff = require('./files/differential');

const argument = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const EXPRESS = require.resolve('express', { paths: [path.join(__dirname, '..')] });
const BUN = process.versions.bun !== undefined;
const REQUESTS = Number(process.env.STATIC_CHANGES || 6000);
const SEED = Number(process.env.STATIC_SEED || 1);

/* ---- the servers ---- */

const OPTIONS = [
    undefined, {}, { extensions: ['html', 'txt'] }, { index: false }, { index: ['a', 'index.html'], extensions: ['html'] }, { redirect: false },
    { dotfiles: 'allow' }, { dotfiles: 'deny' }, { fallthrough: false }, { fallthrough: false, extensions: ['txt'], redirect: false },
    { setHeaders: (res, file, stat) => res.set('X-File', encodeURIComponent(`${file} ${stat.size}`)) }, { maxAge: '1d', immutable: true, etag: false },
];

/* Each of OPTIONS on the folder, chosen by the header X-Case, and behind it what next() gets, told in the header X-Next */
function serveFolder(express, root) {
    const app = express();
    const als = new AsyncLocalStorage();
    /* With the addon next() comes after an immediate of the caller always, from the callback of fs.stat() nearly always */
    const late = !BUN && express.App !== undefined && !(Symbol.for('uWS.nodeHttpServer') in express);
    const statics = OPTIONS.map((options) => express.static(root, options));
    const folder = (req, res, next) => {
        const seen = [];
        const store = {};
        als.run(store, () => statics[Number(req.get('X-Case')) || 0](req, res, (err) => {
            req.told = { order: seen.filter((what) => what !== 'immediate').join(), context: als.getStore() === store };
            req.late = seen.length === 4;
            next(err);
        }));
        seen.push('caller');
        process.nextTick(() => seen.push('tick'));
        Promise.resolve().then(() => seen.push('promise'));
        setImmediate(() => seen.push('immediate'));
    };
    app.use('/on', folder).use(folder);
    const tell = (req, res, err) => {
        const error = err && { name: err.name, type: err.constructor.name, message: err.message, stack: String(err.stack).split('\n')[0], ...err };
        if (late && !err && req.told.order !== '' && !req.late) throw new Error('next() before an immediate of the caller');
        res.set('X-Next', encodeURIComponent(JSON.stringify({ ...req.told, url: req.url, error })));
        /* also in the place of the length of a file that was gone when it was opened. Bun adds a type of its own to none */
        res.set({ 'Content-Type': 'text/plain', 'Content-Length': '4' });
        res.status(err ? err.status || 500 : 404).end('next');
    };
    app.use((req, res) => tell(req, res));
    app.use((err, req, res, next) => tell(req, res, err));
    const server = app.listen(0, '127.0.0.1', () => console.log(`listening ${server.address().port}`));
}

if (isMainThread && process.argv[2] === '--serve') {
    serveFolder(require(process.argv[3]), process.argv[4]);
    process.stdin.resume().on('end', () => process.exit(0));
    return;
}

function remove(folder) {
    try {
        fs.rmSync(folder, { recursive: true, force: true });
    } catch {
        /* one in it that may not be listed, see changes.closed */
        spawnSync('chmod', ['-R', 'u+rwx', folder]);
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

/* The same in a process of its own: { port, close } */
function start(main, root) {
    const server = spawn(process.execPath, [__filename, '--serve', main, root], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, NODE_ENV: 'test' } });
    return new Promise((resolve, reject) => {
        server.on('exit', (code) => reject(new Error(`the server of ${main} exited with ${code}`)));
        server.stdout.on('data', (chunk) => {
            const port = /listening (\d+)/.exec(chunk);
            if (port) resolve({ port: Number(port[1]), close: () => server.stdin.end() });
        });
    });
}

/* ---- changes between requests ---- */

const NAMES = ['a', 'b', 'c', 'a.html', 'b.txt', 'index.html', '.d', 'ü x'];
/* Bun.serve resolves the dots in a target itself */
const ODD_TARGETS = ['/', '', '//a', '/a%00', '/%', '/a%5cb', '/a//b', '/' + 'x'.repeat(300), '/' + 'a/'.repeat(2100),
    ...(BUN ? [] : ['/a/../b', '/%2e%2e/outside/a', '/../outside/a', '/./a'])];

async function between(ports, base, root) {
    const rand = diff.random(SEED);
    const aside = path.join(base, 'aside');
    const away = path.join(base, 'away');
    fs.mkdirSync(path.join(base, 'outside'));
    fs.writeFileSync(path.join(base, 'outside', 'a'), 'outside');
    /* the paths of the last changes, which most requests are for */
    const touched = [];
    const touch = (at) => {
        touched[rand.int(6)] = path.relative(root, at);
        return at;
    };
    const any = () => touch(path.join(root, ...Array.from({ length: 1 + rand.int(3) }, () => rand.pick(NAMES))));
    /* one of what there is, if any */
    const there = (depth = 1 + rand.int(3)) => {
        let at = root;
        try {
            for (; depth > 0; depth--) at = path.join(at, rand.pick(fs.readdirSync(at)));
        } catch { /* a file, or an empty or closed folder */ }
        return at === root ? any() : touch(at);
    };
    let serial = 0;
    const content = () => `${++serial} `.repeat(rand.pick([0, 1, 1, 1, 100, 20000]));
    const link = (at) => fs.symlinkSync(rand.pick([() => path.relative(path.dirname(at), there()) || '.', there, () => 'nowhere', () => path.basename(at),
        () => path.join(base, 'outside'), () => '..'])(), at);
    /* the descriptor of a file or folder that may not be read, until the next change, wherever it is then */
    let closed;
    const open = () => {
        if (closed === undefined) return;
        fs.fchmodSync(closed, 0o755);
        fs.closeSync(closed);
        closed = undefined;
    };
    const changes = {
        write: (at = there()) => fs.writeFileSync(at, content()),
        fill: (at = any()) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, content()); },
        folder: () => fs.mkdirSync(any(), { recursive: true }),
        remove: () => fs.rmSync(there(), { recursive: true, force: true }),
        rename: () => fs.renameSync(there(), rand.chance(0.3) ? there() : any()),
        link: () => link(any()),
        hardlink: () => fs.linkSync(there(), any()),
        putFile: () => { fs.writeFileSync(aside, content()); fs.renameSync(aside, there()); },
        putLink: () => { link(aside); fs.renameSync(aside, there()); },
        putFolder: (at = there()) => { fs.mkdirSync(aside); fs.writeFileSync(path.join(aside, rand.pick(NAMES)), content()); fs.rmSync(at, { recursive: true, force: true }); fs.renameSync(aside, at); },
        thereForAMoment: (at = any()) => { fs.writeFileSync(at, content(), { flag: 'wx' }); fs.unlinkSync(at); },
        awayForAMoment: (at = there()) => { fs.renameSync(at, aside); fs.renameSync(aside, at); },
        sameTimeAndSize: (at = there()) => { const { atime, mtime, size } = fs.statSync(at); fs.writeFileSync(at, 'x'.repeat(size)); fs.utimesSync(at, atime, mtime); },
        closed: () => { closed = fs.openSync(there(), 'r'); fs.fchmodSync(closed, 0); },
        rootAway: () => fs.renameSync(root, away),
        rootLink: () => { fs.renameSync(root, away); fs.symlinkSync('away', root); },
        rootFile: () => { fs.renameSync(root, away); fs.writeFileSync(root, content()); },
        rootBack: () => { if (!fs.existsSync(away)) return false; fs.rmSync(root, { recursive: true, force: true }); fs.renameSync(away, root); },
    };
    const kinds = Object.keys(changes);
    const often = ['write', 'write', 'fill', 'fill', 'fill', 'folder', 'remove', 'rename', 'link', 'putFile', 'putFile', 'putLink', 'putFolder', 'rootBack', 'rootBack', 'rootBack'];
    const done = Object.fromEntries(kinds.map((kind) => [kind, 0]));
    let tag = '';
    const request = () => {
        const name = rand.chance(0.4) ? path.relative(root, there(4)) : rand.pick([path.relative(root, any()), ...touched.filter((name) => name !== undefined)]);
        let target = '/' + name.split(path.sep).map(encodeURIComponent).join('/');
        if (rand.chance(0.15)) target += '/';
        else if (rand.chance(0.05)) target += '/a';
        /* to be found by options.extensions */
        else if (rand.chance(0.15)) target = target.replace(/\.(?:html|txt)$/, '');
        if (rand.chance(0.05)) target = rand.pick(ODD_TARGETS);
        if (rand.chance(0.1)) target += '?a=/b';
        const headers = [['X-Case', rand.int(OPTIONS.length)]];
        if (tag !== '' && rand.chance(0.1)) headers.push(['If-None-Match', tag]);
        if (rand.chance(0.05)) headers.push(['If-Modified-Since', new Date().toUTCString()]);
        if (rand.chance(0.05)) headers.push(['Range', 'bytes=0-1']);
        return diff.requestHead(rand.chance(0.1) ? 'HEAD' : rand.chance(0.03) ? 'POST' : 'GET', (rand.chance(0.2) ? '/on' : '') + target || '/', headers);
    };
    /* the layer has its header lines in another order. Under Bun, whose node:http sends a large file in chunks, without
     * those that say how the body is sent */
    const answer = ({ head, body }) => {
        const lines = head.slice(1).map((line) => line.replace(/^[^:]+/, (name) => name.toLowerCase())).sort();
        const bytes = lines.includes('transfer-encoding: chunked') ? diff.unchunked(body) : body;
        return [head[0], ...lines.filter((line) => !BUN || !/^(?:content-length|transfer-encoding):/.test(line)), '', bytes.toString('latin1')].join('\n');
    };
    const total = { requests: 0, changes: 0, failed: 0, differences: [], statuses: {} };
    while (total.requests < REQUESTS) {
        for (let left = 1 + rand.int(4); left > 0; left--) {
            const kind = rand.pick(rand.chance(0.75) ? often : kinds);
            open();
            try {
                if (changes[kind]() === false) continue;
                done[kind]++;
                total.changes++;
            } catch (err) {
                /* what cannot be done as the folder is */
                if (err.syscall === undefined) throw err;
                remove(aside);
            }
        }
        await Promise.all(Array.from({ length: 4 }, async () => {
            const head = request();
            const [mine, reference] = await Promise.all(ports.map(async (port) => answer(await diff.exchange(port, head))));
            total.requests++;
            const status = reference.split(' ')[1];
            total.statuses[status] = (total.statuses[status] || 0) + 1;
            if (status === '200' && rand.chance(0.2)) tag = /\netag: (.*)/.exec(reference)?.[1] ?? tag;
            if (mine !== reference && ++total.failed <= 10) {
                total.differences.push(`${head.replace(/\r\n(?:Host|Connection): [^\r]*/g, '').replace(/\r\n/g, ' | ')}\n    mine      ${preview(mine)}\n    reference ${preview(reference)}`);
            }
        }));
    }
    open();
    const never = kinds.filter((kind) => done[kind] === 0);
    if (never.length !== 0) total.differences.push(`changes that were never made: ${never.join()}`);
    return total;
}

const preview = (answer) => decodeURIComponent(answer.slice(0, 1500).replace(/%(?![0-9a-f]{2})/gi, '%25')).replace(/\n/g, '\n              ');

/* ---- changes during requests ---- */

/* The paths and the kinds of their states. Change n, from 1 on, is of path n % 4: to a file or a link to one, with n in it,
 * to a folder, a link to nothing, or nothing. The last path is in a folder that is a link, put in the place of the one before */
const PATHS = ['/p0', '/p1', '/deep/er/p2', '/current/p3'];
const FILE = 'file', NOTHING = 'nothing', FOLDER = 'folder', DANGLING = 'dangling';
/* what may follow: a folder can only be removed in one call, and be made only where nothing is */
const NEXT = {
    [NOTHING]: ['file', 'file', 'link', 'folder', 'dangling'],
    [FILE]: ['file', 'link', 'remove', 'remove', 'dangling'],
    [DANGLING]: ['file', 'link', 'remove'],
    [FOLDER]: ['remove'],
};
const text = (n) => String(n).padStart(9, '0');

function* states(seed) {
    const rand = diff.random(seed);
    const now = PATHS.map(() => NOTHING);
    for (let n = 1; ; n++) {
        const i = n % PATHS.length;
        const before = now[i];
        const how = i === 3 ? 'current' : rand.pick(NEXT[before]);
        now[i] = how === 'current' ? (n % 8 === 3 ? FILE : NOTHING) : how === 'remove' ? NOTHING : how === 'link' ? FILE : how;
        yield { n, i, how, before, state: now[i] === DANGLING ? NOTHING : now[i] };
    }
}

if (!isMainThread) {
    const { seed, base, root, shared } = workerData;
    const version = new Int32Array(shared);
    const rand = diff.random(seed + 1);
    const aside = path.join(base, 'aside-during');
    for (const { n, i, how, before, state } of states(seed)) {
        const at = path.join(root, PATHS[i]);
        let change;
        if (how === 'current') {
            fs.mkdirSync(path.join(base, 'releases', String(n)), { recursive: true });
            if (state === FILE) fs.writeFileSync(path.join(base, 'releases', String(n), 'p3'), text(n));
            fs.symlinkSync(path.join(base, 'releases', String(n)), aside);
            change = () => fs.renameSync(aside, path.join(root, 'current'));
        } else if (how === 'folder') {
            change = () => fs.mkdirSync(at);
        } else if (how === 'remove') {
            change = () => (before === FOLDER ? fs.rmdirSync(at) : fs.unlinkSync(at));
        } else {
            const file = path.join(base, how === 'link' ? `linked-${n}` : 'aside-during');
            if (how !== 'dangling') fs.writeFileSync(file, text(n));
            if (how !== 'file') fs.symlinkSync(how === 'link' ? file : 'nowhere', aside);
            change = () => fs.renameSync(aside, at);
        }
        /* odd while the change is made */
        Atomics.store(version, 0, 2 * n - 1);
        change();
        Atomics.store(version, 0, 2 * n);
        if (n > 64) fs.rmSync(path.join(base, how === 'current' ? `releases/${n - 64}` : `linked-${n - 64}`), { recursive: true, force: true });
        if (Atomics.load(version, 1) !== 0) return;
        if (rand.chance(0.5)) Atomics.wait(version, 2, 0, rand() * 0.6);
    }
}

async function during(port, base, root) {
    fs.mkdirSync(path.join(root, 'deep', 'er'), { recursive: true });
    fs.mkdirSync(path.join(base, 'releases', '0'), { recursive: true });
    fs.symlinkSync(path.join(base, 'releases', '0'), path.join(root, 'current'));
    const shared = new SharedArrayBuffer(12);
    const version = new Int32Array(shared);
    const worker = new Worker(__filename, { workerData: { seed: SEED, base, root, shared } });
    let died;
    worker.on('error', (err) => { died = err; });
    /* what each path was from each of its changes on */
    const history = PATHS.map(() => [{ n: 0, state: NOTHING }]);
    const source = states(SEED);
    let known = 0;
    const statesOf = (i, first, last) => {
        while (known < last) {
            const change = source.next().value;
            history[change.i].push(change);
            known = change.n;
        }
        const list = history[i];
        let from = list.length - 1;
        while (from > 0 && list[from].n > first) from--;
        return list.slice(from).filter((change) => change.n <= last);
    };
    const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    const get = (target) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: target, agent }, (response) => {
            let body = '';
            response.setEncoding('latin1').on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: response.statusCode, body }))
                .on('error', () => resolve({ status: response.statusCode, body: 'cut' }));
        }).on('error', reject);
    });
    const rand = diff.random(SEED + 2);
    const result = { requests: 0, wrong: [], failed: 0, kinds: {}, alone: 0 };
    let left = REQUESTS;
    await Promise.all(Array.from({ length: 8 }, async () => {
        while (left-- > 0 && !died) {
            const i = rand.int(PATHS.length);
            const first = Atomics.load(version, 0) >> 1;
            const { status, body } = await get(PATHS[i]);
            const possible = statesOf(i, first, (Atomics.load(version, 0) + 1) >> 1);
            const kind = status === 200 ? FILE : status === 301 ? FOLDER : status === 404 ? NOTHING : `status ${status}`;
            const was = (state) => possible.some((change) => change.state === state);
            /* Express opens the file that its stat told of: there may be a folder by then, which cannot be read */
            const right = kind === FILE ? possible.some(({ n, state }) => state === FILE && text(n) === body) : was(kind) || (status === 500 && was(FILE) && was(FOLDER));
            result.requests++;
            result.kinds[kind] = (result.kinds[kind] || 0) + 1;
            if (possible.length === 1) result.alone++;
            if (!right && ++result.failed <= 10) result.wrong.push(`${PATHS[i]} answered ${status} ${body.slice(0, 20)}, was ${possible.map(({ n, state }) => `${state} ${n}`).join(', ')}`);
        }
    }));
    Atomics.store(version, 1, 1);
    await new Promise((resolve) => (died ? resolve() : worker.once('exit', resolve)));
    if (died) result.wrong.push(`the thread that changes the paths: ${died.stack}`);
    result.changes = Atomics.load(version, 0) >> 1;
    agent.destroy();
    return result;
}

/* ---- */

async function main() {
    const layer = path.resolve(argument('--target') ?? path.join(__dirname, '../../../dist/index.js'));
    const against = argument('--against');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-static-changes-'));
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    const problems = [];
    const servers = [];
    const counts = (kinds) => Object.entries(kinds).map(([kind, n]) => `${kind}: ${n}`).join(', ');
    const ENGINE = BUN ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;
    try {
        for (const subject of [layer, against ? path.resolve(against) : EXPRESS]) servers.push(await start(subject, root));
        const a = await between(servers.map((server) => server.port), base, root);
        problems.push(...a.differences);
        console.log(`between: ${a.requests} requests after ${a.changes} changes, ${a.failed} differ (${counts(a.statuses)})`);
        for (const [name, server] of [['the layer', servers[0]], [against ? 'the other' : 'Express', servers[1]]]) {
            remove(root);
            remove(path.join(base, 'releases'));
            const b = await during(server.port, base, root);
            problems.push(...b.wrong.map((what) => `${name}: ${what}`));
            console.log(`during, ${name}: ${b.requests} requests during ${b.changes} changes, ${b.alone} of them while their path did not change, ${b.failed} answered as their path was not (${counts(b.kinds)})`);
        }
    } finally {
        for (const server of servers) server.close();
        remove(base);
    }
    for (const problem of problems) console.error(problem);
    console.log(`static-changes: ${problems.length ? 'FAIL' : 'PASS'}, seed ${SEED}, ${ENGINE}`);
    process.exitCode = problems.length ? 1 : 0;
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
