/* The raw API given what it was not meant to get, and the defects it had: tryEnd() with an empty chunk, lengths
 * that are not whole numbers, line breaks in header values and statuses, the request accessors called in any
 * order, empty lines before a request line, a removed handler, the address of a WebSocket, a head with
 * Content-Length 0 that comes in two packets, calls that ended the process, and what an app does with descriptors.
 * Requests are written byte for byte. Run with both: node api.js, bun api.js; what the adapter for Bun does not
 * have, and what Bun.serve answers otherwise, is checked on Node only: empty lines before a request line (400), the
 * reason of a status (its own) and an answer to GET without a body (a length) */
const uWS = require('../dist/index.js');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const port = 9021;
const isBun = process.versions.bun !== undefined;
let failures = 0;
let passes = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        passes++;
    }
}

/* Writes the parts one by one with a pause in between, so that each comes in a packet of its own; resolves
 * with all the bytes once the server closed the connection, or after the time given */
function exchange(parts, wait = 2000, to = port) {
    return new Promise((resolve) => {
        const socket = net.connect(to, '127.0.0.1');
        const chunks = [];
        const started = Date.now();
        const timer = setTimeout(() => socket.destroy(), wait);
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', () => {});
        socket.on('close', () => {
            clearTimeout(timer);
            resolve({ text: Buffer.concat(chunks).toString('latin1'), ms: Date.now() - started });
        });
        socket.on('connect', async () => {
            for (let i = 0; i < parts.length; i++) {
                if (i !== 0) await new Promise((r) => setTimeout(r, 50));
                socket.write(parts[i]);
            }
        });
    });
}

const get = (path, headers = '') => exchange([`GET ${path} HTTP/1.1\r\nHost: x\r\n${headers}Connection: close\r\n\r\n`]);
const headOf = (text) => text.slice(0, text.indexOf('\r\n\r\n'));
const bodyOf = (text) => text.slice(text.indexOf('\r\n\r\n') + 4);
const errorOf = (f) => {
    try {
        f();
        return 'none';
    } catch (e) {
        return e.constructor.name;
    }
};

/* A handler that throws (the defects make some throw) is a failure, and the others still run */
process.on('uncaughtException', (e) => {
    failures++;
    console.error(`Test failed: a handler threw ${e && e.message}`);
});

/* What the handlers saw, by path */
const seen = {};
const app = uWS.App();

/* tryEnd() and endWithoutBody(): a length that is no whole number from 0 to 2^53 - 1 throws, undefined is none */
app.get('/try-end-empty', (res) => {
    /* Kept from ending the process where the defect leaves the response unfinished */
    res.onAborted(() => {});
    res.cork(() => {
        seen.empty = JSON.stringify(res.tryEnd('', 3));
        try {
            seen.rest = JSON.stringify(res.tryEnd('abc', 3));
        } catch (e) {
            seen.rest = e.constructor.name;
        }
    });
});
app.get('/try-end-undefined', (res) => {
    res.onAborted(() => {});
    res.cork(() => {
        seen.undefinedTotal = JSON.stringify(res.tryEnd('abc', undefined));
    });
});
app.get('/end-without-body-undefined', (res) => {
    res.onAborted(() => {});
    res.endWithoutBody(undefined);
});
app.get('/lengths', (res) => {
    res.onAborted(() => {});
    seen.lengths = [
        errorOf(() => res.tryEnd('abc', -1)),
        errorOf(() => res.tryEnd('abc', 1.5)),
        errorOf(() => res.tryEnd('abc', 2 ** 53)),
        errorOf(() => res.tryEnd('abc', NaN)),
        errorOf(() => res.endWithoutBody(-1)),
        errorOf(() => res.endWithoutBody(Infinity)),
        errorOf(() => res.collectBody(-1, () => {})),
    ].join(' ');
    res.end('ok');
});

/* The same where the response frames its body otherwise: the application's own Content-Length or Transfer-Encoding,
 * and a response without a body (to HEAD, or 204) */
const framings = {
    'own Content-Length': (res) => [res.writeHeader('Content-Length', '3').tryEnd('', 3), res.tryEnd('abc', 3)],
    'own Transfer-Encoding': (res) => [res.writeHeader('Transfer-Encoding', 'chunked').tryEnd('', 3), res.tryEnd('abc', 3)],
    'own Content-Length, total undefined': (res) => [res.writeHeader('Content-Length', '3').tryEnd('abc', undefined)],
    'HEAD': (res) => [res.tryEnd('', 3)],
    'HEAD, endWithoutBody(undefined)': (res) => [res.endWithoutBody(undefined) && 'ended'],
    '204': (res) => [res.writeStatus('204 No Content').tryEnd('', 3)],
};
Object.entries(framings).forEach(([, calls], i) => app.any(`/framing/${i}`, (res) => {
    res.onAborted(() => {});
    res.cork(() => {
        try {
            seen.framing = JSON.stringify(calls(res));
        } catch (e) {
            seen.framing = e.constructor.name;
        }
    });
}));

/* A header name that is no token says nothing of the framing either: CR where Content-Length and Transfer-Encoding
 * have their hyphen */
app.get('/framing-names', (res) => {
    res.onAborted(() => {});
    res.writeHeader('Content\rLength', '5');
    res.writeHeader('Transfer\rEncoding', 'chunked');
    res.end('abc');
});

