/* What the differential checks of send.js and serve-static.js share: a seeded random source, a
 * generated directory tree, random request targets and headers for it, a raw HTTP client (the
 * targets go out byte for byte, hostile ones too), the comparison of two responses, and the check
 * that clients going away mid-download leave no file descriptor open. */

'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const WINDOWS = process.platform === 'win32';
const MB = 1024 * 1024;

/* mulberry32 */
function random(seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    next.int = (n) => Math.floor(next() * n);
    next.pick = (list) => list[next.int(list.length)];
    next.chance = (p) => next() < p;
    return next;
}

/* Files of the tree with their sizes; a name ending in / is a directory. Names with characters that
 * Windows does not allow are made elsewhere only. */
function treeFiles(rand) {
    const small = () => 1 + rand.int(3000);
    const files = [
        ['empty.txt', 0], ['small.txt', small()], ['index.html', small()], ['page.html', small()],
        ['style.css', small()], ['app.js', small()], ['data.json', small()], ['image.png', small()],
        ['archive.tar.gz', small()], ['UPPER.TXT', small()], ['Mixed.Html', small()], ['weird.xyz123', small()],
        ['README', small()], ['noext', small()], ['trailingdot.', small()], ['file.html.html', small()],
        ['mid.bin', 100 * 1024 + rand.int(1000)], ['big.bin', 3 * MB + rand.int(1000)], ['video.mp4', 6 * MB],
        ['.hidden', small()], ['.x', small()], ['.env.local', small()], ['.d/', 0], ['.d/f.txt', small()], ['.dotdir/', 0], ['.dotdir/file.txt', small()],
        ['.dotdir/index.html', small()], ['dir/', 0], ['dir/index.html', small()], ['dir/file.txt', small()],
        ['dir/.secret.txt', small()], ['dir/sub/', 0], ['dir/sub/index.htm', small()], ['dir/sub/deep/', 0],
        ['dir/sub/deep/file.md', small()], ['dir/sub/.git/', 0], ['dir/sub/.git/config', small()],
        ['noindex/', 0], ['noindex/a.txt', small()], ['some file.txt', small()], ['dir with space/', 0],
        ['dir with space/index.html', small()], ['dir with space/inner file.html', small()],
        ['snow ☃.txt', small()], ['日本語/', 0], ['日本語/ファイル.html', small()], ['café.css', small()],
        ['emoji 😀.txt', small()], ['100%.txt', small()], ['a%20b.txt', small()], ['%.txt', small()],
        ['%2e%2e.txt', small()], ['plus+sign.txt', small()], ['semi;colon.txt', small()], ["quote'.txt", small()],
        ['amp&ersand.html', small()], ['hash#.txt', small()], ['comma,.txt', small()], ['tilde~.txt', small()],
        ['paren(1).txt', small()], ['bracket[1].txt', small()], ['thing.html', small()], ['only.htm', small()],
        ['skip.dir/', 0], ['skip.dir/x.txt', small()], ['skip.html', small()], ['index.htm', small()],
        ['x'.repeat(200) + '.txt', small()],
    ];
    if (!WINDOWS) files.push(['q?.txt', small()], ['back\\slash.txt', small()], ['star*.txt', small()]);
    return files;
}

/* Makes the tree under a new temp folder: { base, root, entries: [{ name, file, dir, stat }] }.
 * Beside the files: symlinks (to a file, a directory, outside the root, nowhere, to themselves), a
 * file that cannot be read and a directory that cannot be entered, where the platform has them. */
