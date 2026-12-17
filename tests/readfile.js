/* uWS.readFile(path, maxSize, callback, missing): the stat of a file and, when it is a regular file of at most maxSize
 * bytes, its bytes, from one trip to the thread pool. Its errors are those the engine's fs gives for the same step (stat,
 * open), its stat the numbers of fs.Stats. missing is called instead where there is no file. Run with both engines:
 * node readfile.js, bun readfile.js. On Linux it also counts the descriptors of the process around 100,000 calls, errors
 * among them, and its memory; and as Node takes no trip there for what the kernel has in memory, all of this runs again
 * with the answers of other kernels and file systems (kernels below), where there is a C compiler */
const uWS = require('../dist/index.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { spawn, spawnSync } = require('child_process');

const bun = process.versions.bun !== undefined;
const linux = process.platform === 'linux';
const root = typeof process.getuid === 'function' && process.getuid() === 0;
/* A build with the address sanitizer keeps what is freed (its quarantine, 256 MB unless it is told otherwise), so its
 * memory grows whatever readFile() does */
const sanitized = /asan/.test(process.env.LD_PRELOAD ?? '') || process.env.ASAN_OPTIONS !== undefined;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

const read = (file, maxSize) => new Promise((resolve) => {
    let sync = true;
    uWS.readFile(file, maxSize, (error, data, stat) => resolve({ error, data, stat, sync }));
    sync = false;
});
const fsError = (fn, ...args) => new Promise((resolve) => fn(...args, (error, fd) => {
    if (typeof fd === 'number') fs.closeSync(fd);
    resolve(error);
}));

const FIELDS = ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks', 'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs'];
const TIMES = ['atime', 'mtime', 'ctime', 'birthtime'];

/* The numbers against fs.statSync of the file: the 14 of fs.Stats, then the nanoseconds of each time within its
 * second, which Bun only has to the microsecond. The access time is between those before and after the call where
 * reading moves it (and the stat is taken before the read) */
function checkStat(what, values, file, before) {
    check(`${what}: the stat is an Array of 18 numbers`, Array.isArray(values) && values.length === 18 && values.every((v) => typeof v === 'number'), true);
    if (!Array.isArray(values)) return;
    const stat = fs.statSync(file);
    check(`${what}: the stat has the numbers of fs.Stats`, FIELDS.filter((name, i) => name !== 'atimeMs' && !Object.is(values[i], stat[name])).join(), '');
    check(`${what}: the access time between those before and after`, before.atimeMs <= values[10] && values[10] <= stat.atimeMs, true);
    const big = fs.statSync(file, { bigint: true });
    const off = TIMES.filter((time, i) => {
        if (time === 'atime') return false;
        const ns = Number(big[time + 'Ns'] % 1000000000n);
        return bun ? Math.abs(values[14 + i] - ns) > 1000 : values[14 + i] !== ns;
    });
    check(`${what}: the stat has the nanoseconds of the times`, off.join(), '');
}

/* The error of uWS.readFile against the one the engine's fs gives for the step */
function checkError(what, error, expected) {
    check(`${what}: an Error`, error instanceof Error, true);
    if (!(error instanceof Error) || !(expected instanceof Error)) {
        check(`${what}: fs fails too`, expected instanceof Error, true);
        return;
    }
    for (const name of ['message', 'code', 'errno', 'syscall', 'path']) {
        check(`${what}: ${name} as fs has it`, error[name], expected[name]);
    }
    check(`${what}: its own properties as fs has them`, Object.keys(error).join(), Object.keys(expected).join());
    check(`${what}: its stack as fs has it`, String(error.stack).split('\n')[0], String(expected.stack).split('\n')[0]);
}

const text = (data) => Buffer.from(data).toString('latin1');

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-readfile-'));
    const at = (name) => path.join(dir, name);
    const write = (name, content) => fs.writeFileSync(at(name), content);
    try {
        write('hello.txt', 'Hello, World!');
        write('empty', '');
        const big = Buffer.alloc(1024 * 1024 + 7);
        for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
        write('big.bin', big);
        write('ünïcödé €.txt', 'unicode name');
        fs.mkdirSync(at('dir'));
        fs.symlinkSync(at('hello.txt'), at('link'));
        fs.symlinkSync(at('nowhere'), at('dangling'));
        fs.symlinkSync(at('loop-b'), at('loop-a'));
        fs.symlinkSync(at('loop-a'), at('loop-b'));

        let before = fs.statSync(at('hello.txt'));
        let r = await read(at('hello.txt'), 1024);
        check('a file: called back later, not within the call', r.sync, false);
        check('a file: no error', r.error, null);
        check('a file: its bytes, as an ArrayBuffer', r.data instanceof ArrayBuffer && text(r.data), 'Hello, World!');
        checkStat('a file', r.stat, at('hello.txt'), before);

        r = await read(at('hello.txt'), 13);
        check('a file of exactly maxSize: read', r.data && text(r.data), 'Hello, World!');
        before = fs.statSync(at('hello.txt'));
        r = await read(at('hello.txt'), 12);
        check('a file over maxSize: not read', r.data, undefined);
        check('a file over maxSize: no error', r.error, null);
        checkStat('a file over maxSize', r.stat, at('hello.txt'), before);
        r = await read(at('hello.txt'), 0);
        check('maxSize 0: a file not read', r.data, undefined);

        before = fs.statSync(at('empty'));
        r = await read(at('empty'), 0);
        check('an empty file, maxSize 0: an empty ArrayBuffer', r.data instanceof ArrayBuffer && r.data.byteLength, 0);
        checkStat('an empty file', r.stat, at('empty'), before);

        before = fs.statSync(at('big.bin'));
        r = await read(at('big.bin'), Infinity);
        check('1 MB and 7 bytes, maxSize Infinity: every byte', r.data !== undefined && Buffer.from(r.data).equals(big), true);
        checkStat('1 MB and 7 bytes', r.stat, at('big.bin'), before);

        r = await read(at('ünïcödé €.txt'), 1024);
        check('a name beyond ASCII: read', r.data && text(r.data), 'unicode name');

        before = fs.statSync(at('hello.txt'));
        r = await read(at('link'), 1024);
        check('a symbolic link: the file it points to', r.data && text(r.data), 'Hello, World!');
        checkStat('a symbolic link', r.stat, at('hello.txt'), before);

        /* forms: files beside a regular file that take its place */
        write('hello.txt.gz', 'gzipped');
        fs.mkdirSync(at('hello.txt.br'));
        fs.mkdirSync(at('dir.gz'));
        const withForms = (file, maxSize, forms) => new Promise((resolve) => {
            uWS.readFile(file, maxSize, (...args) => resolve(args), undefined, forms);
        });
        const gzBefore = fs.statSync(at('hello.txt.gz')), pathBefore = fs.statSync(at('hello.txt'));
        let f = await withForms(at('hello.txt'), 1024, ['.zst', '.br', '.gz']);
        check('forms: called back with five arguments', f.length, 5);
        check('forms: the first that is a regular file (not a missing one, nor a directory)', f[3], 2);
        check('forms: its bytes', f[1] && text(f[1]), 'gzipped');
        checkStat('forms: its stat', f[2], at('hello.txt.gz'), gzBefore);
        checkStat('forms: the stat of the path', f[4], at('hello.txt'), pathBefore);
        f = await withForms(at('hello.txt'), 0, ['.gz']);
        check('forms, maxSize 0: the form stated, not read', `${f[3]} ${f[1]} ${f[2] && f[2][8]}`, '0 undefined 7');
        f = await withForms(at('hello.txt'), 1024, ['.zst']);
        check('forms, none there: the file itself', `${f[3]} ${f[4]} ${f[1] && text(f[1])}`, '-1 undefined Hello, World!');
        f = await withForms(at('dir'), 1024, ['.gz']);
        check('forms of a directory: not looked for', `${f[3]} ${f[1]}`, '-1 undefined');
        f = await new Promise((resolve) => uWS.readFile(at('nothing'), 1024, () => resolve('callback'), () => resolve('missing'), ['.gz']));
        check('forms of a missing file: missing is called', f, 'missing');
        for (const [what, forms] of [['not an array', '.gz'], ['not strings', [1]], ['an empty suffix', ['']], ['a slash', ['/x']], ['a null byte', ['.g\0z']]]) {
            let thrown;
            try {
                uWS.readFile(at('hello.txt'), 1024, () => {}, undefined, forms);
            } catch (error) {
                thrown = error;
            }
            check(`forms, ${what}: a TypeError`, thrown instanceof TypeError, true);
        }
        fs.unlinkSync(at('hello.txt.gz'));
        fs.rmdirSync(at('hello.txt.br'));
        fs.rmdirSync(at('dir.gz'));

        before = fs.statSync(at('dir'));
        r = await read(at('dir'), 1024);
        check('a directory: no error', r.error, null);
        check('a directory: not read', r.data, undefined);
        checkStat('a directory', r.stat, at('dir'), before);

        if (process.platform !== 'win32') {
            r = await read('/dev/null', 1024);
            check('a character device: not opened, not read', r.data, undefined);
            check('a character device: its stat', r.stat && (r.stat[1] & fs.constants.S_IFMT), fs.constants.S_IFCHR);
            if (spawnSync('mkfifo', [at('fifo')]).status === 0) {
                /* opened, it would block a thread of the pool until a writer comes */
                r = await read(at('fifo'), 1024);
                check('a FIFO: not opened, not read', r.data, undefined);
                check('a FIFO: its stat', r.stat && (r.stat[1] & fs.constants.S_IFMT), fs.constants.S_IFIFO);
            }
        }

        const errors = [
            ['a missing file', at('missing')],
            ['a dangling symbolic link', at('dangling')],
            ['a path through a file', path.join(at('hello.txt'), 'x')],
            ['a name too long', at('x'.repeat(300))],
            ['a loop of symbolic links', at('loop-a')],
        ];
        for (const [what, file] of errors) {
            r = await read(file, 1024);
            checkError(what, r.error, await fsError(fs.stat, file));
            check(`${what}: no bytes, no stat`, r.data === undefined && r.stat === undefined, true);
        }

        if (!root && process.platform !== 'win32') {
            write('secret', 'no one may read this');
            fs.chmodSync(at('secret'), 0o000);
            before = fs.statSync(at('secret'));
            r = await read(at('secret'), 1024);
            checkError('a file that may not be read', r.error, await fsError(fs.open, at('secret'), 'r'));
            check('a file that may not be read: no bytes', r.data, undefined);
            checkStat('a file that may not be read: its stat all the same', r.stat, at('secret'), before);
            fs.mkdirSync(at('closed'));
            write('closed/inside', 'x');
            fs.chmodSync(at('closed'), 0o600);
            r = await read(at('closed/inside'), 1024);
            checkError('a file in a directory that may not be searched', r.error, await fsError(fs.stat, at('closed/inside')));
            fs.chmodSync(at('closed'), 0o700);
        }

        const throws = (what, args, message) => {
            let thrown;
            try {
                uWS.readFile(...args);
            } catch (e) {
                thrown = e;
            }
            check(`${what}: throws a TypeError`, thrown instanceof TypeError && thrown.message, message);
        };
        throws('a path that is not a string', [Buffer.from('x'), 1, () => {}], 'readFile: path must be a string');
        throws('a path with a null byte', [at('hello.txt') + '\0', 1, () => {}], 'readFile: path must not contain null bytes');
        throws('maxSize below 0', [at('hello.txt'), -1, () => {}], 'readFile: maxSize must be a number, 0 or more');
        throws('maxSize NaN', [at('hello.txt'), NaN, () => {}], 'readFile: maxSize must be a number, 0 or more');
        throws('maxSize as a string', [at('hello.txt'), '10', () => {}], 'readFile: maxSize must be a number, 0 or more');
        throws('no callback', [at('hello.txt'), 10], 'readFile: callback must be a function');
        throws('missing that is not a function', [at('hello.txt'), 10, () => {}, null], 'readFile: missing must be a function');

        const als = new AsyncLocalStorage();
        const stores = await Promise.all(['a', 'b', 'c'].map((store) => als.run(store, () => new Promise((resolve) => {
            uWS.readFile(at('hello.txt'), 1024, () => resolve(als.getStore()));
        }))));
        check('the callback runs in the async context of the call (AsyncLocalStorage)', stores.join(), 'a,b,c');
        const called = (file) => new Promise((resolve) => {
            let sync = true;
            uWS.readFile(file, 1024, (...args) => resolve(['callback', args[0] ? args[0].code : null].join()),
                (...args) => resolve(['missing', args.length, sync, als.getStore()].join()));
            sync = false;
        });
        /* missing when fs.stat says ENOENT, as Windows does of the last two; else the callback, with its code */
        const statSays = (file) => new Promise((resolve) => fs.stat(file, (error) => resolve(error?.code === 'ENOENT' ? 'missing,0,false,b' : `callback,${error ? error.code : ''}`)));
        for (const [what, file, expected] of [['a missing file', at('missing'), 'missing,0,false,b'], ['a dangling symbolic link', at('dangling'), 'missing,0,false,b'],
            ['a file', at('hello.txt'), 'callback,'], ['a directory', at('dir'), 'callback,'], ['a path through a file', at('hello.txt/x'), await statSays(at('hello.txt/x'))],
            ['a name too long', at('x'.repeat(300)), await statSays(at('x'.repeat(300)))]]) {
            check(`${what}, with missing: the one of the two that is called, and how`, await als.run('b', called, file), expected);
        }

        const many = await Promise.all(Array.from({ length: 1000 }, (_, i) => read(at(i % 2 ? 'hello.txt' : 'big.bin'), Infinity)));
        check('1000 at once: each its own file', many.every((r, i) => (i % 2 ? text(r.data) === 'Hello, World!' : r.data.byteLength === big.length)), true);

        await turns(at);
        await shapes(dir);
        await leaks(at);
        await exits(dir);
        await contexts(dir);
        await races(dir);
        await replaced(dir);
        await ways(at);
        if (process.env.KERNEL === undefined) await kernels(dir);
    } finally {
        if (fs.existsSync(at('closed'))) fs.chmodSync(at('closed'), 0o700);
        fs.rmSync(dir, { recursive: true, force: true });
    }

    if (failures) {
        console.error(`\n${failures} readFile tests failed`);
        process.exit(1);
    }
    console.log('\nAll readFile tests passed');
}