/* Header lines: CR, LF and NUL in a value go as spaces, a header whose name is no token is left out */
app.get('/header-values', (res) => {
    res.onAborted(() => {});
    res.writeHeader('x-a', 'a\r\nx-injected: b');
    res.writeHeader('x-nul', 'a\u0000b');
    res.writeHeader('bad name', 'v');
    res.writeHeader('x-after', 'c');
    res.end('ok');
});
app.get('/status-line', (res) => {
    res.onAborted(() => {});
    seen.status = errorOf(() => res.writeStatus('hello'));
    res.writeStatus('200 OK\r\nx-injected: b');
    res.end('ok');
});

/* The request accessors in any order: each gives what it gives when called first */
const accessors = {
    getUrl: (req) => req.getUrl(),
    getFullUrl: (req) => req.getFullUrl(),
    'getQuery()': (req) => req.getQuery(),
    'getQuery(key)': (req) => req.getQuery('a'),
    getParameter: (req) => req.getParameter(0),
    getHeader: (req) => req.getHeader('x-h'),
    getHeaders: (req) => JSON.stringify(req.getHeaders()),
    getJoinedHeaders: (req) => req.getJoinedHeaders(),
    forEach: (req) => {
        const each = [];
        req.forEach((key, value) => each.push(`${key}=${value}`));
        return each.join(',');
    },
    getMethod: (req) => req.getMethod(),
    getCaseSensitiveMethod: (req) => req.getCaseSensitiveMethod(),
};
let order = [];
app.get('/order/:id', (res, req) => {
    let last;
    for (const name of order) last = accessors[name](req);
    seen.order = last;
    res.end('ok');
});

/* A request line after empty lines */
app.get('/after-empty-lines', (res) => res.end('answered'));

/* A head with Content-Length 0 in two packets */
app.post('/zero', (res) => {
    res.onAborted(() => {});
    res.onData((chunk, last) => {
        if (last) res.cork(() => res.end('zero'));
    });
});

/* The address of a WebSocket, in open */
app.ws('/ws', {
    open: (ws) => {
        seen.wsAddress = Buffer.from(ws.getRemoteAddressAsText()).toString();
        seen.wsBinary = Buffer.from(ws.getRemoteAddress()).toString('hex');
        ws.end(1000);
    },
});
app.get('/address', (res) => {
    seen.resAddress = Buffer.from(res.getRemoteAddressAsText()).toString();
    seen.resBinary = Buffer.from(res.getRemoteAddress()).toString('hex');
    res.end('ok');
});

/* A removed handler leaves no route behind that sends a request to the handler of another method; a use()
 * handler that reads the method leaves it as the router needs it */
/* Calls in an order that wrote bytes that were no HTTP: the head after the body, or a body longer than its
 * Content-Length. Each is answered twice, pipelined */
const sequences = [
    ['write, writeHeader, end', 'ab', (res) => { res.write('a'); res.writeHeader('x-late', 'y'); res.end('b'); }],
    ['write, writeHead, end', 'ab', (res) => { res.write('a'); res.writeHead('404 Not Found', 'x-late: y\r\n'); res.end('b'); }],
    ['write, respond', 'ab', (res) => { res.write('a'); res.respond('404 Not Found', 'x-late: y\r\n', 'b'); }],
    ['write, respondWithETag', 'ab', (res) => { res.write('a'); res.respondWithETag('404 Not Found', 'x-late: y\r\n', 'b', true); }],
    ['tryEnd("ab", 10), write, end', 'abcdefghij', (res) => { res.tryEnd('ab', 10); res.write('cdefghij'); res.end(); }],
    ['tryEnd("ab", 10), writeHeader, tryEnd', 'abcdefghij', (res) => { res.tryEnd('ab', 10); res.writeHeader('x-late', 'y'); res.tryEnd('cdefghij', 10); }],
    ['tryEnd("ab", 10), end of 8', 'abcdefghij', (res) => { res.tryEnd('ab', 10); res.end('cdefghij'); }],
    ['tryEnd("ab", 10), end of 12', 'abcdefghij', (res) => { res.tryEnd('ab', 10); res.end('cdefghijklmn'); }],
    ['tryEnd("ab", 10), tryEnd of 12', 'abcdefghij', (res) => { res.tryEnd('ab', 10); res.tryEnd('cdefghijklmn', 10); }],
    ['tryEnd("abc", 1)', 'abc', (res) => { res.tryEnd('abc', 1); }],
    ['tryEnd of "\u00e9" with its length', '\u00c3\u00a9', (res) => { const text = '\u00e9'; res.tryEnd(text, text.length); }],
    ['tryEnd("ab", 10), endWithoutBody', null, (res) => { res.tryEnd('ab', 10); res.endWithoutBody(); }],
];
sequences.forEach(([, , calls], i) => app.get(`/sequence/${i}`, (res) => {
    res.onAborted(() => {});
    calls(res);
}));

/* The responses in what came, as a client reads them: null when something in it is no HTTP. A response cut
 * at the end, by a close, is no error */
