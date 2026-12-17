/* uWS.connect(): connections the application opens itself, over TCP and a Unix domain socket. Run from this folder:
 * node connect.js, or bun connect.js */
const uWS = require('../dist/index.js');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const IDLE = { open() {}, data() {}, drain() {}, end() {}, close() {} };
const UNOPENED = 'Invalid access of uWS.RawSocket before its open handler is called.';

let failures = 0;

/* A connection that never ends would hold CI for hours */
setTimeout(() => {
    console.error('Test failed: connect.js did not finish in 120 s');
    process.exit(1);
}, 120000).unref();

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

const thrown = (f) => {
    try {
        f();
        return 'nothing';
    } catch (e) {
        return e.message;
    }
};

/* Connects, writes hello, ends at the first answer, and resolves with the events of the socket in order */
const talk = (options, then) => new Promise((resolve) => {
    const events = [];
    const socket = uWS.connect(options, {
        open(socket, head) {
            events.push(`open ${head.byteLength}`);
            socket.write('hello');
        },
        data(socket, data) {
            events.push(`data ${Buffer.from(data)}`);
            socket.end();
        },
        drain() {},
        end() {
            events.push('end');
        },
        close(socket, failed) {
            events.push(`close ${failed}`);
            resolve(events.join(', '));
        },
    });
    then?.(socket);
});

const echo = (connection) => connection.on('data', (data) => connection.write(`echo ${data}`)).on('error', () => {});

async function main() {
    const server = net.createServer(echo);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    let early;
    check('TCP, an answer, the end', await talk({ address: '127.0.0.1', port }, (socket) => {
        early = thrown(() => socket.write('early'));
    }), 'open 0, data echo hello, close false');
    check('a write before open throws', early, UNOPENED);
    check('closed while connecting', await talk({ address: '127.0.0.1', port }, (socket) => socket.close()), 'close false');

    /* What the server does when the first bytes come, and what the socket is told of it */
    const told = (onData, onOpen, onEvent = () => {}) => new Promise((resolve) => {
        const events = [];
        server.removeAllListeners('connection').on('connection', (connection) => connection.on('error', () => {}).once('data', (data) => onData(connection, data)));
        uWS.connect({ address: '127.0.0.1', port }, {
            open: onOpen,
            data(socket, data) {
                events.push(Buffer.from(data).toString());
                onEvent(socket, 'data');
            },
            drain(socket) {
                onEvent(socket, 'drain');
            },
            end(socket) {
                events.push('end');
                onEvent(socket, 'end');
            },
            close(socket, failed) {
                events.push(`close ${failed}`);
                events.push(thrown(() => socket.write('late')));
                resolve(events.join(', '));
            },
        });
    });
    const CLOSED = 'Invalid access of closed uWS.RawSocket.';
    check('a connection that is reset', await told((connection) => connection.resetAndDestroy(), (socket) => socket.write('a')), `close true, ${CLOSED}`);
    check('the server ends first', await told((connection) => connection.end('bye'), (socket) => socket.write('a'), (socket, event) => {
        if (event === 'end') socket.end();
    }), `bye, end, close false, ${CLOSED}`);
    check('several pieces in one write', await told((connection, data) => connection.end(data), (socket) => {
        check('how much of them was taken', socket.write(['a', new Uint8Array([98]), new Uint8Array([99]).buffer]), 3);
    }, (socket, event) => event === 'end' && socket.end()), `abc, end, close false, ${CLOSED}`);
    let held;
    check('pause and resume', await told((connection, data) => connection.write(data), (socket) => {
        check('the methods that return the socket', socket.pause() === socket && socket.resume() === socket && socket.setNoDelay(true) === socket && socket.setKeepAlive(true, 10) === socket, true);
        check('the address of the server', [Buffer.from(socket.getRemoteAddressAsText()).toString(), socket.getRemotePort()].join(), `127.0.0.1,${port}`);
        check('the own address', [Buffer.from(socket.getLocalAddressAsText()).toString(), socket.getLocalPort() > 0].join(), '127.0.0.1,true');
        socket.pause();
        socket.write('a');
        held = true;
        setTimeout(() => {
            held = false;
            socket.resume();
        }, 100);
    }, (socket, event) => {
        if (event !== 'data') return;
        check('nothing is read while paused', held, false);
        socket.close();
    }), `a, close false, ${CLOSED}`);
    const big = new Uint8Array(2e7).fill(97);
    let sent = 0, received = 0;
    const push = (socket) => {
        if (sent < big.length) sent += socket.write(big.subarray(sent));
    };
    await told((connection, data) => {
        received = data.length;
        connection.on('data', (data) => {
            received += data.length;
            if (received === big.length) connection.end();
        });
    }, push, (socket, event) => {
        if (event === 'drain') push(socket);
        if (event === 'end') socket.end();
    });
    check('20 MB, the rest of each write from drain', received, big.length);
    server.removeAllListeners('connection').on('connection', echo);

    await new Promise((resolve) => server.close(resolve));
    check('a port nobody listens on', await talk({ address: '127.0.0.1', port }), 'close true');

    if (process.platform !== 'win32') {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-connect-'));
        const file = path.join(directory, 'socket');
        check('a path that is not there', await talk({ path: file }), 'close true');
        const local = net.createServer(echo);
        await new Promise((resolve) => local.listen(file, resolve));
        check('a Unix domain socket', await talk({ path: file }), 'open 0, data echo hello, close false');
        await new Promise((resolve) => local.close(resolve));
        fs.rmSync(directory, { recursive: true });
    }

    for (const options of [null, {}, { address: 'localhost', port: 5 }, { address: '1.2.3.4', port: 0 }, { path: 'x'.repeat(200) }, { path: 'a\0b' }]) {
        check(`connect(${JSON.stringify(options)?.slice(0, 40)}) throws`, thrown(() => uWS.connect(options, IDLE)) !== 'nothing', true);
    }
    check('connect() without handlers throws', thrown(() => uWS.connect({ address: '127.0.0.1', port: 1 }, {})) !== 'nothing', true);

    if (failures) {
        console.error(`${failures} tests failed`);
        process.exit(1);
    }
    console.log('All tests passed');
}

main();
