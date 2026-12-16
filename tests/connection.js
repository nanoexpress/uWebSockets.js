/* getConnection(): the object of a connection, the same one for all of its requests and for filter(), and what filter()
 * gives for a connection, also when that is closed. Over TCP and TLS. Run from this folder: node connection.js. The Bun
 * adapter has neither */
const uWS = require('../dist/index.js');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const KEY = path.join(__dirname, '../uWebSockets/misc/key.pem');
const CERT = path.join(__dirname, '../uWebSockets/misc/cert.pem');
const WEBSOCKET = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
const IDLE = { open() {}, data() {}, drain() {}, end() {}, close() {} };
const GONE = 'Error: uWS.HttpResponse must not be accessed';
const CLOSED = 'Error: Invalid access of closed uWS.HttpConnection.';
/* What a res that filter() gave still does when its connection is closed, or its handler returned */
const OF_CONNECTION = ['close', 'getConnection', 'getProxiedRemoteAddress', 'getProxiedRemoteAddressAsText', 'getProxiedRemotePort',
    'getRemoteAddress', 'getRemoteAddressAsText', 'getRemotePort', 'pause', 'resume'];

let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

function thrownBy(call) {
    try {
        call();
        return 'nothing';
    } catch (error) {
        return error.constructor.name + ': ' + error.message;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition) {
    for (let i = 0; i < 500 && !condition(); i++) {
        await sleep(10);
    }
}

const appOf = (secure) => secure ? uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT }) : uWS.App();
const portOf = (app) => new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
const requestOf = (url, headers = '', body = '') => `${body ? 'POST' : 'GET'} ${url} HTTP/1.1\r\nHost: x\r\n${body && `Content-Length: ${body.length}\r\n`}${headers}\r\n${body}`;

/* A client that counts what it sends and receives, without what TLS adds */
function connectTo(port, secure) {
    const tcp = net.connect(port, '127.0.0.1');
    const socket = secure ? tls.connect({ socket: tcp, rejectUnauthorized: false }) : tcp;
    const client = { tcp, socket, sent: 0, received: 0, text: '', closed: false };
    socket.on('data', (data) => {
        client.received += data.length;
        client.text = (client.text + data.toString('latin1')).slice(-2000);
    });
    socket.on('error', () => {});
    socket.on('close', () => { client.closed = true; });
    client.send = (data) => {
        client.sent += data.length;
        socket.write(data);
    };
    /* Resolves with the last answer once the text it ends with has come */
    client.answer = async (end) => {
        await until(() => client.closed || client.text.endsWith(end));
        const { text } = client;
        client.text = '';
        return text.endsWith(end);
    };
    return client;
}

/* Calls all methods of a res that filter() gave, and returns the names of those that do not throw that it is gone */
function accepts(res) {
    const given = {
        cork: [() => {}], onWritable: [() => {}], onAborted: [() => {}], onData: [() => {}], onDataV2: [() => {}], collectBody: [1, () => {}], onFullData: [() => {}],
        upgrade: [{}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', null], upgradeRaw: [IDLE], writeStatus: ['200 OK'], writeHeader: ['a', 'b'], write: ['x'], end: ['x'],
        tryEnd: ['x', 1], respond: ['200 OK', '', 'x'], respondWithETag: ['200 OK', '', 'x', true], respondWithFile: ['200 OK', undefined, __filename, 0, 1, false, () => {}],
        writeInterim: ['103 Early Hints', undefined], writeHead: ['200 OK', undefined]
    };
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(res)).filter((name) => name !== 'constructor' && name !== 'close');
    return [...names, 'close'].filter((name) => {
        const error = thrownBy(() => res[name](...(given[name] ?? [])));
        if (name === 'upgradeRaw') {
            return !error.startsWith('Error: uWS.HttpResponse.upgradeRaw must be called') && !error.startsWith(GONE);
        }
        return !error.startsWith(GONE);
    }).sort();
}