function responses(text) {
    const list = [];
    let at = 0;
    while (at < text.length) {
        const headEnd = text.indexOf('\r\n\r\n', at);
        if (headEnd === -1) return /^HTTP\/1\.1 [0-9]{3} /.test(text.slice(at)) || 'HTTP/1.1 '.startsWith(text.slice(at)) ? list : null;
        const [statusLine, ...lines] = text.slice(at, headEnd).split('\r\n');
        if (!/^HTTP\/1\.1 [1-9][0-9]{2} [^\r\n]*$/.test(statusLine)) return null;
        const headers = {};
        for (const line of lines) {
            const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+): ?([^\r\n]*)$/.exec(line);
            if (match === null) return null;
            headers[match[1].toLowerCase()] = match[2];
        }
        at = headEnd + 4;
        let body = '';
        if (headers['transfer-encoding'] === 'chunked') {
            for (;;) {
                const sizeEnd = text.indexOf('\r\n', at);
                if (sizeEnd === -1) return list;
                if (!/^[0-9a-fA-F]+$/.test(text.slice(at, sizeEnd))) return null;
                const size = parseInt(text.slice(at, sizeEnd), 16);
                if (text.length < sizeEnd + 2 + size + 2) return list;
                if (text.slice(sizeEnd + 2 + size, sizeEnd + 4 + size) !== '\r\n') return null;
                body += text.slice(sizeEnd + 2, sizeEnd + 2 + size);
                at = sizeEnd + 4 + size;
                if (size === 0) break;
            }
        } else {
            const length = Number(headers['content-length'] ?? 0);
            if (text.length < at + length) return list;
            body = text.slice(at, at + length);
            at += length;
        }
        list.push({ status: statusLine.slice(9, 12), headers, body });
    }
    return list;
}

const routes = uWS.App();
routes.get('/a', (res) => res.end('get'));
routes.put('/a', (res) => res.end('put'));
routes.any('/*', (res) => res.end('any'));
routes.any('/*', null);
routes.use('/u', (res, req) => {
    seen.useMethod = req.getMethod();
});
routes.post('/u', (res) => res.end('post'));

/* A calls that ended the process: run in a process of its own, which prints the name of what it threw */
/* The message of what the child threw, else its first line: the first line of a throw is where it was */
const errorLine = (text = '') => {
    const lines = text.split('\n').filter((l) => l.trim());
    const message = lines.find((l) => /^\w*(Error|Exception)\b/.test(l) || l.startsWith('(libuv)'));
    return message && message !== lines[0] ? `${lines[0]} ${message}` : lines[0] || '';
};
function inChild(what, code, expected, command = [process.execPath, '-e']) {
    const script = `const uWS = require(${JSON.stringify(require.resolve('../dist/index.js'))});\n${code}`;
    const child = spawnSync(command[0], [...command.slice(1), script], { encoding: 'utf8', timeout: 10000 });
    const out = child.stdout.trim().split('\n').pop();
    check(what, child.status === 0 ? out : `exit ${child.status ?? child.signal}: ${errorLine(child.stderr)}`.slice(0, 300), expected);
}

/* In the handler of a request made to the app of the child, and printed */
const inHandler = (body) => `
const app = uWS.App();
app.get('/*', (res, req) => {
    let name = 'none';
    try { ${body} } catch (e) { name = e.constructor.name; }
    try { res.end('x'); } catch {}
    console.log(name);
    setTimeout(() => process.exit(0), 10);
});
app.listen('127.0.0.1', 0, (token) => {
    require('net').connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'); }).on('error', () => {});
});`;