function makeTree(rand) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-files-'));
    const root = path.join(base, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(base, 'outside.txt'), 'outside the root\n');
    const entries = [];
    const add = (name) => {
        const file = path.join(root, name);
        entries.push({ name: name.replace(/\/$/, ''), file, dir: name.endsWith('/'), stat: fs.statSync(file) });
    };
    for (const [name, size] of treeFiles(rand)) {
        const file = path.join(root, name);
        if (name.endsWith('/')) {
            fs.mkdirSync(file, { recursive: true });
        } else {
            const bytes = Buffer.allocUnsafe(size);
            for (let i = 0; i + 4 <= size; i += 4) bytes.writeUInt32LE((rand() * 0x100000000) >>> 0, i);
            for (let i = size & ~3; i < size; i++) bytes[i] = rand.int(256);
            fs.writeFileSync(file, bytes);
            /* whole seconds and milliseconds, from 2001 to 2027 */
            const mtime = new Date(978307200000 + rand.int(820000000) * 1000 + (rand.chance(0.5) ? rand.int(1000) : 0));
            fs.utimesSync(file, mtime, mtime);
        }
        add(name);
    }
    for (const [name, target] of [['link-file.txt', 'small.txt'], ['link-dir', 'dir'], ['link-outside.txt', '../outside.txt'],
        ['link-broken', 'does-not-exist'], ['link-loop', 'link-loop']]) {
        try {
            fs.symlinkSync(target, path.join(root, name));
            entries.push({ name, file: path.join(root, name), dir: name === 'link-dir', stat: statOrNull(path.join(root, name)) });
        } catch {
            /* no symlinks for this user on Windows */
        }
    }
    if (!WINDOWS && process.getuid() !== 0) {
        fs.writeFileSync(path.join(root, 'noread.txt'), 'secret');
        fs.chmodSync(path.join(root, 'noread.txt'), 0);
        add('noread.txt');
        fs.mkdirSync(path.join(root, 'locked'));
        fs.writeFileSync(path.join(root, 'locked', 'inner.txt'), 'inner');
        entries.push({ name: 'locked/inner.txt', file: path.join(root, 'locked', 'inner.txt'), dir: false, stat: null });
        add('locked/');
        fs.chmodSync(path.join(root, 'locked'), 0);
    }
    return { base, root, entries };
}

function removeTree(tree) {
    if (fs.existsSync(path.join(tree.root, 'locked'))) fs.chmodSync(path.join(tree.root, 'locked'), 0o755);
    fs.rmSync(tree.base, { recursive: true, force: true });
}

function statOrNull(file) {
    try {
        return fs.statSync(file);
    } catch {
        return null;
    }
}