const gc = (() => {
    if (bun) return () => Bun.gc(true);
    require('v8').setFlagsFromString('--expose-gc');
    return require('vm').runInNewContext('gc');
})();

/* The descriptors of the process and its memory around 100,000 calls: reads, files too big, directories, missing
 * files, files that may not be opened */
async function leaks(at) {
    if (!linux) return;
    const descriptors = () => fs.readdirSync('/proc/self/fd').length;
    const paths = [at('hello.txt'), at('big.bin'), at('dir'), at('missing'), at('secret'), at('hello.txt/x')];
    const batch = async (count) => {
        let left = count;
        await Promise.all(Array.from({ length: 64 }, async (_, lane) => {
            while (left-- > 0) {
                const file = paths[(left + lane) % paths.length];
                if (left % 4) await read(file, 64 * 1024);
                else await new Promise((resolve) => uWS.readFile(file, 64 * 1024, resolve, resolve));
            }
        }));
    };
    await batch(20000);
    gc();
    const before = descriptors();
    const memory = process.memoryUsage().rss;
    await batch(100000);
    gc();
    await new Promise((resolve) => setTimeout(resolve, 50));
    gc();
    check('100,000 calls, errors among them: no descriptor left open', descriptors(), before);
    const grown = (process.memoryUsage().rss - memory) / 1048576;
    console.log(`  memory after 100,000 calls: ${grown.toFixed(1)} MB more than before them`);
    if (sanitized) console.log('Test skipped: 100,000 calls: memory does not grow with them (the address sanitizer keeps what is freed)');
    else check('100,000 calls: memory does not grow with them (under 32 MB)', grown < 32, true);
}