function children() {
    inChild('res.onData(5) throws a TypeError', inHandler('res.onData(5);'), 'TypeError');
    inChild('res.onAborted(5) throws a TypeError', inHandler('res.onAborted(5);'), 'TypeError');
    inChild('res.collectBody(1024, 5) throws a TypeError', inHandler('res.collectBody(1024, 5);'), 'TypeError');
    inChild('res.cork(5) throws a TypeError', inHandler('res.cork(5);'), 'TypeError');
    inChild('end taken off res throws a TypeError', inHandler('const { end } = res; end("x");'), 'TypeError');
    inChild('respondWithETag taken off res throws a TypeError', inHandler('const { respondWithETag } = res; respondWithETag("200 OK", "", "x");'), 'TypeError');
    inChild('res.respondWithETag without a body throws', inHandler('res.respondWithETag("200 OK", "");'), 'Error');
    inChild('res.end called on req throws a TypeError', inHandler('res.end.call(req, "x");'), 'TypeError');
    inChild('req.forEach(5) throws a TypeError', inHandler('req.forEach(5);'), 'TypeError');
    inChild('getJoinedHeaders taken off req throws a TypeError', inHandler('const { getJoinedHeaders } = req; getJoinedHeaders();'), 'TypeError');
    if (!isBun) {
        inChild('req.onData(5) throws a TypeError', inHandler('req.onData(5);'), 'TypeError');
        inChild('onData taken off req throws a TypeError', inHandler('const { onData } = req; onData(() => {});'), 'TypeError');
        inChild('pause taken off what req.onData gave throws a TypeError', inHandler('const { pause } = req.onData(() => {}); pause();'), 'TypeError');
        inChild('req.onData after the handler of the request throws', inHandler('setImmediate(() => { try { req.onData(() => {}); } catch { console.log("thrown"); } });'), 'thrown');
    }
    inChild('a total whose valueOf throws: tryEnd throws it', inHandler('res.tryEnd("abc", { valueOf() { throw new SyntaxError(); } });'), 'SyntaxError');
    inChild('app.listen with a BigInt port throws a TypeError', 'try { uWS.App().listen("127.0.0.1", 1n, () => {}); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('app.listen without a callback throws a TypeError', 'try { uWS.App().listen("127.0.0.1", 0, 5); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('app.ws with null for the behavior throws a TypeError', 'try { uWS.App().ws("/ws", null); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('app.ws with an idleTimeout of 5 throws a RangeError', 'try { uWS.App().ws("/ws", { idleTimeout: 5 }); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'RangeError');
    inChild('app.ws with a handler that is no function throws a TypeError', 'try { uWS.App().ws("/ws", { message: 5 }); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('app.adoptSocket of what is no socket throws a TypeError', 'try { uWS.App().adoptSocket(require("fs").openSync(process.platform === "win32" ? "NUL" : "/dev/null", "r")); console.log("none"); } catch (e) { console.log(e instanceof TypeError ? "TypeError" : String(e).split("\\n")[0]); }', 'TypeError');
    inChild('app.addChildAppDescriptor of a made up descriptor throws a TypeError', 'try { uWS.App().addChildAppDescriptor(12345); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('a declarative response without end() throws a TypeError', 'try { uWS.App().get("/d", new ArrayBuffer(0)); console.log("none"); } catch (e) { console.log(e.constructor.name); }', 'TypeError');
    inChild('a listen socket closed twice', 'uWS.App().listen("127.0.0.1", 0, (token) => { uWS.us_listen_socket_close(token); uWS.us_listen_socket_close(token); console.log(uWS.us_socket_local_port(token)); });', '-1');
    inChild('res.upgrade with a key that is not 24 characters throws a TypeError', `
const app = uWS.App();
app.ws('/*', { upgrade: (res, req, context) => {
    let name = 'none';
    try { res.upgrade({}, 'short', '', '', context); } catch (e) { name = e.constructor.name; }
    try { res.end('x'); } catch {}
    console.log(name);
    setTimeout(() => process.exit(0), 10);
} });
app.listen('127.0.0.1', 0, (token) => {
    require('net').connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n'); }).on('error', () => {});
});`, 'TypeError');
    inChild('res.upgrade with a context that is not the one given throws a TypeError', `
const app = uWS.App();
app.ws('/*', { upgrade: (res, req, context) => {
    let name = 'none';
    try { res.upgrade({}, req.getHeader('sec-websocket-key'), '', '', {}); } catch (e) { name = e.constructor.name; }
    try { res.end('x'); } catch {}
    console.log(name);
    setTimeout(() => process.exit(0), 10);
} });
app.listen('127.0.0.1', 0, (token) => {
    require('net').connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n'); }).on('error', () => {});
});`, 'TypeError');
    /* on both engines: what is left is the connection whose answer is pending, or under Bun its request */
    inChild('app.closeIdleConnections closes the connection that has its answer, not the one that waits', `
const net = require('net');
const app = uWS.App().get('/', (res) => res.end('x')).get('/late', (res) => {
    res.onAborted(() => {});
    setTimeout(() => res.cork(() => res.end('late')), 300);
});
app.listen('127.0.0.1', 0, (token) => {
    const open = (path) => new Promise((resolve) => {
        const socket = net.connect(uWS.us_socket_local_port(token), '127.0.0.1', () => socket.write('GET ' + path + ' HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'));
        socket.on('close', () => { socket.gone = true; }).on('error', () => {}).resume();
        setTimeout(() => resolve(socket), 100);
    });
    Promise.all([open('/'), open('/late')]).then(([idle, busy]) => {
        const left = app.closeIdleConnections();
        setTimeout(() => {
            console.log(left, idle.gone === true, busy.gone === true);
            process.exit();
        }, 100);
    });
});`, '1 true false');
    inChild('us_listen_socket_ref holds the process again, us_listen_socket_unref lets it end', `
uWS.App().get('/', (res) => res.end('x')).listen('127.0.0.1', 0, (token) => {
    uWS.us_listen_socket_unref(token);
    uWS.us_listen_socket_ref(token);
    setTimeout(() => {
        console.log('held');
        uWS.us_listen_socket_unref(token);
    }, 100).unref();
});`, 'held');
    if (!isBun) sockets();
}

/* Two apps over TLS, 64 clients that connect to them at once, and what to do when the first is through: most still wait
 * then, as uSockets takes five handshakes in each turn of the loop */
const handshakes = (then) => `(async () => {
const uWS = require(${JSON.stringify(require.resolve('../dist/index.js'))});
const [key_file_name, cert_file_name] = ${JSON.stringify(['a.test-key.pem', 'a.test.pem'].map((name) => path.join(__dirname, 'tls', name)))};
const apps = [0, 1].map(() => uWS.SSLApp({ key_file_name, cert_file_name }).get('/*', (res) => res.end('x')));
const ports = await Promise.all(apps.map((app) => new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))))));
const answered = [0, 0];
let done = 0;
await Promise.all(Array.from({ length: 64 }, (_, i) => new Promise((resolve) => {
    const client = require('tls').connect({ port: ports[i % 2], host: '127.0.0.1', rejectUnauthorized: false }, () => {
        if (done++ === 0) ${then};
        client.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n');
    });
    client.on('data', () => resolve(answered[i % 2]++)).on('error', () => {}).on('close', resolve);
})));
console.log(...answered);
process.exit();
})();`;

/* Listening on a descriptor, connections taken over by theirs, the connections of an app, and whether a listen socket
 * keeps the process going: what net.Server and node:cluster hand to an app. None of it is on Bun, nor the first two on Windows */
function sockets() {
    const start = `
const net = require('net');
const ask = (port) => new Promise((resolve) => require('http').get({ port, host: '127.0.0.1', agent: false }, (res) => res.on('data', (data) => resolve(String(data)))).on('error', (err) => resolve(err.code)));
const app = uWS.App().get('/', (res) => res.end(Buffer.from(res.getRemoteAddress()).join('.'))).get('/never', (res) => { res.onAborted(() => {}); });`;
    if (process.platform !== 'win32') {
        inChild('app.listen_fd serves on a duplicate of the descriptor', `${start}
const bound = net._createServerHandle('127.0.0.1', 0, 4);
const name = {};
bound.getsockname(name);
const token = app.listen_fd(bound.fd, 16);
bound.close(async () => {
    const seen = [uWS.us_socket_local_port(token) === name.port, await ask(name.port)];
    uWS.us_listen_socket_close(token);
    console.log(...seen, await ask(name.port));
});`, 'true 127.0.0.1 ECONNREFUSED');
        inChild('app.listen_fd returns the error: no descriptor, no socket', 'console.log(uWS.App().listen_fd(9999, 16), uWS.App().listen_fd(require("fs").openSync("/dev/null", "r"), 16));',
            `${-os.constants.errno.EBADF} ${-os.constants.errno.ENOTSOCK}`);
        inChild('app.adoptSocket with duplicate leaves the descriptor to the caller, and finds the address', `${start}
const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    const adopted = app.adoptSocket(socket._handle.fd, undefined, true) === app;
    socket.destroy();
    server.close();
    console.log(adopted);
}).listen(0, '127.0.0.1', async () => console.log(await ask(server.address().port)));`, '127.0.0.1');
        /* files take all descriptors but 40, and 30 of these go to the clients, so that some connections find none */
        inChild('connections of two listen sockets that find no descriptor wait for one, and the processor is not busy', `${start}
const fs = require('fs');
/* on macOS libuv opens a kqueue for a pipe when stdout or stderr is first used: before the descriptors run out */
process.stdout;
process.stderr;
app.listen('127.0.0.1', 0, (a) => app.listen('127.0.0.1', 0, (b) => {
    const files = [];
    try { for (;;) files.push(fs.openSync('/dev/null')); } catch {}
    files.splice(0, 40).forEach((fd) => fs.closeSync(fd));
    /* macOS takes a connection off the queue before it finds a descriptor for it, and resets it when there is none;
     * Linux leaves it waiting. There each of them is served or reset */
    let served = 0, reset = 0;
    for (let i = 0; i < 30; i++) {
        net.connect(uWS.us_socket_local_port(i % 2 ? a : b), '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'); }).on('data', () => { served++; })
            .on('error', () => { reset++; });
    }
    setTimeout(() => {
        const before = process.cpuUsage();
        setTimeout(() => {
            const { user, system } = process.cpuUsage(before);
            const results = [served > 0 && served < 30, user + system < 150000];
            files.forEach((fd) => fs.closeSync(fd));
            setTimeout(() => { console.log(...results, served + (process.platform === 'darwin' ? reset : 0)); process.exit(); }, 200);
        }, 500);
    }, 300);
}));`, 'true true 30', ['sh', '-c', 'ulimit -n 120; exec "$0" -e "$1"', process.execPath]);
    }
    inChild('app.getConnections, closeIdleConnections and closeAllConnections, of the app and of a port', `${start}
app.listen('127.0.0.1', 0, (a) => app.listen('127.0.0.1', 0, async (b) => {
    const [first, second] = [a, b].map(uWS.us_socket_local_port);
    const open = (port, path) => new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
            if (path) socket.write('GET ' + path + ' HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n');
            setTimeout(resolve, 100);
        });
        socket.on('error', () => {}).resume();
    });
    await Promise.all([open(first, '/'), open(first, '/never'), open(first), open(second, '/')]);
    const counts = [app.getConnections(), app.getConnections(first), app.closeIdleConnections(first), app.getConnections(), app.closeIdleConnections()];
    counts.push(app.closeAllConnections(second), app.getConnections(), app.closeAllConnections(), app.getConnections());
    console.log(...counts);
    process.exit();
}));`, '4 3 2 3 2 0 2 0 0');
    inChild('app.closeAllConnections, when each connection that closes upgrades the one behind it', `${start}
const pending = [];
let open = 0;
app.ws('/ws', {
    upgrade: (res, req, context) => {
        const key = req.getHeader('sec-websocket-key');
        pending.unshift(res);
        res.onAborted(() => {
            pending.splice(pending.indexOf(res), 1);
            if (pending.length) pending.shift().upgrade({}, key, '', '', context);
        });
        if (pending.length < 6) return;
        setImmediate(() => {
            console.log(app.getConnections(), app.closeAllConnections(), app.getConnections(), open);
            process.exit();
        });
    },
    open: () => { open++; },
});
app.listen('127.0.0.1', 0, (token) => {
    for (let i = 0; i < 6; i++) net.connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET /ws HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n'); }).on('error', () => {});
});`, '6 0 0 3');
    inChild('app.close, when each connection that closes closes the one behind it', `
const pending = [];
const app = uWS.App();
app.listen('127.0.0.1', 0, (token) => {
    const connect = () => void require('net').connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'); }).on('error', () => {});
    app.get('/*', (res) => {
        const i = pending.push(res) - 1;
        res.onAborted(() => {
            pending[i] = null;
            pending[i ^ 1]?.close();
        });
        if (pending.length < 6) return connect();
        setImmediate(() => {
            app.close();
            console.log(pending.filter(Boolean).length, 'open');
            process.exit();
        });
    });
    connect();
});`, '0 open');
    inChild('what filter() gives for a connection that closed: res.upgrade and res.upgradeRaw throw, and later on every method does', `${start}
const messageOf = (call) => { try { call(); return 'nothing'; } catch (e) { return e.message.slice(0, 43); } };
let context;
app.ws('/ws', { upgrade: (res, req, given) => { context = given; res.onAborted(() => {}); } });
app.filter((res, count) => {
    if (count > 0) return;
    const upgrade = () => res.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context);
    const thrown = [messageOf(upgrade), messageOf(() => res.upgradeRaw({ open() {}, data() {}, drain() {}, end() {}, close() {} })), messageOf(() => res.getRemotePort())];
    setImmediate(() => {
        thrown.push(messageOf(() => res.end('x')), messageOf(() => res.getRemotePort()));
        console.log(thrown.join());
        process.exit();
    });
});
app.listen('127.0.0.1', 0, (token) => {
    const client = net.connect(uWS.us_socket_local_port(token), '127.0.0.1', () => {
        client.write('GET /ws HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n');
        setTimeout(() => client.destroy(), 100);
    });
});`, ['uWS.HttpResponse must not be accessed after u', 'uWS.HttpResponse.upgradeRaw must be called b', 'nothing', 'uWS.HttpResponse must not be accessed after u', 'uWS.HttpResponse must not be accessed after u'].map((text) => text.slice(0, 43)).join());
    inChild('a connection that the handler closes by the app: the response goes nowhere, and cannot be upgraded', `${start}
const results = [];
const closing = (act) => (res) => {
    app.closeAllConnections();
    try { results.push(act(res)); } catch (e) { results.push(e.constructor.name); }
};
app.get('/end', closing((res) => res.end('x') === res));
app.get('/file', closing((res) => res.respondWithFile('200 OK', undefined, process.execPath, 0, 1, false, () => {})));
app.get('/upgrade', closing((res) => res.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', null)));
app.listen('127.0.0.1', 0, async (token) => {
    for (const path of ['end', 'file', 'upgrade']) {
        await new Promise((resolve) => net.connect(uWS.us_socket_local_port(token), '127.0.0.1', function () { this.write('GET /' + path + ' HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'); }).on('error', () => {}).on('close', resolve).resume());
    }
    console.log(...results);
    process.exit();
});`, 'true false Error');
    inChild('a connection that the handler of a WebSocket route closes before it yields: no WebSocket opens on it', `${start}
let opened = 0;
app.ws('/a', { upgrade: (res, req) => { res.close(); req.setYield(true); } });
app.ws('/*', { open: (ws) => { opened++; setTimeout(() => ws.send('x'), 50); } });
app.listen('127.0.0.1', 0, (token) => {
    net.connect(uWS.us_socket_local_port(token), '127.0.0.1', function () {
        this.write('GET /a HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n');
    }).on('error', () => {}).on('close', () => setTimeout(() => { console.log('opened', opened); process.exit(); }, 100)).resume();
});`, 'opened 0');
    inChild('a listen socket that is unreferenced lets the process end', `${start}
app.listen('127.0.0.1', 0, (token) => {
    uWS.us_listen_socket_unref(token);
    uWS.us_listen_socket_ref(token);
    uWS.us_listen_socket_unref(token);
    console.log('ends');
});`, 'ends');
    inChild('worker threads that end with an app open: the process goes on', `
const { Worker } = require('worker_threads');
const net = require('net');
const addon = ${JSON.stringify(require.resolve('../dist/index.js'))};
const upgrade = 'GET /ws HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n';
(async () => {
    const codes = [];
    for (const end of ['', 'process.exit(3)', 'uWS.us_listen_socket_unref(token)']) {
        const thread = new Worker('const uWS = require(' + JSON.stringify(addon) + '); const { parentPort } = require("worker_threads"); let token;'
            + 'uWS.App().ws("/ws", { close: () => {} }).get("/*", (res) => { res.onAborted(() => {}); }).filter(() => {}).listen("127.0.0.1", 0, (t) => { token = t; parentPort.postMessage(uWS.us_socket_local_port(t)); });'
            + 'parentPort.once("message", () => { ' + end + ' });', { eval: true });
        const port = await new Promise((resolve) => thread.once('message', resolve));
        const sockets = [upgrade, 'GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n', ''].map((text) => net.connect(port, '127.0.0.1', function () { this.write(text); }).on('error', () => {}).resume());
        await new Promise((resolve) => setTimeout(resolve, 100));
        const ended = new Promise((resolve) => thread.once('exit', resolve));
        if (end) thread.postMessage(''); else thread.terminate();
        if (end.startsWith('uWS')) for (const socket of sockets) socket.destroy();
        codes.push(await ended);
    }
    console.log(...codes);
})();`, '1 3 0');
    /* The thread calls no handler any more, and cuts the one that runs: the request stays without a response and without
     * an abort handler, which ended the whole process. Two requests in one packet: the second comes after the end */
    inChild('worker threads that end inside a handler, or throw there: the process goes on', `
const { Worker } = require('worker_threads');
const net = require('net');
const addon = ${JSON.stringify(require.resolve('../dist/index.js'))};
(async () => {
    const seen = [];
    for (const end of ['for (;;);', 'process.exit(3);', 'throw new Error("thrown");']) {
        const thread = new Worker('const uWS = require(' + JSON.stringify(addon) + '); const { parentPort } = require("worker_threads");'
            + 'uWS.App().get("/*", (res) => { parentPort.postMessage("in"); ' + end + ' }).listen("127.0.0.1", 0, (token) => parentPort.postMessage(uWS.us_socket_local_port(token)));', { eval: true });
        thread.on('error', (err) => seen.push(err.message));
        const port = await new Promise((resolve) => thread.once('message', resolve));
        const ended = new Promise((resolve) => thread.once('exit', resolve));
        const socket = net.connect(port, '127.0.0.1', function () { this.write('GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'.repeat(2)); }).on('error', () => {}).resume();
        const closed = new Promise((resolve) => socket.once('close', resolve));
        await new Promise((resolve) => thread.once('message', resolve));
        if (end.startsWith('for')) thread.terminate();
        seen.push(await ended);
        await closed;
    }
    console.log(...seen);
})();`, '1 3 thrown 1');
    inChild('app.close closes the connections whose handshake waits for its turn, and those of no other app', handshakes('apps[0].close()'), '0 32');
    inChild('app.getConnections counts the connections whose handshake waits for its turn, and app.closeAllConnections closes them',
        handshakes('answered.push(apps[0].getConnections() + apps[1].getConnections(), apps[0].closeAllConnections(), apps[0].getConnections(), apps[1].getConnections())'), '0 32 64 0 0 32');
    inChild('a thread that ends while handshakes wait for their turn: the process goes on', `
new (require('worker_threads').Worker)(${JSON.stringify(handshakes('process.exit()'))}, { eval: true }).on('exit', (code) => console.log('ended', code));`, 'ended 0');
    inChild('us_listen_socket_unref of a closed listen socket does nothing, of none throws', `
uWS.App().listen('127.0.0.1', 0, (token) => {
    uWS.us_listen_socket_close(token);
    uWS.us_listen_socket_unref(token);
    try { uWS.us_listen_socket_unref({}); console.log('none'); } catch (e) { console.log(e.constructor.name); }
});`, 'Error');
    inChild('app.listen_unix on a path longer than the system takes gives false', `uWS.App().listen_unix((token) => console.log(token), '/tmp/' + 'x'.repeat(5000));`, 'false');
}

async function run(routesPort) {
    /* 1: an empty chunk of tryEnd ends nothing */
    const empty = await get('/try-end-empty');
    check('tryEnd("", 3) is [true, false]', seen.empty, '[true,false]');
    check('tryEnd("abc", 3) after it ends the response', seen.rest, '[true,true]');
    check('the body of tryEnd("", 3) then tryEnd("abc", 3)', bodyOf(empty.text), 'abc');

    /* 2: lengths */
    const undefinedTotal = await get('/try-end-undefined');
    check('tryEnd("abc", undefined) is [true, true]', seen.undefinedTotal, '[true,true]');
    check('tryEnd("abc", undefined) sends Content-Length: 3', /\r\ncontent-length: 3\r\n/i.test(headOf(undefinedTotal.text) + '\r\n'), true);
    check('the body of tryEnd("abc", undefined)', bodyOf(undefinedTotal.text), 'abc');
    if (!isBun) {
        const none = await get('/end-without-body-undefined');
        check('endWithoutBody(undefined) sends no Content-Length', /content-length/i.test(headOf(none.text)), false);
    }
    await get('/lengths');
    check('lengths that are not whole numbers from 0 to 2^53 - 1 throw', seen.lengths, 'RangeError RangeError RangeError RangeError RangeError RangeError RangeError');

    /* 3: header values and the status */
    const values = await get('/header-values');
    const lines = headOf(values.text).split('\r\n');
    check('CR and LF in a header value go as spaces', lines.includes('x-a: a  x-injected: b'), true);
    check('no line of its own from a header value', lines.some((line) => line.startsWith('x-injected')), false);
    check('NUL in a header value goes as a space', lines.includes('x-nul: a b'), true);
    check('a header whose name is no token is left out', lines.some((line) => line.startsWith('bad name')), false);
    check('the header after it is there', lines.includes('x-after: c'), true);
    const status = await get('/status-line');
    check('writeStatus("hello") throws a RangeError', seen.status, 'RangeError');
    if (!isBun) check('CR and LF in a status go as spaces', headOf(status.text).split('\r\n')[0], 'HTTP/1.1 200 OK  x-injected: b');

    /* 4, 5: the accessors in every order, and each twice */
    const names = Object.keys(accessors);
    const first = {};
    for (const name of names) {
        order = [name];
        await get('/order/1?a=%41&b=1', 'X-H: v%41\r\n');
        first[name] = seen.order;
    }
    check('getMethod() called first', first.getMethod, 'get');
    check('getQuery(key) called first', first['getQuery(key)'], 'A');
    for (const before of names) {
        for (const name of names) {
            order = [before, name];
            await get('/order/1?a=%41&b=1', 'X-H: v%41\r\n');
            check(`${name} after ${before}`, seen.order, first[name]);
        }
    }

    /* 6: empty lines before the request line. Bun.serve answers them 400 */
    if (!isBun) {
        const afterEmpty = await exchange(['\r\n\r\nGET /after-empty-lines HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n']);
        check('a request after empty lines is answered', bodyOf(afterEmpty.text), 'answered');
        const afterEmptySplit = await exchange(['\r', '\nGET /after-empty-lines HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n']);
        check('a request after an empty line in two packets is answered', bodyOf(afterEmptySplit.text), 'answered');
    }

    /* 7: a removed handler of any() */
    const post = await exchange(['POST /a HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'], 2000, routesPort);
    check('POST /a after any("/*", null) reaches no handler of another method', ['get', 'put'].includes(bodyOf(post.text)), false);
    const put = await exchange(['PUT /a HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'], 2000, routesPort);
    check('PUT /a after it reaches its own', bodyOf(put.text), 'put');
    const getA = await exchange(['GET /a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'], 2000, routesPort);
    check('GET /a after it reaches its own', bodyOf(getA.text), 'get');
    const viaUse = await exchange(['POST /u HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'], 2000, routesPort);
    check('getMethod() in a use() handler', seen.useMethod, 'post');
    check('the route after a use() handler that read the method', bodyOf(viaUse.text), 'post');

    /* 8: the address of a WebSocket in open, as res has it */
    await get('/address');
    const key = 'dGhlIHNhbXBsZSBub25jZQ==';
    await exchange([`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`], 500);
    check('res.getRemoteAddressAsText() has the address', seen.resAddress.length > 0, true);
    check('ws.getRemoteAddressAsText() in open is that of res', seen.wsAddress, seen.resAddress);
    check('ws.getRemoteAddress() in open is that of res', seen.wsBinary, seen.resBinary);

    /* 9: Content-Length 0 with the head in two packets */
    for (const length of ['0', '00']) {
        const text = `POST /zero HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;
        const split = await exchange([text.slice(0, 20), text.slice(20)], 5000);
        check(`Content-Length: ${length}, the head in two packets, is answered`, bodyOf(split.text), 'zero');
        check(`Content-Length: ${length}, the head in two packets, is answered at once`, split.ms < 1000, true);
    }

    /* tryEnd and lengths where the response frames its body otherwise */
    const kinds = Object.keys(framings);
    for (let i = 0; i < kinds.length; i++) {
        const method = kinds[i].startsWith('HEAD') ? 'HEAD' : 'GET';
        seen.framing = undefined;
        const reply = await exchange([`${method} /framing/${i} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`], 1000);
        const head = headOf(reply.text).toLowerCase();
        const lengths = head.split('\r\n').filter((line) => line.startsWith('content-length:'));
        const expected = {
            'own Content-Length': ['[[true,false],[true,true]]', ['content-length: 3'], 'abc'],
            'own Transfer-Encoding': ['[[true,false],[true,true]]', [], 'abc'],
            'own Content-Length, total undefined': ['[[true,true]]', ['content-length: 3'], 'abc'],
            'HEAD': ['[[true,true]]', ['content-length: 3'], ''],
            'HEAD, endWithoutBody(undefined)': ['["ended"]', [], ''],
            '204': ['[[true,true]]', [], ''],
        }[kinds[i]];
        check(`${kinds[i]}: what tryEnd gives`, seen.framing, expected[0]);
        check(`${kinds[i]}: Content-Length`, JSON.stringify(lengths), JSON.stringify(expected[1]));
        const list = method === 'HEAD' ? null : responses(reply.text);
        check(`${kinds[i]}: the body`, method === 'HEAD' ? bodyOf(reply.text) : list && list.length === 1 ? list[0].body : list, expected[2]);
    }
    const named = await get('/framing-names');
    const list = responses(named.text);
    check('header names with CR for a hyphen: what came is HTTP', list !== null && list.length === 1, true);
    check('header names with CR for a hyphen: the body by the Content-Length of the addon', list && list[0] && list[0].headers['content-length'] + ' ' + list[0].body, '3 abc');

    /* Calls in an order that wrote bytes that were no HTTP */
    for (let i = 0; i < sequences.length; i++) {
        const [what, body] = sequences[i];
        const twice = await exchange([`GET /sequence/${i} HTTP/1.1\r\nHost: x\r\n\r\nGET /sequence/${i} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`], 1000);
        const list = responses(twice.text);
        check(`${what}: what came is HTTP`, list !== null, true);
        if (list !== null) {
            check(`${what}: the body`, body === null ? list.length : list.length && list[0].body, body === null ? 0 : body);
            check(`${what}: nothing of the head after the body`, list.some((response) => 'x-late' in response.headers), false);
        }
    }

    /* Calls that ended the process */
    children();
}

app.listen(port, (token) => {
    if (!token) {
        console.error(`Test failed: could not listen on ${port}`);
        process.exit(1);
    }
    routes.listen(port + 1, async (routesToken) => {
        try {
            await run(port + 1);
        } catch (e) {
            failures++;
            console.error('Test failed:', e);
        }
        uWS.us_listen_socket_close(token);
        if (routesToken) uWS.us_listen_socket_close(routesToken);
        if (failures) {
            console.error(`${failures} of ${failures + passes} api tests failed`);
            process.exit(1);
        }
        console.log(`All ${passes} api tests passed`);
        process.exit(0);
    });
});