async function run(secure) {
    const name = secure ? 'TLS' : 'TCP';
    const app = appOf(secure);
    let onOpen = () => {};
    let onClosed = () => {};
    let context;
    let pending;
    app.filter((res, count) => count > 0 ? onOpen(res) : onClosed(res));
    const opened = new Promise((resolve) => {
        onOpen = (res) => resolve(res.getConnection());
    });
    const seen = [];
    app.any('/*', (res, req, connection) => {
        seen.push([connection, res.getConnection(), req.getConnection()]);
        const url = req.getUrl();
        if (url === '/later') {
            res.onAborted(() => {});
            setTimeout(() => {
                seen.push([connection, res.getConnection()]);
                res.cork(() => res.end('later'));
            }, 10);
            return;
        }
        res.end('answer');
        seen.push([req.getConnection()]);
    }, (res, req, connection) => {
        seen.push([connection, res.getConnection(), req.getConnection()]);
        res.end('no upgrade');
        seen.push([req.getConnection()]);
    });
    app.ws('/ws', {
        upgrade: (res, req, given) => {
            context = given;
            pending = res;
            res.onAborted(() => { pending = undefined; });
        },
        close: () => {}
    });
    const port = await portOf(app);
    const connect = () => connectTo(port, secure);

    {
        const client = connect();
        const connection = await opened;
        onOpen = () => {};
        let requests = 0;
        for (const [url, headers, body, end] of [['/', '', '', 'answer'], ['/', '', 'a body', 'answer'], ['/later', '', '', 'later'], ['/', 'Connection: Upgrade\r\nUpgrade: x\r\n', '', 'no upgrade'], ['/', '', '', 'answer']]) {
            client.send(requestOf(url, headers, body));
            requests += await client.answer(end);
        }
        check(`${name}: the requests of a connection are answered`, requests, 5);
        check(`${name}: all of them, and filter(), have one object for it`, seen.length === 10 && seen.flat().every((each) => each === connection), true);
        check(`${name}: the bytes of all of them`, [connection.getBytesRead(), connection.getBytesWritten()], [client.sent, client.received]);
        check(`${name}: the addresses`, [connection.getRemoteAddressAsText(), connection.getLocalAddressAsText()].map((text) => Buffer.from(text).toString()), ['127.0.0.1', '127.0.0.1']);
        check(`${name}: the ports`, [connection.getRemotePort(), connection.getLocalPort()], [client.tcp.localPort, port]);
        check(`${name}: what has nothing to say gives the object back`, [connection.setNoDelay(true), connection.setKeepAlive(true, 60), connection.onClose(() => {})].every((each) => each === connection), true);
        check(`${name}: a handler that is none`, thrownBy(() => connection.onClose('x')).slice(0, 9), 'TypeError');
        check(`${name}: a method on another object`, thrownBy(() => connection.getBytesRead.call({})), 'TypeError: Illegal invocation');
        if (secure) {
            check(`${name}: no certificate of a client that has none`, connection.getX509Certificate(), '');
        }
        const ends = [];
        for (const n of [1, 2]) {
            connection.onClose((...bytes) => ends.push([n, ...bytes]));
        }
        client.socket.end();
        await until(() => ends.length === 2);
        check(`${name}: each handler is told of the close, and of the bytes`, ends, [[1, client.sent, client.received], [2, client.sent, client.received]]);
        const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(connection)).filter((method) => method !== 'constructor');
        check(`${name}: every method throws then`, methods.filter((method) => thrownBy(() => connection[method](() => {})) !== CLOSED), []);
    }

    /* How a connection ends, or leaves HTTP: the handler is called once each time */
    {
        const ends = {};
        const ways = {
            'the client resets it': (connection, client) => client.tcp.resetAndDestroy(),
            'connection.close()': (connection) => connection.close(),
            'connection.end()': (connection) => connection.end(),
            'app.closeIdleConnections()': () => app.closeIdleConnections(),
            'app.closeAllConnections()': () => app.closeAllConnections(),
            'a response that says Connection: close': (connection, client) => client.send(requestOf('/', 'Connection: close\r\n')),
            'res.upgrade()': async (connection, client) => {
                client.send(requestOf('/ws', WEBSOCKET));
                await until(() => pending);
                pending.cork(() => pending.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context));
                pending = undefined;
            },
            'res.upgradeRaw()': (connection, client) => client.send(requestOf('/raw'))
        };
        app.get('/raw', (res) => res.upgradeRaw(IDLE));
        for (const way of Object.keys(ways)) {
            const given = new Promise((resolve) => {
                onOpen = (res) => resolve(res.getConnection());
            });
            const client = connect();
            const connection = await given;
            connection.onClose(() => {
                ends[way] = (ends[way] ?? 0) + 1;
                ends[way] += thrownBy(() => connection.getRemotePort()) === CLOSED ? 0 : 100;
            });
            client.send(requestOf('/'));
            await client.answer('answer');
            await ways[way](connection, client);
            await until(() => ends[way]);
            client.socket.destroy();
            await sleep(20);
        }
        onOpen = () => {};
        check(`${name}: onClose, whatever ends a connection`, ends, Object.fromEntries(Object.keys(ways).map((way) => [way, 1])));
    }

    /* end() and close() while a response is under way, and before the first request */
    {
        const large = Buffer.alloc(20000000, 'x');
        const events = [];
        app.get('/large/:way', (res, req) => {
            const connection = res.getConnection();
            const way = req.getParameter(0);
            res.onAborted(() => events.push(`${way} aborted`));
            connection.onClose((read, written) => events.push(`${way} closed ${written >= large.length}`));
            setTimeout(() => res.cork(() => {
                if (way === 'before') {
                    connection.end();
                }
                res.end(large);
                if (way !== 'before') {
                    connection[way]();
                }
            }), 10);
        });
        for (const [way, whole] of [['before', true], ['end', true], ['close', false]]) {
            const client = connect();
            client.send(requestOf(`/large/${way}`));
            await until(() => client.closed);
            check(`${name}: ${way === 'before' ? 'end() ahead of the response' : `${way}() behind the response`}: the client has all of it`, client.received > large.length, whole);
        }
        check(`${name}: onClose comes behind the response, or the abort handler behind it`, events, ['before closed true', 'end closed true', 'close closed true']);
        for (const way of ['end', 'close']) {
            let requests = seen.length;
            onOpen = (res) => res.getConnection()[way]();
            const client = connect();
            client.send(requestOf('/'));
            await until(() => client.closed);
            check(`${name}: ${way}() in filter() refuses a client`, [client.received, seen.length - requests], [0, 0]);
        }
        onOpen = () => {};
        /* a second request in the packet of the one that ends the connection */
        let served = 0;
        app.get('/last', (res) => {
            served++;
            res.end('last');
        });
        app.get('/ends', (res, req) => {
            served++;
            res.end('ends');
            req.getConnection().end();
        });
        const client = connect();
        client.send(requestOf('/ends') + requestOf('/last'));
        await until(() => client.closed);
        check(`${name}: end() behind the response, with another request there already`, [client.text.endsWith('ends'), served], [true, 1]);
    }

    /* What filter() gives when a connection opens, kept, and when it has closed */
    {
        const ofOpen = secure ? [...OF_CONNECTION, 'getX509Certificate'].sort() : OF_CONNECTION;
        const ways = {
            'is idle': ['/', '', (client) => client.answer('answer')],
            'has a response under way': ['/never', '', () => until(() => pending)],
            'is a WebSocket': ['/ws', WEBSOCKET, async () => {
                await until(() => pending);
                pending.cork(() => pending.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context));
            }]
        };
        app.get('/never', (res) => {
            pending = res;
            res.onAborted(() => { pending = undefined; });
        });
        for (const [state, [url, headers, reach]] of Object.entries(ways)) {
            let opening;
            let closing;
            let atClosing;
            onOpen = (res) => { opening = res; };
            onClosed = (res) => {
                closing = res;
                /* with the context of an upgrade that waits: what ended the process */
                atClosing = [res.getConnection(), thrownBy(() => res.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context)).slice(0, GONE.length), accepts(res)];
            };
            const client = connect();
            client.send(requestOf(url, headers));
            await reach(client);
            /* close() is the last one called */
            check(`${name}: a connection that ${state}: what filter() gave at its opening is for what is of the connection`, accepts(opening), state === 'is a WebSocket' ? [] : ofOpen);
            client.socket.destroy();
            if (state !== 'is a WebSocket') {
                await until(() => atClosing);
                check(`${name}: what filter() gives when that closes does no harm`, atClosing, [undefined, GONE, OF_CONNECTION]);
                await sleep(10);
                check(`${name}: and later both do nothing`, [accepts(opening), accepts(closing)], [[], []]);
            }
            pending = undefined;
        }
        onOpen = onClosed = () => {};
    }

    /* A response whose connection is closed while its handler runs: what it does goes nowhere, and later it is gone */
    {
        const results = {};
        const closing = (url, act) => app.get(url, (res) => {
            app.closeAllConnections();
            results[url] = thrownBy(() => act(res)).slice(0, GONE.length);
        });
        closing('/closed/end', (res) => res.writeStatus('200 OK').writeHeader('a', 'b').end('x'));
        closing('/closed/cork', (res) => res.cork(() => res.tryEnd('x', 1)));
        closing('/closed/file', (res) => check(`${name}: a file for a closed connection is not sent`, res.respondWithFile('200 OK', undefined, __filename, 0, 1, false, () => {}), false));
        closing('/closed/raw', (res) => res.upgradeRaw(IDLE));
        closing('/closed/upgrade', (res) => res.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context));
        closing('/closed/connection', (res) => check(`${name}: nor is there an object for it`, res.getConnection(), undefined));
        app.get('/closed/later', (res) => {
            app.closeAllConnections();
            setTimeout(() => {
                results['/closed/later'] = accepts(res);
            }, 10);
        });
        for (const url of ['end', 'cork', 'file', 'raw', 'upgrade', 'connection', 'later']) {
            const client = connect();
            client.send(requestOf(`/closed/${url}`));
            await until(() => client.closed && `/closed/${url}` in results);
        }
        check(`${name}: a connection that is closed while the handler runs`, results, {
            '/closed/end': 'nothing', '/closed/cork': 'nothing', '/closed/file': 'nothing', '/closed/raw': 'Error: uWS.HttpResponse.upgradeRaw must be c',
            '/closed/upgrade': GONE, '/closed/connection': 'nothing', '/closed/later': []
        });
    }

    /* One that waits for its upgrade, from the filter that is told that its connection is closed */
    {
        let thrown;
        const client = connect();
        client.send(requestOf('/ws', WEBSOCKET));
        await until(() => pending);
        onClosed = () => {
            thrown = thrownBy(() => pending.upgrade({}, 'dGhlIHNhbXBsZSBub25jZQ==', '', '', context)).slice(0, GONE.length);
        };
        client.socket.destroy();
        await until(() => thrown);
        onClosed = () => {};
        check(`${name}: a response that waits for its upgrade, when its connection closes`, thrown, GONE);
    }
    app.close();

    /* An app that asks for no connection */
    {
        const lengths = [];
        const other = appOf(secure).get('/*', function (res) {
            lengths.push(arguments.length);
            res.end('answer');
        });
        const client = connectTo(await portOf(other), secure);
        for (let i = 0; i < 2; i++) {
            client.send(requestOf('/'));
            await client.answer('answer');
        }
        check(`${name}: a handler gets two arguments where nothing asks for the connection`, lengths, [2, 2]);
        client.socket.destroy();
        other.close();
    }

    /* A thread that ends while its connections are open, and one that is closed in its own handler */
    for (const way of ['process.exit()', 'terminate()']) {
        const worker = new Worker(__filename, { workerData: { secure } });
        const threadPort = await new Promise((resolve) => worker.once('message', resolve));
        const clients = Array.from({ length: 5 }, () => connectTo(threadPort, secure));
        for (const client of clients) {
            client.send(requestOf('/'));
            await client.answer('answer');
        }
        if (way === 'terminate()') {
            await worker.terminate();
        } else {
            worker.postMessage('exit');
            await new Promise((resolve) => worker.once('exit', resolve));
        }
        await until(() => clients.every((client) => client.closed));
        check(`${name}: a thread that ends by ${way} closes its connections`, clients.map((client) => client.closed), [true, true, true, true, true]);
    }
}

if (isMainThread) {
    setTimeout(() => {
        console.error('Test failed: connection.js did not finish');
        process.exit(1);
    }, 120000).unref();
    (async () => {
        for (const secure of [false, true]) {
            await run(secure);
        }
        console.log(failures ? `${failures} connection tests failed` : 'All connection tests passed');
        process.exit(failures ? 1 : 0);
    })();
} else {
    const app = appOf(workerData.secure);
    const kept = [];
    app.filter((res, count) => {
        if (count > 0) {
            kept.push(res, res.getConnection().onClose(() => {}));
        }
    });
    app.get('/*', (res) => res.end('answer'));
    portOf(app).then((port) => parentPort.postMessage(port));
    parentPort.once('message', () => process.exit());
}