/* A handler goes on after readFile() and may count on the callback not having run before it and what it queued are
 * through, also when the file is in memory. Asked from a callback of the poll phase, as the handlers of a server are */
async function turns(at) {
    for (const [what, file, maxSize, missing] of [['a small file', 'hello.txt', 1024], ['its stat alone', 'hello.txt', 0], ['a missing file', 'missing', 1024],
        ['a missing file, with missing', 'missing', 1024, true]]) {
        const order = await new Promise((resolve) => fs.stat(at(file), () => {
            const seen = [];
            const callback = () => {
                seen.push('callback');
                resolve(seen);
            };
            uWS.readFile(at(file), maxSize, callback, missing && callback);
            process.nextTick(() => seen.push('tick'));
            Promise.resolve().then(() => seen.push('promise'));
            setImmediate(() => seen.push('immediate'));
            seen.push('caller');
        }));
        check(`${what}: called back after what the caller did next`, order.join(), bun ? order.join() : 'caller,tick,promise,immediate,callback');
    }
}

/* What there is and is not at paths of all shapes, as fs.stat says it: on the file system of the temporary files, and on a
 * tmpfs, which keeps in memory what it has but not what it does not have */
async function shapes(dir) {
    const folders = [dir];
    try {
        if (linux) folders.push(fs.mkdtempSync('/dev/shm/uws-readfile-'));
    } catch {
        console.log('  no tmpfs at /dev/shm that can be written to');
    }
    for (const folder of folders) {
        const tree = path.join(folder, 'tree');
        fs.mkdirSync(path.join(tree, 'a/b/c'), { recursive: true });
        fs.writeFileSync(path.join(tree, 'a/file'), 'x');
        for (const [target, name] of [['file', 'a/link'], ['b', 'a/links'], ['nowhere', 'a/dangling'], ['loop', 'a/loop'], [folder, 'a/b/up'], ['/', 'a/b/root']]) {
            fs.symlinkSync(target, path.join(tree, name));
        }
        const names = ['a', 'b', 'c', 'file', 'link', 'links', 'dangling', 'loop', 'up', 'root', 'tree', 'missing', '..', '.', '', 'x'.repeat(256)];
        let seed = 1;
        const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
        let wrong = 0, missed = 0;
        const start = folder.split('/');
        await Promise.all(Array.from({ length: 64 }, async () => {
            for (let i = 0; i < 100; i++) {
                /* below the folder, or from somewhere above it on */
                const parts = random(8) ? [tree, 'a'].slice(0, 1 + random(2)) : [start.slice(0, 2 + random(start.length - 1)).join('/')];
                for (let n = random(5); n >= 0; n--) parts.push(names[random(names.length)]);
                const file = parts.join('/');
                const expected = await new Promise((resolve) => fs.stat(file, (error, stat) => resolve(error ? error.code : stat.ino)));
                const actual = await new Promise((resolve) => uWS.readFile(file, 0, (error, data, stat) => resolve(error ? error.code : stat[7]), () => resolve('ENOENT')));
                if (actual === 'ENOENT') missed++;
                if (actual !== expected && wrong++ < 5) console.error(`  ${file}: ${actual}, fs.stat ${expected}`);
            }
        }));
        check(`6,400 paths in ${folder === dir ? 'the temporary folder' : 'a tmpfs'}: what fs.stat says`, wrong, 0);
        check('  among them some of what is there and some of what is not', missed > 1000 && missed < 6000, true);
    }
    for (const folder of folders.slice(1)) fs.rmSync(folder, { recursive: true, force: true });
}

