/* res.upgradeRaw(), the upgrade handler of app.any() and CONNECT: the connection of a request taken out of HTTP, over TCP and
 * TLS. Run from this folder: node raw.js. The Bun adapter has no raw sockets */
const uWS = require('../dist/index.js');
const fs = require('fs');
const net = require('net');
const os = require('os');
const tls = require('tls');
const path = require('path');
const { once } = require('events');
const { Duplex } = require('stream');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const KEY = path.join(__dirname, '../uWebSockets/misc/key.pem');
const CERT = path.join(__dirname, '../uWebSockets/misc/cert.pem');
const HEAD = 'GET /echo HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive, Upgrade\r\nUpgrade: echo\r\n\r\n';
const ANSWER = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n';
const IDLE = { open() {}, data() {}, drain() {}, end() {}, close() {} };
/* One read of uSockets is up to this long */
const READ = 512 * 1024;

let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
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

/* Waits for what has to become true; what checks it then says when it did not */
async function until(condition) {
    for (let i = 0; i < 500 && !condition(); i++) {
        await sleep(10);
    }
}

/* Bytes that tell their place */
function pattern(length) {
    const data = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
        data[i] = (i * 31 + (i >> 8) * 7 + (i >> 16)) & 255;
    }
    return data;
}

/* An echo that gives back what comes as fast as the client takes it, and ends when the client has */
function echo(log) {
    const left = [];
    let ended = false;
    const flush = (socket) => {
        while (left.length) {
            const taken = socket.write(left);
            let rest = taken;
            while (left.length && rest >= left[0].byteLength) {
                rest -= left.shift().byteLength;
            }
            if (left.length) {
                left[0] = left[0].slice(rest);
                socket.pause();
                return;
            }
        }
        if (!ended) {
            socket.resume();
        } else if (socket.end()) {
            log.push('sent');
        }
    };
    return {
        open(socket, head) {
            log.push('open ' + Buffer.from(head).toString());
            check('what open gives back of a short write', socket.write(ANSWER), ANSWER.length);
            if (head.byteLength) {
                left.push(head);
                flush(socket);
            }
        },
        data(socket, data) {
            left.push(data);
            flush(socket);
        },
        drain: flush,
        end(socket) {
            log.push('end');
            ended = true;
            flush(socket);
        },
        close(socket, failed) {
            log.push('close ' + failed);
            check('a closed raw socket throws', thrownBy(() => socket.write('x')), 'Error: Invalid access of closed uWS.RawSocket.');
        }
    };
}

const appOf = (secure) => secure ? uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT }) : uWS.App();
const portOf = (app) => new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));

function connectTo(port, secure) {
    const options = { port, host: '127.0.0.1', rejectUnauthorized: false, allowHalfOpen: true };
    return secure ? tls.connect(options) : net.connect(options);
}

/* A TLS client that sends what it is given as one write of TCP */
async function writeAtOnce(port, data) {
    const wire = net.connect(port, '127.0.0.1');
    let held;
    const between = new Duplex({
        read() {},
        write(chunk, encoding, callback) {
            held ? held.push(chunk) : wire.write(chunk);
            callback();
        }
    });
    wire.on('data', (chunk) => between.push(chunk));
    const client = tls.connect({ socket: between, rejectUnauthorized: false });
    await once(client, 'secureConnect');
    held = [];
    client.on('close', () => wire.destroy());
    await new Promise((resolve) => client.write(data, resolve));
    wire.write(Buffer.concat(held));
    held = undefined;
    return client;
}

/* What a client receives until its count or the end */
const receive = (client, length) => new Promise((resolve) => {
    const chunks = [];
    let received = 0;
    const done = () => {
        client.off('data', take);
        client.off('end', done);
        resolve(Buffer.concat(chunks));
    };
    const take = (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        if (received >= length) {
            done();
        }
    };
    client.on('data', take);
    client.on('end', done);
    client.on('error', done);
});

