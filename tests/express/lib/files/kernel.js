/* What the checks of send.js and serve-static.js say about files above the 64 kB that send.js reads whole: over the
 * layer the kernel sends them, or uWS over TLS (res.respondWithFile), and a stream does where that cannot be, or where
 * somebody would miss the stream. */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const CERTIFICATES = path.join(__dirname, '../../../tls');

/* Makes a directory with the files of `sizes` (name: size) under a temporary one: { dir, contents } */
function makeFiles(sizes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-kernel-'));
    const contents = {};
    for (const [name, size] of Object.entries(sizes)) {
        contents[name] = crypto.randomBytes(size);
        fs.writeFileSync(path.join(dir, name), contents[name]);
    }
    return { dir, contents };
}

/* An application of the layer with `handler` as its one route, over TLS when asked. ask(options) is a request of
 * node:http to it, resolving to its response; get(options) reads that too: { status, message, headers, body, kernel },
 * kernel being whether the file was sent by respondWithFile */
function serve(layer, uWS, handler, tls = false) {
    const app = layer();
    let kernel;
    app.use((req, res, next) => {
        const uws = res._uws;
        const respondWithFile = uws.respondWithFile;
        kernel = false;
        if (respondWithFile !== undefined) uws.respondWithFile = (...args) => (kernel = respondWithFile.apply(uws, args));
        next();
    });
    app.use(handler);
    const ask = (port, options) => new Promise((resolve, reject) => {
        const req = (tls ? https : http).request({ host: '127.0.0.1', port, agent: false, rejectUnauthorized: false, ...options }, resolve);
        req.setTimeout(5000, () => req.destroy());
        req.on('error', reject).end(options.body);
    });
    const read = (response) => new Promise((resolve) => {
        const chunks = [];
        const closed = () => resolve({ status: response.statusCode, message: response.statusMessage, headers: response.headers, body: Buffer.concat(chunks), complete: response.complete, kernel });
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', () => {});
        /* a connection that was reset while nobody read the response has closed it by now: at once under Bun, whose
         * client reads on, and under Node when its socket was not paused yet */
        if (response.closed) closed();
        else response.on('close', closed);
    });
    return new Promise((resolve) => {
        const listening = () => {
            const port = server.address().port;
            resolve({ ask: (options = {}) => ask(port, options), get: async (options = {}) => read(await ask(port, options)), read, close: () => server.close() });
        };
        const host = '127.0.0.1';
        const server = tls
            ? app.listen(uWS.SSLApp({ key_file_name: path.join(CERTIFICATES, 'a.test-key.pem'), cert_file_name: path.join(CERTIFICATES, 'a.test.pem') }), 0, host, listening)
            : app.listen(0, host, listening);
    });
}

/* Collects what does not hold: { is(what, actual, expected), result } */
function collect() {
    const result = { passes: 0, failures: [] };
    const is = (what, actual, expected) => {
        const [a, b] = [actual, expected].map((value) => JSON.stringify(value));
        if (a === b) result.passes++;
        else result.failures.push(`${what}: ${a} instead of ${b}`);
    };
    return { is, result };
}

/* Whether uWS has respondWithFile here, and send.js uses it: under Bun for a file of a type that Bun sends without a
 * Content-Disposition of its own, as video (src/bun.js) */
const KERNEL = process.platform !== 'win32' && process.env.FILES_READFILE !== 'none';

module.exports = { KERNEL, makeFiles, serve, collect };