/* The process or a worker ending while reads are in flight: no crash, no callback after its end */
async function exits(dir) {
    await exitsDuring(dir, 'big.bin', 'reads');
    await exitsDuring(dir, 'hello.txt', 'reads of a small file');
}

async function exitsDuring(dir, file, what) {
    const reads = (callback) => `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
        for (let i = 0; i < 200; i++) uWS.readFile(${JSON.stringify(path.join(dir, file))}, Infinity, ${callback});`;
    const late = "() => process.stderr.write('called back after the end\\n')";
    const run = (code) => spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 30000 });
    let r = run(`${reads(late)} process.exit(0);`);
    check(`process.exit() with 200 ${what} in flight: exits with 0, no output`, `${r.status} ${(r.stderr || '').trim()}`, '0 ');
    r = run(`const { Worker } = require('worker_threads');
        let ended = 0;
        const end = () => { if (++ended === 2) console.log('workers ended'); };
        const terminated = new Worker(${JSON.stringify(`${reads('() => {}')} require('worker_threads').parentPort.postMessage('reading');`)}, { eval: true });
        terminated.on('message', () => terminated.terminate().then(end));
        const exiting = new Worker(${JSON.stringify(`${reads(late)} process.exit(0);`)}, { eval: true });
        exiting.on('exit', end);`);
    check(`workers ended (terminated, exited) with ${what} in flight: the process carries on`, (r.stdout || '').trim(), 'workers ended');
    check(`workers ended with ${what} in flight: exits with 0, no output`, `${r.status} ${(r.stderr || '').trim()}`, '0 ');
}

