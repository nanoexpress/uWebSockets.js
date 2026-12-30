/* connect() of bun.js, loaded by the first call, with functions of bun.js */
const encoder = new TextEncoder();
let arrayBufferOf, bytes, uncaught;

const RAW_CLOSED = 'Invalid access of closed uWS.RawSocket.';
const RAW_UNOPENED = 'Invalid access of uWS.RawSocket before its open handler is called.';
const RAW_HANDLERS = ['open', 'data', 'drain', 'end', 'close'];

/* A connection that connect() opened */
class RawSocket {
    /* The socket of Bun: undefined before open, null from close on */
    #socket;
    #close;
    #hasEnded = false;

    constructor(target, { open, data, drain, end, close }) {
        this.#close = close;
        Bun.connect({
            ...target,
            /* each direction ends on its own */
            allowHalfOpen: true,
            socket: {
                binaryType: 'arraybuffer',
                open: (socket) => {
                    if (this.#socket === null) return socket.terminate();
                    this.#socket = socket;
                    open(this, new ArrayBuffer(0));
                },
                data: (_, received) => data(this, received),
                drain: () => drain(this),
                end: () => {
                    this.#hasEnded = true;
                    end(this);
                },
                close: (_, error) => this.#closed(error !== undefined),
                error: (_, error) => uncaught(error),
            },
        }).catch(() => this.#closed(true));
    }

    #closed(failed) {
        if (this.#socket === null) return;
        this.#socket = null;
        try {
            this.#close(this, failed);
        } catch (e) {
            uncaught(e);
        }
    }

    #open() {
        if (this.#socket) return this.#socket;
        throw new Error(this.#socket === null ? RAW_CLOSED : RAW_UNOPENED);
    }

    write(data) {
        const socket = this.#open();
        let written = 0;
        for (const chunk of Array.isArray(data) ? data : [data]) {
            const whole = typeof chunk === 'string' ? encoder.encode(chunk) : bytes(chunk);
            const taken = Math.max(socket.write(whole), 0);
            written += taken;
            if (taken !== whole.length) break;
        }
        return written;
    }

    end() {
        this.#open().shutdown();
        if (this.#hasEnded) this.close();
        return true;
    }

    close() {
        if (this.#socket === null) throw new Error(RAW_CLOSED);
        const socket = this.#socket;
        this.#closed(false);
        socket?.end();
    }

    pause() {
        this.#open().pause();
        return this;
    }

    resume() {
        this.#open().resume();
        return this;
    }

    setNoDelay(enable) {
        this.#open().setNoDelay(Boolean(enable));
        return this;
    }

    setKeepAlive(enable, delay = 0) {
        this.#open().setKeepAlive(Boolean(enable), delay * 1000);
        return this;
    }

    getRemoteAddressAsText() {
        return arrayBufferOf(this.#open().remoteAddress ?? '');
    }

    getRemotePort() {
        return this.#open().remotePort ?? 0;
    }

    getLocalAddressAsText() {
        return arrayBufferOf(this.#open().localAddress ?? '');
    }

    getLocalPort() {
        return this.#open().localPort ?? 0;
    }
}

const connect = (options, behavior) => {
    const fail = (Kind, message) => { throw new Kind(`uWS.connect: ${message}`); };
    if (typeof options !== 'object' && typeof options !== 'function' || options === null) fail(TypeError, 'the options must be an object with an address and a port, or with a path.');
    const { path, address, port } = options, isPath = typeof path === 'string';
    if (!isPath && !(typeof address === 'string' && Number.isInteger(port) && port >= 1 && port <= 65535)) {
        fail(TypeError, 'the options must have an address and a port from 1 to 65535, or a path.');
    }
    const missing = RAW_HANDLERS.find((name) => typeof behavior?.[name] !== 'function');
    if (missing) fail(TypeError, `the behavior must have the handler ${missing}.`);
    if (isPath && (Buffer.byteLength(path) >= (process.platform === 'linux' ? 108 : 104) || path.includes('\0'))) {
        fail(Error, 'the path is too long for that of a socket, or the system has no socket left.');
    }
    if (!isPath && !require('net').isIP(address)) {
        fail(Error, 'the address is not an IPv4 or IPv6 address (a name is for dns.lookup first), or the system has no socket left.');
    }
    return new RawSocket(isPath ? { unix: path } : { hostname: address, port }, behavior);
};

module.exports = (functions) => {
    ({ arrayBufferOf, bytes, uncaught } = functions);
    return connect;
};
