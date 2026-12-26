/* What bun.js needs for files, loaded by the first use: respondWithFile() of its HttpResponse, which is res here, and readFile() */
const fs = require('fs');
const { dirname, resolve } = require('path');
const { ownOnBun } = require('./cached.js');

/* how long the end of a file may go unnoticed at most; longer where it would take more than FILE_LOOKS looks a millisecond */
const FILE_LOOK_MS = 128;
const FILE_LOOKS = 20;

const PATH_INVALID = 'uWS.HttpResponse.respondWithFile: the path must be a string.';
const PATH_NULL_INVALID = 'uWS.HttpResponse.respondWithFile: the path must not contain null bytes.';
const FILE_SHORT = 'uWS.HttpResponse.respondWithFile: the file ends before offset + length.';

/* the error of fs.openSync for what the addon does not open, as it says it */
const notAFile = (stat, path) => {
    if (stat.isFile()) return;
    const [code, text] = stat.isDirectory() ? ['EISDIR', 'illegal operation on a directory'] : ['EINVAL', 'invalid argument'];
    throw Object.assign(new Error(`${code}: ${text}, open '${path}'`), { errno: -require('os').constants.errno[code], code, syscall: 'open', path });
};

/* The checks of the file of respondWithFile(), as the addon makes them: a regular file of end bytes or more, opened
 * not blocking, as a FIFO put at the path would hold open(). A path that has no stat fails open() as well, which
 * throws the error then. Returns the descriptor */
const openFile = (path, end) => {
    if (typeof path !== 'string') throw new TypeError(PATH_INVALID);
    if (path.includes('\0')) throw new TypeError(PATH_NULL_INVALID);
    let stat;
    try {
        stat = fs.statSync(path);
    } catch {
        stat = undefined;
    }
    if (stat !== undefined) notAFile(stat, path);
    const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = fs.constants;
    const fd = fs.openSync(path, O_RDONLY | O_NONBLOCK | O_NOCTTY);
    try {
        const opened = fs.fstatSync(fd);
        notAFile(opened, path);
        if (opened.size < end) throw new RangeError(FILE_SHORT);
    } catch (e) {
        fs.closeSync(fd);
        throw e;
    }
    return fd;
};

/* What Bun has no call for while it sends a file from a descriptor of ours: to end it, and to see how far it is. With
 * /dev/null in the place of the file Bun finds its end and closes the connection. dup2() does that in one step: were the
 * descriptor closed, its number could be the one of another file, and that be sent. Linux alone; null where it is not to be had */