/* The async context of the callback: AsyncLocalStorage both ways Node keeps it (async hooks, and the async context
 * frame that is the default from Node 24), the async hooks of the call, and an exception of the callback, which is
 * uncaught as in a callback of fs and leaves later reads alone */
async function contexts(dir) {
    const file = JSON.stringify(path.join(dir, 'hello.txt'));
    const stores = `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
        const als = new (require('async_hooks').AsyncLocalStorage)();
        Promise.all(['a', 'b', 'c'].map((s) => als.run(s, () => new Promise((resolve) => uWS.readFile(${file}, 1024, () => resolve(als.getStore()))))))
            .then((r) => console.log(r.join()));`;
    if (!bun) {
        const major = Number(process.versions.node.split('.')[0]);
        const flags = major >= 24 ? ['--async-context-frame', '--no-async-context-frame'] : ['--no-experimental-async-context-frame', '--experimental-async-context-frame'];
        for (const flag of flags) {
            const r = spawnSync(process.execPath, [flag, '-e', stores], { encoding: 'utf8', timeout: 30000 });
            check(`AsyncLocalStorage with ${flag}: the callback runs in the store of the call`, `${(r.stdout || '').trim()} ${(r.stderr || '').trim()}`, 'a,b,c ');
        }
        const hooks = spawnSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
            const asyncHooks = require('async_hooks');
            const seen = [];
            asyncHooks.createHook({
                init(id, type, trigger) { if (type === 'uWS.readFile') seen.push('init ' + (trigger === asyncHooks.executionAsyncId())); },
                before(id) { if (seen.length) seen.push('before'); },
                after(id) { if (seen.length) seen.push('after'); },
            }).enable();
            uWS.readFile(${file}, 1024, () => { seen.push('callback ' + (asyncHooks.executionAsyncId() !== 0)); });
            setTimeout(() => console.log(seen.slice(0, 4).join()), 200);`], { encoding: 'utf8', timeout: 30000 });
        check('async hooks: init in the context of the call, before and after around the callback', (hooks.stdout || '').trim(), 'init true,before,callback true,after');
    }
    const thrown = spawnSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
        process.on('uncaughtException', (error) => {
            console.log('uncaught ' + error.message);
            uWS.readFile(${file}, 1024, (error, data) => console.log('read again ' + Buffer.from(data).toString()));
        });
        uWS.readFile(${file}, 1024, () => { throw new Error('from the callback'); });`], { encoding: 'utf8', timeout: 30000 });
    check('an exception of the callback: uncaught, and the next read works', `${(thrown.stdout || '').trim()} ${thrown.status}`, 'uncaught from the callback\nread again Hello, World! 0');
}

