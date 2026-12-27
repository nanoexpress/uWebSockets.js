/* The socket an 'upgrade' listener gets, as it is given and after it is closed */
const express = require('express');
const net = require('net');
const { Duplex } = require('stream');

const NAMES = ['readyState', 'connecting', 'pending', 'destroyed', 'closed', 'errored', 'allowHalfOpen', 'readable', 'writable', 'readableFlowing',
    'readableHighWaterMark', 'writableHighWaterMark', 'readableEncoding', 'readableEnded', 'readableLength', 'writableEnded', 'writableFinished',
    'writableNeedDrain', 'writableCorked', 'writableLength', 'bufferSize', 'timeout', 'encrypted', 'authorized', 'remoteAddress', 'remoteFamily',
    'localAddress', 'localFamily', 'bytesWritten'];
const METHODS = ['setTimeout', 'setNoDelay', 'setKeepAlive', 'ref', 'unref', 'pause', 'resume', 'cork', 'uncork', 'destroySoon', 'unshift', 'address', 'resetAndDestroy'];

module.exports = async (t) => {
    const server = await t.listen(express());
    const look = (socket) => Object.fromEntries(NAMES.map((name) => [name, socket[name]]));
    let socket;
    server.on('upgrade', (req, given) => {
        socket = given;
        t.record('given', look(socket));
        t.record('kind', {
            socket: socket instanceof net.Socket,
            duplex: socket instanceof Duplex,
            server: socket.server === server,
            paused: socket.isPaused(),
            remotePort: typeof socket.remotePort,
            localPort: socket.localPort === server.address().port,
            address: Object.keys(socket.address()),
            states: [typeof socket._readableState, typeof socket._writableState, socket._readableState.endEmitted, socket._writableState.length],
        });
        t.record('methods', METHODS.map((name) => typeof socket[name]));
        t.record('these return the socket', ['setNoDelay', 'setKeepAlive', 'ref', 'unref', 'pause', 'resume'].map((name) => socket[name]() === socket));
        t.record('so do these', [socket.setKeepAlive(true, 5000) === socket, socket.setNoDelay(false) === socket, socket.setTimeout(0) === socket]);
        t.record('request', {
            upgrade: req.upgrade, complete: req.complete, readable: req.readable, ended: req.readableEnded, aborted: req.aborted, destroyed: req.destroyed,
            socket: req.socket === socket, connection: req.connection === socket, kind: req instanceof require('http').IncomingMessage,
        });
        req.on('end', () => t.record('the request ends', req.readableEnded));
        req.resume();
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        t.record('written', { bytesWritten: socket.bytesWritten, writableLength: socket.writableLength });
        socket.on('close', () => t.record('after close', { ...look(socket), timeout: undefined, bufferSize: undefined }));
    });
    const c = t.connect();
    await c.send({ path: '/', headers: { Connection: 'Upgrade', Upgrade: 'x' } });
    await c.response();
    c.abort();
    await t.waitFor('after close');
};
