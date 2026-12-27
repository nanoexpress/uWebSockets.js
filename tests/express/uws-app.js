/* app.listen(uwsApp, ...): an application served from a uWS app the caller made, as the catch-all next to
 * the app's own routes and WebSockets, over TLS when it is an SSLApp, where req.socket gives the certificate of
 * the client. close() leaves the app to the caller, and after the caller closed the app, it does not close the
 * listen socket the app closed.
 * Run with each engine, after the build copied src to dist: node uws-app.js, bun uws-app.js */
const express = require('../../dist/index.js');
const { X509Certificate } = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const WebSocket = require('ws');

const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');
const certificate = { key_file_name: path.join(misc, 'key.pem'), cert_file_name: path.join(misc, 'cert.pem') };
const fixture = (name) => path.join(__dirname, '..', 'tls', `${name}.pem`);
const isBun = typeof Bun !== 'undefined';
const host = '127.0.0.1';
let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* client: more options of the request, as a certificate */
function request(scheme, port, method, pathname, body, client) {
    return new Promise((resolve) => {
        const options = { host, port, method, path: pathname, agent: false, rejectUnauthorized: false, headers: body ? { 'content-type': 'application/json' } : {}, ...client };
        const req = (scheme === 'https' ? https : http).request(options, (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { text += chunk; });
            response.on('end', () => resolve(`${response.statusCode} ${text}`));
        });
        req.on('error', (err) => resolve(err.code));
        req.end(body);
    });
}

function openWebSocket(port, scheme = 'wss') {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${scheme}://${host}:${port}/chat`, { rejectUnauthorized: false });
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
    });
}

const echo = (ws, text) => new Promise((resolve) => {
    ws.once('message', (data) => resolve(String(data)));
    ws.send(text);
});

const listening = (server) => new Promise((resolve) => server.once('listening', resolve));
const listenSocketOf = (uws) => new Promise((resolve) => uws.listen(host, 0, resolve));

const app = express();
app.use(express.json());
app.get('/', (req, res) => res.json({ protocol: req.protocol, secure: req.secure }));
app.get('/chat', (req, res) => res.send('the page of the chat'));
app.post('/echo', (req, res) => res.json(req.body));