/* A FIFO put at the path between the stat and the open: the open does not wait for a writer (a thread of the pool
 * held there would hold up the reads after it, and the end of the process) and what was opened is told by its own
 * stat. 4000 reads while a regular file and a FIFO take turns at the path 200 times, in a child process, as a read
 * held in open() would never end */
async function races(dir) {
    if (process.platform === 'win32' || spawnSync('mkfifo', [path.join(dir, 'probe-fifo')]).status !== 0) return;
    const r = spawnSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
        const fs = require('fs');
        const target = ${JSON.stringify(path.join(dir, 'swapped'))};
        const fifos = Array.from({ length: 200 }, (_, i) => target + '-fifo-' + i);
        if (require('child_process').spawnSync('mkfifo', fifos).status !== 0) throw new Error('mkfifo');
        fs.writeFileSync(target, 'hello');
        let done = 0, wrong = 0;
        const called = (error, data, stat) => {
            const fifo = stat !== undefined && (stat[1] & 0o170000) === 0o010000;
            if (error || stat === undefined || (fifo ? data !== undefined : Buffer.from(data).toString() !== 'hello')) wrong++;
            if (++done === 4000) console.log('all 4000 called back, ' + wrong + ' wrong');
        };
        for (const fifo of fifos) {
            for (let i = 0; i < 20; i++) uWS.readFile(target, 1024, called);
            fs.writeFileSync(target + '-next', 'hello');
            fs.renameSync(target + '-next', target);
            fs.renameSync(fifo, target);
        }`], { encoding: 'utf8', timeout: 30000 });
    check('a FIFO put at the path after the stat: no read waits in open(), each told by what it opened',
        `${(r.stdout || '').trim()} ${r.status} ${(r.stderr || '').trim()}`, 'all 4000 called back, 0 wrong 0 ');
}

/* The path given to another file again and again by another thread, so that it changes between any two steps of a call:
 * what is told is one of the files, with its own bytes or, for what may not be read, none */
async function replaced(dir) {
    if (process.platform === 'win32' || spawnSync('mkfifo', [path.join(dir, 'other-fifo')]).status !== 0) return;
    const r = spawnSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
        const fs = require('fs');
        const { Worker } = require('worker_threads');
        const dir = ${JSON.stringify(dir)} + '/';
        const contents = { 'other-small': 'small', 'other-smaller': 'less', 'other-empty': '', 'other-large': 'x'.repeat(3000) };
        for (const name of Object.keys(contents)) fs.writeFileSync(dir + name, contents[name]);
        const sizes = new Map(Object.values(contents).map((content) => [content.length, content]));
        fs.linkSync(dir + 'other-small', dir + 'turns');
        const worker = new Worker(\`const fs = require('fs');
            const dir = \${JSON.stringify(dir)};
            for (let i = 0; ; i++) {
                fs.linkSync(dir + ['other-fifo', 'other-small', 'other-large', 'other-smaller', 'other-empty'][i % 5], dir + 'turns-next');
                fs.renameSync(dir + 'turns-next', dir + 'turns');
            }\`, { eval: true });
        const wrong = new Set(), kinds = new Set();
        let left = 20000;
        const next = () => uWS.readFile(dir + 'turns', 1024, (error, data, stat) => {
            const regular = stat !== undefined && (stat[1] & 0o170000) === 0o100000;
            const expected = regular && stat[8] <= 1024 ? sizes.get(stat[8]) : undefined;
            if (error || stat === undefined || (data && Buffer.from(data).toString()) !== (expected === '' ? data && '' : expected) || (expected === undefined) !== (data === undefined)) wrong.add(String(error || stat));
            kinds.add(regular ? stat[8] : 'fifo');
            if (--left > 0) next();
            else if (left === 0) { console.log(wrong.size + ' wrong of 20000, ' + (kinds.size > 1 ? 'of several files' : 'all of one file')); process.exit(0); }
        });
        worker.once('online', () => { for (let i = 0; i < 16; i++) next(); });
        setTimeout(() => process.exit(2), 25000).unref();`], { encoding: 'utf8', timeout: 30000 });
    check('another file put at the path during the calls: each tells one file, with its bytes',
        `${(r.stdout || '').trim()} ${r.status} ${(r.stderr || '').trim()}`, '0 wrong of 20000, of several files 0 ');
}