/* a path segment percent-encoded, or as is where the target stays valid HTTP */
function encodeSegment(rand, segment) {
    if (rand.chance(0.7) || /[^\x21-\x7e]|[%?#]/.test(segment)) {
        const encoded = encodeURIComponent(segment);
        return rand.chance(0.2) ? encoded.toLowerCase().replace(/%[0-9a-f]{2}/g, (e) => e.toUpperCase()) : encoded;
    }
    return segment;
}

const HOSTILE = [
    '/../outside.txt', '/..', '/../', '/dir/../../outside.txt', '/%2e%2e/outside.txt', '/%2E%2E%2Foutside.txt',
    '/..%2Foutside.txt', '/dir/%2e%2e/%2e%2e/outside.txt', '/..\\outside.txt', '/dir\\..\\..\\outside.txt',
    '/%5c..%5coutside.txt', '/./small.txt', '/dir/./file.txt', '/dir/../small.txt', '/dir/..', '/dir/../',
    '//small.txt', '///dir//file.txt', '/%00', '/small.txt%00.html', '/%', '/%zz', '/%C0%AE%C0%AE/',
    '/%E2%82', '/%2e', '/.%2e/', '/%2ehidden', '/.hidden', '/.hidden/', '/.x', '/.x/', '/.d/', '/.d/f.txt', '/.dotdir', '/.dotdir/',
    '/.dotdir/file.txt', '/dir/.secret.txt', '/dir/sub/.git/config', '/' + 'a'.repeat(300),
    '/' + 'a/'.repeat(1500) + 'x', '/*', '*', '/?', '/?x=1', '/small.txt?x=1', '/small.txt#frag', '/#frag',
    '/small.txt/', '/small.txt/x', '/empty.txt/', '/index.html/', '/日本語/ファイル.html', '/dir/sub', '/dir/sub/',
    'http://localhost/small.txt', 'http://localhost', '/link-outside.txt', '/link-broken', '/link-loop', '/link-dir',
    '/link-dir/', '/link-dir/file.txt', '/locked/inner.txt', '/locked/', '/locked', '/noread.txt', '/thing',
    '/only', '/skip', '/nope', '/nope/', '/nope.txt', '/dir/nope', '/file.html', '/file', '/README/',
    '/%2F', '/dir%2Ffile.txt', '/dir%2ffile.txt', '/snow%20%E2%98%83.txt', '/a%2520b.txt', '/100%25.txt',
    '/%252e%252e.txt', '/plus+sign.txt', '/plus%2Bsign.txt', '/q%3F.txt', '/back%5Cslash.txt', '/hash%23.txt',
];

/* A request target under `mount` (a path without the trailing slash, '' for the root) and the entry
 * of the tree it names, null for the others */
function randomTarget(rand, tree, mount) {
    const roll = rand();
    if (roll < 0.08) {
        return [rand.pick([mount || '/', mount || '/', mount + '/', mount + '?x=1', mount + '/?x=1', mount + '//', mount + 'x',
            mount + '/../small.txt']), null];
    }
    if (roll < 0.62) {
        const entry = rand.pick(tree.entries);
        let target = '/' + entry.name.split('/').map((segment) => encodeSegment(rand, segment)).join('/');
        if (entry.dir ? rand.chance(0.5) : rand.chance(0.04)) target += '/';
        if (rand.chance(0.05)) target += '?v=' + rand.int(10);
        return [mount + target, entry];
    }
    return [mount + rand.pick(HOSTILE), null];
}

function httpDate(ms) {
    return new Date(ms).toUTCString();
}

/* Conditional and range headers, built around the stat of `entry` most of the time, else around that
 * of another entry of the tree */
function randomHeaders(rand, tree, entry) {
    const headers = [];
    const stat = (entry && entry.stat && rand.chance(0.8) ? entry : rand.pick(tree.entries)).stat || tree.entries[1].stat;
    const tag = 'W/"' + stat.size.toString(16) + '-' + stat.mtime.getTime().toString(16) + '"';
    const modified = stat.mtime.getTime();
    const tags = () => rand.pick([tag, tag.slice(2), '"other"', 'W/"other"', '*', '"a", ' + tag, tag + ' , "b"',
        ' ' + tag, 'garbage', '', tag.slice(2, -1)]);
    const dates = () => rand.pick([httpDate(modified), httpDate(modified - 1000), httpDate(modified + 1000),
        httpDate(modified - 86400000 * 400), 'garbage', '', new Date(modified).toISOString(), httpDate(Date.now() + 86400000)]);
    if (rand.chance(0.25)) headers.push(['If-None-Match', tags()]);
    if (rand.chance(0.2)) headers.push(['If-Modified-Since', dates()]);
    if (rand.chance(0.1)) headers.push(['If-Match', tags()]);
    if (rand.chance(0.1)) headers.push(['If-Unmodified-Since', dates()]);
    if (rand.chance(0.05)) headers.push(['Cache-Control', rand.pick(['no-cache', 'max-age=0', 'no-store, no-cache'])]);
    if (rand.chance(0.3)) {
        const size = stat.size;
        headers.push(['Range', rand.pick(['bytes=0-0', 'bytes=0-9', 'bytes=-5', 'bytes=5-', `bytes=${size - 1}-`,
            `bytes=${size}-`, 'bytes=0-1,3-4', 'bytes=0-4,2-9', 'bytes=1-0', 'bytes=abc', 'items=0-5', ' bytes=0-1',
            'bytes=0-1 ', 'bytes=-0', 'bytes=99999999999-', `bytes=${rand.int(size + 2)}-${rand.int(size + 2)}`,
            `bytes=${rand.int(8 * MB)}-`, 'bytes=0-', 'bytes= 0-5', 'bytes=0-5, 10-15, 100-200'])]);
        if (rand.chance(0.3)) headers.push(['If-Range', rand.pick([tag, '"other"', httpDate(modified), httpDate(modified - 5000), 'garbage'])]);
    }
    return headers;
}

const METHODS = ['GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'HEAD', 'HEAD', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'];

/* { method, target, headers } of a random request under `mount`, after the headers in `first` */
function randomRequest(rand, tree, mount, first) {
    const [target, entry] = randomTarget(rand, tree, mount);
    return { method: rand.pick(METHODS), target, headers: [...first, ...randomHeaders(rand, tree, entry)] };
}

/* Sends `head` (the request without its final empty line) on a new connection and resolves to the
 * whole response: { head: [status line and header lines but Date], body }; a connection that fails
 * or stays silent for 5 s resolves to a head that says so */
function exchange(port, head) {
    return new Promise((resolve) => {
        const chunks = [];
        const socket = net.connect(port, '127.0.0.1');
        socket.setTimeout(5000, () => socket.destroy(new Error('no response in 5 s')));
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', (err) => resolve({ head: [`connection error: ${err.message}`], body: Buffer.concat(chunks) }));
        socket.on('end', () => {
            socket.end();
            const raw = Buffer.concat(chunks);
            const split = raw.indexOf('\r\n\r\n');
            const lines = raw.subarray(0, split === -1 ? raw.length : split).toString('latin1').split('\r\n');
            resolve({ head: lines.filter((line) => !/^date:/i.test(line)), body: split === -1 ? Buffer.alloc(0) : raw.subarray(split + 4) });
        });
        socket.write(Buffer.from(head + '\r\n\r\n', 'utf8'));
    });
}

function requestHead(method, target, headers) {
    return [`${method} ${target} HTTP/1.1`, 'Host: localhost', 'Connection: close',
        ...headers.map(([name, value]) => `${name}: ${value}`)].join('\r\n');
}

/* null when equal, else what differs. Under Bun a file that Bun sends from the kernel (respondWithFile of src/bun.js)
 * has the length that Bun writes, in lower case, where Express on Bun's node:http sends a large one chunked: the
 * framing of such a response is left out, and its body compared without it */
function difference(mine, reference) {
    const kernel = process.versions.bun !== undefined && mine.head.some((line) => line.startsWith('content-length: '));
    const head = ({ head }) => (kernel ? head.filter((line) => !/^(?:content-length|transfer-encoding):/i.test(line)) : head).join('\n');
    const body = ({ head, body }) => (kernel && head.includes('Transfer-Encoding: chunked') ? unchunked(body) : body);
    const a = head(mine);
    const b = head(reference);
    if (a !== b) return `head:\n    mine      ${a.replace(/\n/g, '\n              ')}\n    reference ${b.replace(/\n/g, '\n              ')}`;
    if (!body(mine).equals(body(reference))) {
        return `body (${mine.body.length} and ${reference.body.length} bytes):\n    mine      ${preview(mine.body)}\n    reference ${preview(reference.body)}`;
    }
    return null;
}

/* the data of a chunked body */
function unchunked(body) {
    const parts = [];
    for (let at = 0, size; at < body.length; at += size + 2) {
        const line = body.indexOf('\r\n', at);
        size = parseInt(body.toString('latin1', at, line), 16);
        if (!(size > 0)) break;
        at = line + 2;
        parts.push(body.subarray(at, at + size));
    }
    return Buffer.concat(parts);
}

function preview(body) {
    return JSON.stringify(body.subarray(0, 300).toString('latin1'));
}

/* Runs `count` random exchanges against both servers, `parallel` at a time; `make(i)` gives
 * { method, target, headers }. Resolves to { differences (at most 20 kept), failed, statuses: how
 * many responses had each status } */
async function compareServers(ports, count, parallel, make) {
    const differences = [];
    const statuses = {};
    let next = 0;
    let failed = 0;
    const worker = async () => {
        while (next < count) {
            const i = next++;
            const { method, target, headers } = make(i);
            const head = requestHead(method, target, headers);
            const [mine, reference] = await Promise.all([exchange(ports[0], head), exchange(ports[1], head)]);
            const status = mine.head[0].split(' ')[1];
            statuses[status] = (statuses[status] || 0) + 1;
            const silent = mine.head[0].startsWith('connection error') || reference.head[0].startsWith('connection error');
            const diff = silent ? `no response: mine ${mine.head[0]}, reference ${reference.head[0]}` : difference(mine, reference);
            if (diff !== null && ++failed <= 20) differences.push(`#${i} ${head.split('\r\n').filter((l) => !/^(Host|Connection):/.test(l)).join(' | ')}\n  ${diff}`);
        }
    };
    await Promise.all(Array.from({ length: parallel }, worker));
    return { differences, failed, statuses };
}

/* Open descriptors of this process, where the platform lists them */
function openDescriptors() {
    for (const dir of ['/proc/self/fd', '/dev/fd']) {
        try {
            return fs.readdirSync(dir).length;
        } catch {
            /* not this platform */
        }
    }
    return null;
}

/* Clients that go away during a download of `target` from each port: after the request, after the
 * first bytes and after a megabyte, with and without a range. Resolves to null when the server ends
 * with the descriptors it had, else what it has left. */
async function abortDownloads(ports, target, rounds) {
    const before = openDescriptors();
    const leave = (port, after, range) => new Promise((resolve) => {
        let received = 0;
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(requestHead('GET', target, range ? [['Range', 'bytes=1000-']] : []) + '\r\n\r\n');
            if (after === 0) socket.destroy();
        });
        socket.on('data', (chunk) => {
            received += chunk.length;
            if (received >= after) socket.destroy();
        });
        socket.on('error', () => {});
        socket.on('close', resolve);
    });
    for (let i = 0; i < rounds; i++) {
        await Promise.all(ports.flatMap((port) => [leave(port, 0, false), leave(port, 1, i % 2 === 1), leave(port, MB, i % 3 === 0)]));
    }
    if (before === null) return null;
    /* the servers see the closes and destroy the read streams a little later */
    for (let waited = 0; waited < 5000; waited += 50) {
        if (openDescriptors() <= before) return null;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return `${openDescriptors() - before} file descriptors left open after ${rounds * 3 * ports.length} aborted downloads`;
}

/* `listen(server)` → port */
function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

module.exports = { random, makeTree, removeTree, randomRequest, requestHead, exchange, unchunked, compareServers, abortDownloads, listen };