let control;
const fileControl = () => {
    if (control !== undefined) return control;
    control = null;
    if (process.platform !== 'linux') return control;
    const name = { args: ['i32', 'ptr', 'ptr'], returns: 'i32' };
    for (const file of ['libc.so.6', `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`]) {
        try {
            const { symbols } = require('bun:ffi').dlopen(file, {
                dup2: { args: ['i32', 'i32'], returns: 'i32' }, getpeername: name, getsockname: name,
                getsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' } });
            control = { ...symbols, nothing: fs.openSync('/dev/null', 'r') };
            break;
        } catch {}
    }
    return control;
};

/* the descriptor of the connection between a port of ours and that of a client, whose address is given as its bytes; or -1 */
const socketOf = (ours, port, address) => {
    const { getpeername, getsockname } = fileControl();
    const name = Buffer.alloc(128);
    const size = new Uint32Array(1);
    const ask = (call, fd) => {
        size[0] = name.length;
        return call(fd, name, size) === 0 && name.readUInt16BE(2);
    };
    const end = Buffer.from(address).subarray(-4);
    for (const entry of fs.readdirSync('/proc/self/fd')) {
        const fd = Number(entry);
        /* sockaddr_in has the address at 4, sockaddr_in6 at 8: the last four bytes tell clients of one port apart */
        if (ask(getpeername, fd) === port && name.compare(end, 0, 4, size[0] === 16 ? 4 : 20, size[0] === 16 ? 8 : 24) === 0
            && ask(getsockname, fd) === ours) return fd;
    }
    return -1;
};
const IPPROTO_TCP = 6;
const TCP_INFO = 11;
const NOT_SENT = 144;
const BYTES_SENT = 200;
const BYTES_SENT_AGAIN = 208;

/* The responses of a server with a file that Bun sends from a descriptor of ours, looked at with one timer for all of
 * them, less often the longer the last one takes: its end is told at most a 32nd of its time late */
const fileWatches = new WeakMap();
class FileWatch {
    constructor() {
        this._responses = new Set();
        this._timer = null;
    }

    add(res) {
        this._responses.add(res);
        this._added = performance.now();
        clearTimeout(this._timer);
        this._schedule();
    }

    _schedule() {
        const { size } = this._responses;
        this._timer = size === 0 ? null : setTimeout(() => this._look(), Math.min((performance.now() - this._added) / 32, Math.max(FILE_LOOK_MS, size / FILE_LOOKS)));
    }

    _look() {
        for (const res of this._responses) if (isFileOver(res, 3)) this._responses.delete(res);
        this._schedule();
    }
}

/* What _outlast() of bun.js does, for a file, whose end Bun does not tell: its request has no address any more then */
const outlastFile = (res, seconds) => {
    const idle = res._app._idleSeconds;
    const stall = res._stall ?? res._app._stallSeconds;
    if (stall !== 0) res._idle(Math.max(stall, idle));
    if (stall !== 0 || idle === 0) return;
    const again = setInterval(() => {
        if (res._server.requestIP(res._request) === null) clearInterval(again);
        else res._server.timeout(res._request, idle);
    }, seconds * 1000);
    again.unref();
};

/* how many bytes the kernel has taken for the connection, while Bun sends a file; undefined where nothing tells. As with
 * Node, it takes more once the client has made room in its buffer: what a client acknowledges in between does not count */
const fileTaken = (res) => {
    const libc = fileControl();
    const client = libc === null ? null : res._server.requestIP(res._request);
    if (client === null) return undefined;
    res._file.socket ??= socketOf(res._server.port, client.port, res._file.bytesOf(client.address));
    const info = Buffer.alloc(256);
    const size = new Uint32Array([info.length]);
    if (res._file.socket < 0 || libc.getsockopt(res._file.socket, IPPROTO_TCP, TCP_INFO, info, size) !== 0 || size[0] < BYTES_SENT_AGAIN + 8) return undefined;
    return Number(info.readBigUInt64LE(BYTES_SENT) - info.readBigUInt64LE(BYTES_SENT_AGAIN)) + info.readUInt32LE(NOT_SENT);
};

/* Tells the callback of the file that Bun sends whether all of it was sent, once */
const tellFile = (res, sent) => {
    const { tell } = res._file;
    if (tell === null) return;
    res._file.tell = null;
    tell(sent);
    if (!sent && res._onAborted !== null) res._onAborted();
};

/* Whether the response with a file is over: Bun has no event for it, but no address any more for its request. Of a file
 * cut short the descriptor tells, and of a client that has left the signal, up to two turns later; but Bun gives none
 * where it was a write that failed, which looks like the end of the file here. So many turns are waited for the signal:
 * one where it is over at once, as the next request of the client comes soon after */
const isFileOver = (res, turns) => {
    if (res._server.requestIP(res._request) !== null) return false;
    const wait = () => {
        if (turns-- > 0) {
            setImmediate(wait);
            return;
        }
        const { fd, end, client } = res._file;
        /* a file that is short now may have been cut after its end was sent: Bun closes the connection of one that
         * ended too soon, and the one of another is still there, unless it was to close or the client has left */
        const isWhole = fs.fstatSync(fd).size >= end || (fileControl() !== null && socketOf(res._server.port, client.port, res._file.bytesOf(client.address)) >= 0);
        fs.closeSync(fd);
        try {
            tellFile(res, isWhole);
        } finally {
            res._file = null;
        }
    };
    wait();
    return true;
};

/* the watch on a file that Bun was given just now */
const watchFile = (res) => setImmediate(() => {
    if (isFileOver(res, 1)) return;
    let watch = fileWatches.get(res._server);
    if (watch === undefined) fileWatches.set(res._server, watch = new FileWatch());
    watch.add(res);
});

/* the end of a response whose file is being sent */
const endFile = (res) => {
    const { fd } = res._file;
    tellFile(res, false);
    const libc = fileControl();
    if (libc !== null && res._file !== null) libc.dup2(libc.nothing, fd);
};

/* uWS.readFile of the addon, on the fs of Bun: the stat of a file and, when it is a regular file of at most maxSize
 * bytes, its bytes, told with the stat of what was opened. The same steps (stat; then open, fstat, read, close),
 * with Bun's errors. The stat is the same 18 numbers; Bun gives the times in milliseconds only (a double, to about a
 * microsecond), and the nanoseconds within the second are taken from them */
const nanoseconds = (ms) => Math.min(999999999, Math.round((ms - Math.floor(ms / 1000) * 1000) * 1e6));
const statValues = (stat) => {
    const { atimeMs, mtimeMs, ctimeMs, birthtimeMs } = stat;
    return [stat.dev, stat.mode, stat.nlink, stat.uid, stat.gid, stat.rdev, stat.blksize, stat.ino, stat.size, stat.blocks,
        atimeMs, mtimeMs, ctimeMs, birthtimeMs, nanoseconds(atimeMs), nanoseconds(mtimeMs), nanoseconds(ctimeMs), nanoseconds(birthtimeMs)];
};

/* stat(). The kernel has the stat of a file that it told a moment ago in memory: so that one is asked for on the loop, in a
 * later turn, which takes less than the way to the thread pool. Not where a file system may have to ask elsewhere, be it for
 * a folder or a link on the way: that is found out once for each path, when it is asked for again.
 * nearPaths has the device and until when for the paths, localDevices whether a device is one of this machine, and localFolders
 * whether the way to a folder is */
const NEAR_MS = 5000;
/* ext2 to ext4, XFS, Btrfs, tmpfs, overlayfs, F2FS and ZFS, by statfs() */
const LOCAL_TYPES = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0xf2f52010, 0x2fc12fc1]);
const nearPaths = new Map();
const ASKED_ONCE = { device: undefined, isLocal: false, until: 0 };
const isLinux = process.platform === 'linux';
const localDevices = new Map();
const localFolders = new Map();
const isLocalFolder = (path) => {
    let isLocal = localFolders.get(path);
    if (isLocal === undefined) {
        if (localFolders.size >= 1024) localFolders.clear();
        localFolders.set(ownOnBun(path), isLocal = isLocalWay(path));
    }
    return isLocal;
};
const isLocalWay = async (path) => {
    const folder = dirname(path);
    const stat = await fs.promises.lstat(path);
    const isLink = stat.isSymbolicLink();
    /* of a link statfs() tells where it leads to */
    if (!localDevices.has(stat.dev)) localDevices.set(stat.dev, LOCAL_TYPES.has((await fs.promises.statfs(isLink ? folder : path)).type));
    if (!localDevices.get(stat.dev)) return false;
    if (isLink && !await isLocalWay(resolve(folder, await fs.promises.readlink(path)))) return false;
    return folder === path || isLocalFolder(folder);
};
const statFar = (path, callback) => fs.stat(path, (err, stat) => {
    if (err === null && isLinux) {
        const near = nearPaths.get(path);
        if (near === undefined) {
            if (nearPaths.size >= 1024) nearPaths.clear();
            nearPaths.set(ownOnBun(path), ASKED_ONCE);
        } else if (near === ASKED_ONCE || near.device !== stat.dev) {
            const asked = { device: stat.dev, isLocal: false, until: 0 };
            nearPaths.set(ownOnBun(path), asked);
            isLocalWay(resolve(path)).then((isLocal) => { asked.isLocal = isLocal; }, () => {});
        } else if (near.isLocal && stat.isFile()) {
            near.until = performance.now() + NEAR_MS;
        }
    }
    callback(err, stat);
});
const statOf = (path, callback) => {
    const near = nearPaths.get(path);
    if (near === undefined || performance.now() >= near.until) return statFar(path, callback);
    setImmediate(() => {
        let stat;
        try {
            stat = fs.statSync(path);
        } catch {
            /* it is asked for again, for its error */
        }
        if (stat !== undefined && stat.isFile() && stat.dev === near.device) return callback(null, stat);
        nearPaths.delete(path);
        statFar(path, callback);
    });
};