/* Which way a call takes: 'loop' when it is answered while every thread of the pool is busy, else 'pool' */
async function way(file, maxSize) {
    let done = 0;
    const busy = Promise.all(Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, () => new Promise((resolve) => {
        crypto.pbkdf2('password', 'salt', 300000, 64, 'sha512', () => {
            done++;
            resolve();
        });
    })));
    await read(file, maxSize);
    const taken = done === 0 ? 'loop' : 'pool';
    await busy;
    return taken;
}

/* The ways of a small file, its stat alone, a large file and a missing one that was asked for before, by the kernel and file
 * system that the environment variable KERNEL names */
const KERNELS = {
    'all in memory': ['loop', 'loop', 'pool', 'loop'],
    'file not in memory': ['pool', 'loop', 'pool', 'loop'],
    'half of the file in memory': ['pool', 'loop', 'pool', 'loop'],
    'no reads without waiting': ['pool', 'loop', 'pool', 'loop'],
    'path not in memory': ['pool', 'pool', 'pool', 'pool'],
    'file system of another machine': ['pool', 'pool', 'pool', 'loop'],
    'before 5.6': ['pool', 'pool', 'pool', 'pool'],
    'before 5.12': ['pool', 'pool', 'pool', 'pool'],
    'openat2 not allowed': ['pool', 'pool', 'pool', 'pool'],
};

async function ways(at) {
    if (!linux || bun) return;
    const expected = KERNELS[process.env.KERNEL];
    const taken = [];
    for (const [file, maxSize] of [[at('hello.txt'), 1024], [at('hello.txt'), 0], [at('big.bin'), Infinity], [at('missing'), 1024]]) {
        let found = await way(file, maxSize);
        /* The kernel refuses a lookup without waiting while another process renames a file, anywhere on the machine, and
         * that call takes the pool. Where the loop is expected it is asked again, twice at most */
        for (let again = 0; again < 2 && expected !== undefined && expected[taken.length] === 'loop' && found === 'pool'; again++) found = await way(file, maxSize);
        taken.push(found);
    }
    if (expected !== undefined) {
        check('a small file, its stat alone, a large file, a missing one: the way each takes', taken.join(), expected.join());
        return;
    }
    console.log(`  here a small file takes the ${taken[0]}, its stat alone the ${taken[1]}, a large file the ${taken[2]}, a missing one the ${taken[3]}`);
    /* GNU dd, which tells the kernel that it needs the file no more. Not a check: whether it left memory is up to the
     * file system, and a disk may be quick enough to have it back in time */
    if (taken[0] === 'loop' && spawnSync('dd', [`of=${at('hello.txt')}`, 'oflag=nocache', 'conv=notrunc,fdatasync', 'count=0']).status === 0) {
        console.log(`  sent out of memory it takes the ${await way(at('hello.txt'), 1024)}, after that the ${await way(at('hello.txt'), 1024)}`);
    }
}

/* The answers that KERNEL names to what src/FileReader.h asks of the kernel: openat2() (437) with RESOLVE_CACHED,
 * statx() and preadv2() with RWF_NOWAIT (8). The table of the mounts is the file MOUNTS, if that is set. Written to the
 * file COUNTS at the end: how often the first and the last were called */
