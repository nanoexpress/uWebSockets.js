'use strict';

/* What a scenario is given, t:
 *   await t.listen(app, ...args)   app.listen(...args, callback) (args default to port 0), over TLS with --tls
 *                                  (see child.js); the server, t.port.
 *                                  With COMPAT_CREATE_SERVER set, a server of node:http instead, as Express's listen makes it
 *   await t.request(spec)          a request on a new connection, its response (see Connection.send);
 *                                  spec.port, spec.address, spec.timeout (ms, default 3000)
 *   t.connect(port, address)       a connection (to 127.0.0.1 unless address is given; over TLS to a server
 *                                  t.listen() made over TLS): send(spec), write(raw), response(),
 *                                  until(text, ms), closed(ms), pause(), resume(), end() (half-close), abort()
 *   t.record(label, value)         a value worth comparing, from anywhere (handlers, events, the scenario)
 *   await t.waitFor(label, { count, timeout })   until label was recorded count times (default 1, 2000 ms)
 *   t.sleep(ms), t.clock.advance(ms), t.dir (the scratch folder, also the working directory)
 *   t.tls                          whether t.listen() serves over TLS (--tls), for a scenario with a client of its own
 *   t.file(name, content)          a file under t.dir, it and its folders with a fixed modification time; its path
 *   t.multipart(parts)             { contentType, body } for multipart/form-data
 *   await t.upstream(handler)      a plain HTTP server for proxies (see upstream.js); its port
 *   t.captureConsole()             console.log/info/warn/error record their first line from now on
 * Everything the client observes goes to the transcript by itself, in the order the scenario asked */

const fs = require('fs');
const http = require('http');
const path = require('path');
const util = require('util');
const { serialize } = require('./serialize');
const { Connection, closeExpected, CLOSE_TIMEOUT_MS } = require('./client');
const { startUpstream } = require('./upstream');
const environment = require('./environment');

const FILE_TIME = new Date(Date.UTC(2025, 5, 1, 12, 0, 0));
const BOUNDARY = 'compat-boundary-7MA4YWxkTrZu0gW';

class Toolkit {
    /* listenOverTls(app, args): the server serving app over TLS, listening with args */
    constructor(dir, listenOverTls) {
        this.dir = dir;
        this.listenOverTls = listenOverTls;
        this.tls = listenOverTls !== undefined;
        this.tlsPorts = new Set();
        this.port = undefined;
        this.exchanges = [];
        this.records = [];
        this.ports = { server: [], client: [] };
        this.clock = { advance: environment.advance };
        this.connections = [];
        this.upstreams = [];
        this.waiters = [];
    }

    /* A place in the exchanges, taken when the scenario asks, filled when the answer is there */
    reserve() {
        return this.exchanges.push(null) - 1;
    }

    record(label, value) {
        this.records.push(arguments.length < 2 ? [label] : [label, serialize(value)]);
        for (const waiter of this.waiters.slice()) waiter();
    }

    waitFor(label, { count = 1, timeout = 2000 } = {}) {
        const seen = () => this.records.filter(([each]) => each === label).length >= count;
        if (seen()) return Promise.resolve(true);
        return new Promise((resolve) => {
            const check = () => {
                if (!seen()) return;
                this.waiters = this.waiters.filter((each) => each !== check);
                clearTimeout(timer);
                resolve(true);
            };
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((each) => each !== check);
                this.record('waitFor timed out', label);
                resolve(false);
            }, timeout);
            this.waiters.push(check);
        });
    }

    sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    listen(app, ...args) {
        return new Promise((resolve, reject) => {
            let server;
            const done = (err) => {
                if (err) return reject(err);
                const address = server.address();
                this.port = address !== null && typeof address === 'object' ? address.port : undefined;
                this.ports.server.push(this.port);
                if (this.listenOverTls) this.tlsPorts.add(this.port);
                resolve(server);
            };
            const listenArgs = [...(args.length ? args : [0]), done];
            if (this.listenOverTls) server = this.listenOverTls(app, listenArgs);
            else if (process.env.COMPAT_CREATE_SERVER === undefined) server = app.listen(...listenArgs);
            else server = http.createServer(app).once('error', done).listen(...listenArgs);
        });
    }

    connect(port = this.port, address) {
        const connection = new Connection(this, this.connections.length + 1, port, address, this.tlsPorts.has(port));
        this.connections.push(connection);
        return connection;
    }

    async request(spec = {}) {
        const slot = this.reserve();
        const connection = this.connect(spec.port, spec.address);
        connection.send(spec);
        const response = await connection.response({ timeout: spec.timeout, slot });
        if (response.statusLine !== undefined && closeExpected(spec, response)) {
            this.exchanges[slot].closed = await connection.closedWithin(CLOSE_TIMEOUT_MS);
        }
        connection.abort();
        return response;
    }

    file(name, content) {
        const file = path.join(this.dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        /* and the folders it was added to, which a listing shows with their time */
        for (let each = file; each.startsWith(this.dir + path.sep); each = path.dirname(each)) fs.utimesSync(each, FILE_TIME, FILE_TIME);
        return file;
    }

    /* parts: { name, value } or { name, filename, type, data } */
    multipart(parts) {
        const pieces = [];
        for (const part of parts) {
            let head = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"`;
            if (part.filename !== undefined) head += `; filename="${part.filename}"\r\nContent-Type: ${part.type || 'application/octet-stream'}`;
            pieces.push(Buffer.from(head + '\r\n\r\n'), Buffer.from(part.filename !== undefined ? part.data : part.value), Buffer.from('\r\n'));
        }
        pieces.push(Buffer.from(`--${BOUNDARY}--\r\n`));
        return { contentType: `multipart/form-data; boundary=${BOUNDARY}`, body: Buffer.concat(pieces) };
    }

    async upstream(handler) {
        const upstream = await startUpstream(handler);
        this.upstreams.push(upstream);
        this.ports.server.push(upstream.port);
        return upstream.port;
    }

    captureConsole() {
        for (const level of ['log', 'info', 'warn', 'error']) {
            console[level] = (...args) => this.record(`console.${level}`, util.format(...args).split('\n')[0]);
        }
    }

    close() {
        for (const connection of this.connections) connection.abort();
        for (const upstream of this.upstreams) upstream.close();
    }
}

module.exports = { Toolkit };