async function main() {
    /* TLS, a WebSocket route and a route of uWS next to the application */
    const uws = express.SSLApp(certificate)
        .ws('/chat', { message: (ws, message, isBinary) => ws.send(message, isBinary) })
        .get('/uws', (res) => res.end('from uWS'));
    const server = app.listen(uws, 0, host);
    await listening(server);
    const { port } = server.address();
    check('req.protocol and req.secure of an SSLApp', await request('https', port, 'GET', '/'), '200 {"protocol":"https","secure":true}');
    check('a body read by express.json() over TLS', await request('https', port, 'POST', '/echo', '{"a":[1,2]}'), '200 {"a":[1,2]}');
    check('a route of the uWS app', await request('https', port, 'GET', '/uws'), '200 from uWS');
    check('a request to the WebSocket route that is not an upgrade goes to the application', await request('https', port, 'GET', '/chat'), '200 the page of the chat');
    const ws = await openWebSocket(port);
    check('a WebSocket of the uWS app', await echo(ws, 'hello'), 'hello');

    /* close(): the listen socket of listen() closes, the rest of the app is the caller's */
    const ownSocket = await listenSocketOf(uws);
    const ownPort = express.us_socket_local_port(ownSocket);
    await new Promise((resolve) => server.close(resolve));
    check('close(): the port of listen() is closed', await request('https', port, 'GET', '/'), 'ECONNREFUSED');
    check('close(): a WebSocket stays open', await echo(ws, 'still there'), 'still there');
    check('close(): the application is still the catch-all on another listen socket of the app', await request('https', ownPort, 'GET', '/'),
        '200 {"protocol":"https","secure":true}');
    check('close(): closeAllConnections() leaves the app alone', (server.closeAllConnections(), await request('https', ownPort, 'GET', '/uws')), '200 from uWS');

    /* listen() again on the same app */
    server.listen(uws, 0, host);
    await listening(server);
    check('listen() again on the same app', await request('https', server.address().port, 'GET', '/'), '200 {"protocol":"https","secure":true}');
    await new Promise((resolve) => server.close(resolve));
    const closed = new Promise((resolve) => ws.once('close', resolve));
    uws.close();
    await closed;
    check('the caller closes the app, and its WebSockets with it', ws.readyState, WebSocket.CLOSED);

    /* a plain App */
    const plain = express.App();
    const plainServer = express().get('/', (req, res) => res.json({ protocol: req.protocol, secure: req.secure }))
        .get('/certificate', (req, res) => res.send(`${typeof req.socket.getPeerCertificate} ${req.socket.authorized}`)).listen(plain, 0, host);
    await listening(plainServer);
    const plainPort = plainServer.address().port;
    check('req.protocol and req.secure of an App', await request('http', plainPort, 'GET', '/'), '200 {"protocol":"http","secure":false}');
    check('req.socket of an App has no certificate', await request('http', plainPort, 'GET', '/certificate'), '200 undefined undefined');

    /* the certificate of the client, on an SSLApp with a ca_file_name: uWS asks for one, and one the CA did not
     * sign fails the handshake. The adapter of Bun asks for none */
    const asking = express.SSLApp({ key_file_name: fixture('a.test-key'), cert_file_name: fixture('a.test'), ca_file_name: fixture('ca') });
    const peer = (req, res) => {
        const { subject, issuer, fingerprint256 } = req.socket.getPeerCertificate();
        res.json({ authorized: req.socket.authorized, subject, issuer, fingerprint256 });
    };
    const askingServer = express().get('/', peer).listen(asking, 0, host);
    await listening(askingServer);
    const askingPort = askingServer.address().port;
    const client = { cert: fs.readFileSync(fixture('client')), key: fs.readFileSync(fixture('client-key')) };
    const given = { authorized: true, subject: { CN: 'uWS test client' }, issuer: { CN: 'uWS test CA' }, fingerprint256: new X509Certificate(client.cert).fingerprint256 };
    check('req.socket.authorized and getPeerCertificate() with a certificate of the CA',
        await request('https', askingPort, 'GET', '/', undefined, client), `200 ${JSON.stringify(isBun ? { authorized: false } : given)}`);
    check('req.socket.authorized and getPeerCertificate() without a certificate', await request('https', askingPort, 'GET', '/'), '200 {"authorized":false}');
    await new Promise((resolve) => askingServer.close(resolve));
    asking.close();

    /* WebSockets are the app's: the server does not count them, nor wait for them */
    const chat = express.App().ws('/chat', {});
    const chatServer = express().get('/', (req, res) => res.send('answer')).listen(chat, 0, host);
    chatServer.maxConnections = 2;
    chatServer.keepAliveTimeout = 100;
    await listening(chatServer);
    const chatPort = chatServer.address().port;
    for (let i = 0; i < 3; i++) await openWebSocket(chatPort, 'ws');
    check('getConnections() without the WebSockets', await new Promise((resolve) => chatServer.getConnections((err, count) => resolve(count))), 0);
    check('maxConnections leaves room for requests beside the WebSockets', await request('http', chatPort, 'GET', '/'), '200 answer');
    /* Bun.serve does not count its connections, and closes those that wait when it stops listening */
    if (process.versions.bun === undefined) {
        const [first, late, over] = [net.connect(chatPort, host), net.connect(chatPort, host), net.connect(chatPort, host)];
        const overClosed = await new Promise((resolve) => {
            over.on('error', () => {}).on('close', () => resolve(true)).resume();
            setTimeout(resolve, 500, false);
        });
        check('maxConnections: one over it is closed, and not the others', [overClosed, first.destroyed, late.destroyed], [true, false, false]);
        first.destroy();
        over.destroy();
        const chatClosed = new Promise((resolve) => {
            chatServer.close(() => resolve('close'));
            setTimeout(resolve, 3000, 'no close').unref();
        });
        late.write('GET /chat HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
        const upgraded = await new Promise((resolve) => late.once('data', (data) => resolve(String(data).split('\r\n')[0])));
        check("close(): a connection that becomes a WebSocket after it does not hold back 'close'", [upgraded, await chatClosed], ['HTTP/1.1 101 Switching Protocols', 'close']);
    }
    chat.close();

    /* the caller closes the app before the server: the listen socket went with the app, and uSockets frees it a
     * turn of the loop later, so the close() of the server after it must not close it again */
    const closeListenSocket = express.us_listen_socket_close;
    let listenSocketsClosed = 0;
    express.us_listen_socket_close = (listenSocket) => {
        listenSocketsClosed++;
        return closeListenSocket(listenSocket);
    };
    try {
        const open = express.App();
        const openServer = express().listen(open, 0, host);
        await listening(openServer);
        await new Promise((resolve) => openServer.close(resolve));
        check('close() closes the listen socket on an app the caller keeps open', listenSocketsClosed, 1);
        open.close();

        const closing = express.App();
        const closingServer = express().listen(closing, 0, host);
        await listening(closingServer);
        const closingPort = closingServer.address().port;
        closing.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const closeResult = await new Promise((resolve) => closingServer.close((err) => resolve(err ? err.code : 'closed')));
        check('the caller closes the app first: close() of the server after it emits close, and closes no listen socket again',
            [closeResult, listenSocketsClosed, closingServer.listening], ['closed', 1, false]);
        check('the caller closes the app first: the port is closed', await request('http', closingPort, 'GET', '/'), 'ECONNREFUSED');
    } finally {
        express.us_listen_socket_close = closeListenSocket;
    }

    /* a port that is taken: the error, and the app of the caller is not closed */
    const other = express.App().get('/alive', (res) => res.end('alive'));
    const otherPort = express.us_socket_local_port(await listenSocketOf(other));
    const error = await new Promise((resolve) => express().listen(other, plainPort, host).once('error', resolve));
    check('listen() on a taken port', error.code, 'EADDRINUSE');
    check('the app of a failed listen() is not closed', await request('http', otherPort, 'GET', '/alive'), '200 alive');
    other.close();
    await new Promise((resolve) => plainServer.close(resolve));
}

main().then(() => {
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log('All tests of app.listen(uwsApp) passed');
    }
}, (err) => {
    console.error(err);
    process.exit(1);
});