const OTHER_KERNEL = `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <mntent.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>

static int lookups, reads;
static int is(const char *name) { return !strcmp(getenv("KERNEL"), name); }

long syscall(long number, ...) {
    long (*kernel)(long, ...) = (long (*)(long, ...)) dlsym(RTLD_NEXT, "syscall"), a[6];
    va_list list;
    va_start(list, number);
    for (int i = 0; i < 6; i++) a[i] = va_arg(list, long);
    va_end(list);
    if (number == 437) {
        lookups++;
        int error = is("before 5.6") ? ENOSYS : is("before 5.12") ? EINVAL : is("openat2 not allowed") ? EPERM : is("path not in memory") ? EAGAIN : 0;
        if (error) return errno = error, -1;
    }
    if (number == SYS_preadv2 && a[5] == 8) {
        reads++;
        if (is("file not in memory")) return errno = EAGAIN, -1;
        if (is("no reads without waiting")) return errno = EOPNOTSUPP, -1;
        struct iovec part = *(struct iovec *) a[1];
        if (is("half of the file in memory") && part.iov_len > 1) part.iov_len /= 2;
        return kernel(number, a[0], &part, 1L, a[3], a[4], 0L);
    }
    return kernel(number, a[0], a[1], a[2], a[3], a[4], a[5]);
}

int statx(int dir, const char *restrict path, int flags, unsigned mask, struct statx *restrict stat) {
    int (*kernel)(int, const char *, int, unsigned, struct statx *) = (int (*)(int, const char *, int, unsigned, struct statx *)) dlsym(RTLD_NEXT, "statx");
    int result = kernel(dir, path, flags, mask, stat);
    if (result == 0 && is("file system of another machine")) stat->stx_attributes_mask = 0;
    return result;
}

FILE *setmntent(const char *file, const char *type) {
    FILE *(*real)(const char *, const char *) = (FILE *(*)(const char *, const char *)) dlsym(RTLD_NEXT, "setmntent");
    return real(getenv("MOUNTS") ? getenv("MOUNTS") : file, type);
}

__attribute__((destructor)) static void count(void) {
    FILE *file = getenv("COUNTS") ? fopen(getenv("COUNTS"), "w") : NULL;
    if (file) fprintf(file, "%d %d", lookups, reads), fclose(file);
}
`;

/* This file again on each of KERNELS, two at a time; and how often a kernel that refuses is asked */
async function kernels(dir) {
    if (!linux || bun) return;
    const library = path.join(dir, 'other-kernel.so');
    const source = path.join(dir, 'other-kernel.c');
    fs.writeFileSync(source, OTHER_KERNEL);
    if (spawnSync('cc', ['-shared', '-fPIC', '-o', library, source, '-ldl']).status !== 0) {
        console.log('  no C compiler: not run again as on other kernels');
        return;
    }
    const environment = (KERNEL) => ({ ...process.env, KERNEL, LD_PRELOAD: [process.env.LD_PRELOAD, library].filter(Boolean).join(' ') });
    const names = Object.keys(KERNELS);
    await Promise.all(Array.from({ length: 2 }, async () => {
        for (let name; (name = names.shift()) !== undefined;) {
            const child = spawn(process.execPath, [__filename], { env: environment(name), timeout: 180000 });
            let passed = '', failed = '';
            child.stdout.on('data', (chunk) => passed += chunk);
            child.stderr.on('data', (chunk) => failed += chunk);
            const code = await new Promise((resolve) => child.on('close', resolve));
            check(`as on another kernel (${name}): all of this passes`, `${code} ${failed}`.trim(), '0');
            check(`as on another kernel (${name}): all of this ran`, passed.includes('All readFile tests passed'), true);
        }
    }));
    const counts = path.join(dir, 'counts'), mounts = path.join(dir, 'mounts');
    const asked = (name, file = path.join(dir, 'hello.txt')) => {
        spawnSync(process.execPath, ['-e', `const uWS = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'index.js'))});
            let left = 10;
            (function next() { if (left--) uWS.readFile(${JSON.stringify(file)}, 1024, next); })();`], { env: { ...environment(name), COUNTS: counts, MOUNTS: mounts } });
        return fs.readFileSync(counts, 'utf8');
    };
    check('a kernel without openat2(): asked once for ten files', asked('before 5.6'), '1 0');
    check('a file system that does not read without waiting: asked to once for ten files', asked('no reads without waiting').split(' ')[1], '1');
    if (!fs.existsSync('/dev/shm') || fs.statfsSync('/dev/shm').type !== 0x01021994) return;
    /* each in a turn of its own: the lookup in memory, that of the folder where the tmpfs is, and the one in it */
    for (const [what, file, table, lookups] of [['on a tmpfs', '/dev/shm/missing', 'x /dev/shm tmpfs rw 0 0\n', 30],
        ['on a tmpfs in which an automounter has a folder, and a lookup could wait for it', '/dev/shm/missing', 'x /dev/shm tmpfs rw 0 0\nx /dev/shm/a autofs rw 0 0\n', 10],
        ['where a tmpfs was', '/proc/missing', 'x /proc tmpfs rw 0 0\n', 20]]) {
        fs.writeFileSync(mounts, table);
        check(`ten missing files ${what}: the lookups on the loop`, asked('all in memory', file), `${lookups} 0`);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