async function run(secure) {
    const name = secure ? 'TLS' : 'TCP';
    const app = appOf(secure);
    let behavior;
    let requests = 0;
    let pauses = false;
    app.any('/*', (res) => {
        requests++;
        res.end('plain');
    }, (res, req) => {
        req.getUrl();
        if (pauses) {
            res.pause();
        }
        res.upgradeRaw(behavior);
    });
    /* A response that is upgraded after its handler returned, a file, and what is refused */
    app.get('/late/:way', (res, req) => {
        const upgrade = () => res.upgradeRaw(behavior);
        const way = req.getParameter(0);
        res.onAborted(() => {});
        if (way === 'paused') {
            res.pause();
        }
        setTimeout(() => way === 'corked' ? res.cork(upgrade) : upgrade(), 50);
    });
    let asked = false;
    app.get('/never', (res) => {
        asked = true;
        res.onAborted(() => {});
    });
    const file = path.join(os.tmpdir(), `uws-raw-${process.pid}`);
    const content = pattern(3000000);
    app.get('/file', (res) => {
        if (!res.respondWithFile('200 OK', undefined, file, 0, content.length, false, () => {})) {
            res.end(content);
        }
    });
    let onClosed = () => {};
    app.filter((res, count) => {
        if (count < 0) {
            onClosed(res);
        }
    });
    let refused;
    app.get('/refused', (res) => {
        refused = [
            thrownBy(() => res.upgradeRaw()),
            thrownBy(() => res.upgradeRaw({ ...IDLE, end: 5 })),
            thrownBy(() => res.upgradeRaw({ ...IDLE, get close() { throw new RangeError('mine'); } }))
        ];
        res.writeStatus('200 OK');
        refused.push(thrownBy(() => res.upgradeRaw(IDLE)));
        res.end('still a response');
        refused.push(thrownBy(() => res.upgradeRaw(IDLE)).slice(0, 46));
    });
    /* req.onData() and an upgrade in one handler: the upgrade takes the body, one that was refused leaves it */
    let taken;
    app.post('/taken', (res, req) => {
        res.upgradeRaw(behavior);
        let parts = 0;
        const body = req.onData(() => parts++);
        taken = () => [parts, body.pause() === body].join();
    });
    app.post('/kept', (res, req) => {
        res.onAborted(() => {});
        res.writeStatus('200 OK');
        const refusal = thrownBy(() => res.upgradeRaw(IDLE)).slice(0, 5);
        let length = 0;
        req.onData((chunk, isLast) => {
            length += chunk.byteLength;
            if (isLast) {
                res.end(`${refusal} ${length}`);
            }
        });
    });

    const port = await portOf(app);
    const connect = () => connectTo(port, secure);

    for (const [what, head] of [
        ['a request without an upgrade', 'GET /echo HTTP/1.1\r\nHost: localhost\r\n\r\n'],
        ['an Upgrade header alone', 'GET /echo HTTP/1.1\r\nHost: localhost\r\nUpgrade: echo\r\n\r\n'],
        ['a Connection header alone', 'GET /echo HTTP/1.1\r\nHost: localhost\r\nConnection: upgrade\r\n\r\n'],
        ['an empty Upgrade header', 'GET /echo HTTP/1.1\r\nHost: localhost\r\nConnection: upgrade\r\nUpgrade:\r\n\r\n'],
        ['a Connection header that has the word only inside another', 'GET /echo HTTP/1.1\r\nHost: localhost\r\nConnection: upgradex, keep-alive\r\nUpgrade: echo\r\n\r\n']
    ]) {
        const client = connect();
        client.write(head);
        const answer = await receive(client, 1);
        check(`${name}: ${what} goes to the handler`, answer.toString().split('\r\n\r\n')[1], 'plain');
        client.destroy();
    }
    check(`${name}: requests`, requests, 5);

    {
        const log = [];
        behavior = echo(log);
        const client = connect();
        client.write(HEAD + 'early');
        check(`${name}: what is behind the request is the head`, (await receive(client, ANSWER.length + 5)).toString(), ANSWER + 'early');
        client.write('GET / HTTP/1.1\r\n\r\n');
        check(`${name}: what comes later is data`, (await receive(client, 18)).toString(), 'GET / HTTP/1.1\r\n\r\n');
        const sent = pattern(3000000);
        client.end(sent);
        check(`${name}: everything comes back, also behind the end of the client`, sent.equals(await receive(client, Infinity)), true);
        await until(() => log.includes('sent'));
        check(`${name}: the events of a connection`, log.join(), 'open early,end,close false,sent');
    }

    {
        /* A client that reads late: write takes what there is room for, drain follows */
        const payload = pattern(20000000);
        let drains = 0;
        let offset = 0;
        const send = (socket) => {
            offset += socket.write(payload.subarray(offset));
            if (offset === payload.length) {
                socket.end() && socket.end();
            }
        };
        behavior = { ...IDLE, open: send, drain(socket) { drains++; send(socket); } };
        const client = connect();
        client.write(HEAD);
        await sleep(200);
        check(`${name}: a write that the client does not read is not taken whole`, offset < payload.length, true);
        check(`${name}: the rest arrives`, payload.equals(await receive(client, Infinity)), true);
        check(`${name}: after drains`, drains > 0, true);
        client.end();
    }

    {
        /* What was not taken may also be given up: what is written next follows what was taken */
        let taken;
        let raw;
        behavior = { ...IDLE, open(socket) { raw = socket; taken = socket.write(Buffer.alloc(20000000, 'a')); }, drain(socket) { socket.write('b'); socket.end(); } };
        const client = connect();
        client.write(HEAD);
        await until(() => raw);
        const received = (await receive(client, Infinity)).toString();
        check(`${name}: a write goes on behind one that was not taken whole`, received.length === taken + 1 && received.indexOf('b') === taken, true);
        client.end();
    }

    {
        /* pause holds the client back, and does not stop what is written */
        let received = 0;
        let raw;
        let head;
        behavior = { ...IDLE, open(socket, data) { raw = socket.pause(); head = data.byteLength; }, data(socket, data) { received += data.byteLength; } };
        const client = connect();
        client.write(HEAD);
        client.write(pattern(30000000));
        await sleep(200);
        const held = client.writableLength;
        check(`${name}: a paused socket gives nothing`, received, 0);
        check(`${name}: and its client is held back`, held > 0, true);
        raw.write('still here');
        check(`${name}: while writing goes on`, (await receive(client, 10)).toString(), 'still here');
        await sleep(50);
        check(`${name}: also after a write`, received, 0);
        raw.resume();
        client.end();
        await until(() => head + received === 30000000);
        check(`${name}: everything comes once it is resumed`, head + received, 30000000);
        raw.close();
    }

    {
        /* A request with much behind it, on a connection that has sent much already: uSockets reads it with what follows,
         * as much as one read can be. The client is paused in the middle: the rest of the read that is being handled comes
         * still, but not the next */
        const sent = pattern(30000000);
        const received = [];
        let length = 0;
        let paused = 0;
        const keep = (socket, data) => {
            received.push(Buffer.from(data));
            length += data.byteLength;
            if (!paused && length > 10000000) {
                paused = length;
                socket.pause();
            }
        };
        let raw;
        behavior = { ...IDLE, open(socket, head) { raw = socket; keep(socket, head); }, data: keep };
        const client = connect();
        client.write(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${sent.length}\r\n\r\n`);
        client.write(sent);
        await receive(client, 1);
        client.write(Buffer.concat([Buffer.from(HEAD), sent]));
        await until(() => paused);
        await sleep(200);
        check(`${name}: a pause while much comes lets no other read through`, length - paused <= READ, true);
        raw?.resume();
        await until(() => length === sent.length);
        check(`${name}: what comes with and behind the request comes whole and in order`, sent.equals(Buffer.concat(received)), true);
        raw?.close();
        client.destroy();
    }

    for (let length = 2000000; secure && length < 3000000; length += 130000) {
        /* A long read of TLS is handled in two parts, and the first may have the request in it. Where a read ends is up to
         * the system: behind bodies of different lengths it is in the middle of what follows the request in some */
        const sent = pattern(1000000);
        const received = [];
        const keep = (socket, data) => received.push(Buffer.from(data));
        behavior = { ...IDLE, open: keep, data: keep };
        const body = `POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\n\r\n`;
        const client = await writeAtOnce(port, Buffer.concat([Buffer.from(body), Buffer.alloc(length), Buffer.from(HEAD), sent]));
        await until(() => Buffer.concat(received).length === sent.length);
        check(`${name}: a request in the middle of a read, behind ${length} bytes`, sent.equals(Buffer.concat(received)), true);
        client.destroy();
    }

    {
        /* A client that has ended and does not read: what waits for it does not have the loop turn */
        let raw;
        let ended = false;
        behavior = { ...IDLE, open(socket) { raw = socket; }, end(socket) { ended = true; socket.write(Buffer.alloc(20000000)); socket.write('more'); } };
        const client = connect();
        client.on('error', () => {});
        client.write(HEAD);
        await until(() => raw);
        client.end();
        await until(() => ended);
        await sleep(50);
        const before = process.cpuUsage();
        await sleep(200);
        const { user, system } = process.cpuUsage(before);
        check(`${name}: a client that has ended and does not read costs nothing`, user + system < 100000, true);
        raw.close();
        client.destroy();
    }

    {
        /* Addresses, options, and a close of ours */
        const log = [];
        let raw;
        behavior = { ...IDLE, open(socket) { raw = socket; }, close(socket, failed) { log.push(failed); } };
        const client = connect();
        client.write(HEAD);
        await until(() => raw);
        check(`${name}: the remote address`, Buffer.from(raw.getRemoteAddressAsText()).toString(), '127.0.0.1');
        check(`${name}: the remote port`, raw.getRemotePort(), client.localPort);
        check(`${name}: the local address`, Buffer.from(raw.getLocalAddressAsText()).toString(), '127.0.0.1');
        check(`${name}: the local port`, raw.getLocalPort(), port);
        check(`${name}: setNoDelay gives the socket back`, raw.setNoDelay(true) === raw, true);
        check(`${name}: setKeepAlive gives the socket back`, raw.setKeepAlive(true, 60) === raw, true);
        check(`${name}: a method on another object`, thrownBy(() => raw.write.call({}, 'x')), 'TypeError: Illegal invocation');
        check(`${name}: a write of nothing`, raw.write(''), 0);
        check(`${name}: a write of several`, raw.write(['a', Buffer.from('bc'), new Uint8Array([100])]), 4);
        check(`${name}: a write of what is no data`, thrownBy(() => raw.write({})).slice(0, 10), thrownBy(() => raw.write([{}])).slice(0, 10));
        const closing = Object.defineProperty(['e', '', 'g'], 1, { get() { raw.close(); return 'f'; } });
        check(`${name}: a write of an array that closes the socket`, thrownBy(() => raw.write(closing)), 'Error: Invalid access of closed uWS.RawSocket.');
        check(`${name}: they arrive, then the end`, (await receive(client, Infinity)).toString(), 'abcde');
        check(`${name}: a close of ours is no failure`, log.join(), 'false');
        client.destroy();
    }

    {
        /* A client that resets the connection */
        const log = [];
        let raw;
        behavior = { ...IDLE, open(socket) { raw = socket; }, close(socket, failed) { log.push(failed); } };
        const client = net.connect(port, '127.0.0.1');
        client.on('error', () => {});
        if (secure) {
            const over = tls.connect({ socket: client, rejectUnauthorized: false });
            over.on('error', () => {});
            over.write(HEAD);
        } else {
            client.write(HEAD);
        }
        await until(() => raw);
        client.resetAndDestroy();
        await until(() => log.length);
        check(`${name}: a reset is a failure`, log.join(), 'true');
    }

    for (const [what, last, expected] of [
        ['a write to a client that is gone', (socket) => socket.write('b'), 'end,close true'],
        ['an end to a client that is gone', (socket) => socket.end(), 'end,close false']
    ]) {
        /* Whether Windows tells before the next write is not known */
        if (process.platform === 'win32') {
            break;
        }
        /* A client that closed all of the connection: what is sent behind its end is answered with a reset */
        const log = [];
        let raw;
        behavior = { ...IDLE, open(socket) { raw = socket; }, end() { log.push('end'); }, close(socket, failed) { log.push('close ' + failed); } };
        const client = connect();
        client.write(HEAD);
        await until(() => raw);
        client.destroy();
        await until(() => log.length);
        raw.write('a');
        await sleep(100);
        last(raw);
        await until(() => log.length > 1);
        check(`${name}: ${what}`, log.join(), expected);
    }

    {
        /* CONNECT to a host goes to connect() only: what any() answers would say that the tunnel is open */
        const REQUEST = 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n';
        const served = requests;
        const refused = connect();
        refused.write(REQUEST);
        check(`${name}: CONNECT without a route for it`, (await receive(refused, Infinity)).toString(), 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        check(`${name}: any() did not get it`, requests, served);
        refused.destroy();

        let target;
        app.connect('/*', (res, req) => {
            target = [req.getMethod(), req.getUrl(), req.getFullUrl(), req.getQuery()].join(' ');
            res.upgradeRaw(behavior);
        });
        const log = [];
        behavior = echo(log);
        const client = connect();
        client.write(REQUEST + 'hello');
        check(`${name}: a tunnel gives the bytes behind the request`, (await receive(client, ANSWER.length + 5)).toString(), ANSWER + 'hello');
        check(`${name}: the target of CONNECT`, target, 'connect / example.com:443 ');
        client.end(REQUEST);
        check(`${name}: and those that follow`, (await receive(client, Infinity)).toString(), REQUEST);
        check(`${name}: the events of a tunnel`, log.join(), 'open hello,end,close false,sent');
    }

    for (const way of ['alone', 'corked', 'paused']) {
        /* Upgraded after the handler returned, with what came behind the request in the meantime */
        const log = [];
        behavior = echo(log);
        const client = connect();
        client.write(`GET /late/${way} HTTP/1.1\r\nHost: localhost\r\n\r\nGET / HTTP/1.1\r\nHost: localhost\r\n\r\n`);
        const expected = ANSWER + 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n';
        check(`${name}: an upgrade after the handler returned, ${way}`, (await receive(client, expected.length)).toString(), expected);
        client.write('more');
        check(`${name}: and what comes then, ${way}`, (await receive(client, 4)).toString(), 'more');
        client.end();
        await once(client, 'close');
        check(`${name}: its events, ${way}`, log.join(), 'open GET / HTTP/1.1\r\nHost: localhost\r\n\r\n,end,close false,sent');
    }

    {
        /* A pause is one of the request, and over with it */
        pauses = true;
        behavior = echo([]);
        const client = connect();
        client.write(HEAD);
        await receive(client, ANSWER.length);
        client.write('read');
        check(`${name}: a request that was paused is a socket that is not`, (await receive(client, 4)).toString(), 'read');
        pauses = false;
        client.end();
        await once(client, 'close');
    }

    {
        /* More behind the request than uWS holds for a later one: it read no further until the upgrade */
        const sent = pattern(1000000);
        behavior = echo([]);
        const client = connect();
        client.write(Buffer.concat([Buffer.from('GET /late/alone HTTP/1.1\r\nHost: localhost\r\n\r\n'), sent]));
        const received = await receive(client, ANSWER.length + sent.length);
        check(`${name}: much behind a request that is upgraded late`, received.subarray(ANSWER.length).equals(sent), true);
        client.end();
        await once(client, 'close');
    }

    for (const [what, pipelined] of [['behind a file', false], ['asked for while a file is sent', true]]) {
        /* The connection has sent a file before */
        fs.writeFileSync(file, content);
        behavior = echo([]);
        const client = connect();
        const get = 'GET /file HTTP/1.1\r\nHost: localhost\r\n\r\n';
        let answer;
        client.write(pipelined ? get + HEAD + 'early' : get);
        if (pipelined) {
            answer = await receive(client, content.length + ANSWER.length + 5);
            answer = Buffer.concat([answer, await Promise.race([receive(client, 1), sleep(100).then(() => Buffer.alloc(0))])]);
        } else {
            answer = await receive(client, content.length);
            await sleep(50);
            client.write(HEAD + 'early');
            answer = Buffer.concat([answer, await receive(client, ANSWER.length + 5)]);
        }
        const begin = answer.indexOf('\r\n\r\n') + 4;
        check(`${name}: an upgrade ${what}`, answer.subarray(begin, begin + content.length).equals(content)
            && answer.subarray(begin + content.length).toString() === ANSWER + 'early', true);
        client.write('and on');
        check(`${name}: an upgrade ${what}, what comes then`, (await receive(client, 6)).toString(), 'and on');
        client.end();
        await once(client, 'close');
        fs.unlinkSync(file);
    }

    {
        /* The functions for the HTTP connections of the app neither count raw sockets nor close them */
        behavior = echo([]);
        const client = connect();
        client.write(HEAD);
        await receive(client, ANSWER.length);
        const http = connect();
        http.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
        await receive(http, 1);
        check(`${name}: raw sockets are not among the connections of the app`, app.getConnections(), 1);
        check(`${name}: nor closed with them`, [app.closeIdleConnections(), app.closeAllConnections()].join(), '0,0');
        client.write('there');
        check(`${name}: and go on`, (await receive(client, 5)).toString(), 'there');
        client.end();
        await once(client, 'close');
        http.destroy();
    }

    {
        /* Where the connection is gone already, as filter is told, there is nothing to take */
        let thrown;
        onClosed = (res) => thrown = thrownBy(() => res.upgradeRaw(IDLE));
        const client = connect();
        client.write('GET /never HTTP/1.1\r\nHost: localhost\r\n\r\n');
        await until(() => asked);
        client.destroy();
        await until(() => thrown);
        check(`${name}: an upgrade of a connection that just closed`, thrown, 'Error: uWS.HttpResponse.upgradeRaw must be called before anything of a response is written, while its connection is open.');
        onClosed = () => {};
    }

    {
        const client = connect();
        client.write('GET /refused HTTP/1.1\r\nHost: localhost\r\n\r\n');
        check(`${name}: a refused upgrade leaves the response as it was`, (await receive(client, 1)).toString().split('\r\n\r\n')[1], 'still a response');
        check(`${name}: what is refused`, refused.join('\n'), [
            'TypeError: uWS.HttpResponse.upgradeRaw: the behavior must have the handler open.',
            'TypeError: uWS.HttpResponse.upgradeRaw: the behavior must have the handler end.',
            'RangeError: mine',
            'Error: uWS.HttpResponse.upgradeRaw must be called before anything of a response is written, while its connection is open.',
            'Error: uWS.HttpResponse must not be accessed af'
        ].join('\n').slice(0, -1));
        client.destroy();
    }

    {
        /* The body of a request that was upgraded is the raw socket's: req.onData() has no response to get it from */
        behavior = echo([]);
        const client = connect();
        client.write('POST /taken HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nearly');
        check(`${name}: the body of a request that is upgraded goes to open`, (await receive(client, ANSWER.length + 5)).toString(), ANSWER + 'early');
        check(`${name}: req.onData() behind the upgrade gets none of it`, taken(), '0,true');
        client.write('later');
        check(`${name}: and what it returned does not pause the raw socket`, (await Promise.race([receive(client, 5), sleep(2000).then(() => 'nothing')])).toString(), 'later');
        client.end();
        await once(client, 'close');
    }

    {
        const client = connect();
        client.write('POST /kept HTTP/1.1\r\nHost: localhost\r\nContent-Length: 70000\r\n\r\n');
        client.write(pattern(70000));
        check(`${name}: req.onData() behind an upgrade that was refused gets the body`, (await receive(client, 1)).toString().split('\r\n\r\n')[1], 'Error 70000');
        client.destroy();
    }

    {
        /* app.close() ends HTTP and leaves raw sockets alone */
        const log = [];
        behavior = echo(log);
        const client = connect();
        client.write(HEAD);
        await receive(client, ANSWER.length);
        app.close();
        client.write('after');
        check(`${name}: a raw socket outlives app.close()`, (await receive(client, 5)).toString(), 'after');
        client.end();
        await once(client, 'close');
    }

    for (const how of ['by process.exit()', 'by terminate()']) {
        /* But not its thread: a handle that is open then would end the process */
        const thread = new Worker(__filename, { workerData: { secure } });
        const [threadPort] = await once(thread, 'message');
        const clients = [connectTo(threadPort, secure), connectTo(threadPort, secure)];
        for (const client of clients) {
            client.on('error', () => {});
            client.write(HEAD);
            await receive(client, ANSWER.length);
        }
        const gone = Promise.all([once(thread, 'exit'), ...clients.map((client) => once(client, 'close'))]);
        for (const client of clients) {
            client.allowHalfOpen = false;
            client.resume();
        }
        how === 'by terminate()' ? thread.terminate() : thread.postMessage('exit');
        let closed = false;
        gone.then(() => closed = true);
        await until(() => closed);
        check(`${name}: a thread that ends ${how} closes its raw sockets`, closed, true);
    }
}

/* What the thread above does: a paused socket, and one that has more to write than its client takes */
async function runThread(secure) {
    const app = appOf(secure);
    let raw;
    app.any('/*', (res) => res.end('plain'), (res) => res.upgradeRaw({ ...IDLE, open(socket) {
        socket.write(ANSWER);
        raw ? socket.write(Buffer.alloc(20000000)) : raw = socket.pause();
    } }));
    parentPort.once('message', () => process.exit(0));
    parentPort.postMessage(await portOf(app));
}

if (!isMainThread) {
    runThread(workerData.secure);
    return;
}

setTimeout(() => {
    console.error('Test failed: raw.js did not finish');
    process.exit(1);
}, 60000).unref();

run(false).then(() => run(true)).then(() => {
    if (failures) {
        console.error(`${failures} raw socket tests failed`);
        process.exit(1);
    }
    console.log('All raw socket tests passed');
});