/* forms, as with the addon: the suffixes of files that may take the place of a regular file at the path, best first; the
 * first that is a regular file does, and the callback gets two more arguments, its index (-1 for none) and the stat of
 * the path when it is one */
const readFile = (path, maxSize, callback, missing, forms) => {
    if (typeof path !== 'string') throw new TypeError('readFile: path must be a string');
    if (typeof maxSize !== 'number' || !(maxSize >= 0)) throw new TypeError('readFile: maxSize must be a number, 0 or more');
    if (typeof callback !== 'function') throw new TypeError('readFile: callback must be a function');
    if (missing !== undefined && typeof missing !== 'function') throw new TypeError('readFile: missing must be a function');
    if (path.includes('\0')) throw new TypeError('readFile: path must not contain null bytes');
    if (forms !== undefined && (!Array.isArray(forms) || forms.some((form) => typeof form !== 'string'))) {
        throw new TypeError('readFile: forms must be an array of strings');
    }
    if (forms !== undefined && forms.some((form) => form === '' || form.includes('\0') || form.includes('/'))) {
        throw new TypeError('readFile: a form must be a suffix without null bytes or slashes');
    }
    let form = -1;
    let pathValues;
    /* this is the callback, as with the addon, whose async resource it is */
    const tell = (err, data, values) => Reflect.apply(callback, callback, forms === undefined ? [err, data, values] : [err, data, values, form, pathValues]);
    statOf(path, (err, stat) => {
        if (err && err.code === 'ENOENT' && missing) return Reflect.apply(missing, callback, []);
        if (err) return tell(err, undefined, undefined);
        if (forms === undefined || forms.length === 0 || !stat.isFile()) return read(stat);
        const tryForm = (i) => {
            if (i === forms.length) return read(stat);
            statOf(path + forms[i], (err, formStat) => {
                if (err || !formStat.isFile()) return tryForm(i + 1);
                form = i;
                pathValues = statValues(stat);
                path += forms[i];
                read(formStat);
            });
        };
        tryForm(0);
    });
    const read = (stat) => {
        if (!stat.isFile() || stat.size > maxSize) return tell(null, undefined, statValues(stat));
        /* not blocking, as the addon: a FIFO put at the path since the stat would hold a thread in open() */
        const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = fs.constants;
        fs.open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY, (err, fd) => {
            if (err) return tell(err, undefined, statValues(stat));
            /* the descriptor is closed before the callback, whatever happened: in the pool, as close() may wait for a file
             * system on a network. Its stat needs no thread: open() has just asked for it */
            const finish = (err, data, values) => fs.close(fd, () => tell(err, data, values));
            let opened;
            try {
                opened = fs.fstatSync(fd);
            } catch {
                return finish(null, undefined, statValues(stat));
            }
            if (!opened.isFile() || opened.size > maxSize) return finish(null, undefined, statValues(opened));
            const data = new Uint8Array(opened.size);
            const readFrom = (length) => {
                if (length === data.length) return finish(null, data.buffer, statValues(opened));
                fs.read(fd, data, length, data.length - length, length, (err, n) => {
                    if (err) return finish(err, undefined, statValues(opened));
                    /* cut short meanwhile: what there is */
                    if (n === 0) return finish(null, data.buffer.slice(0, length), statValues(opened));
                    readFrom(length + n);
                });
            };
            readFrom(0);
        });
    };
};

module.exports = { endFile, fileControl, fileTaken, openFile, outlastFile, readFile, tellFile, watchFile };
