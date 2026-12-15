'use strict';

/* What the scenarios of the server's 'upgrade' event share. Where the event never comes (under Bun) they are to fail
 * soon, so nothing here waits for long */

const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const WebSocket = require('ws');

const HEADERS = { Connection: 'Upgrade', Upgrade: 'x' };
const ANSWER = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n';
const EVENT_TIMEOUT_MS = 3000;

/* The arguments of the next event of that name */
function event(emitter, name) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no '${name}' event`)), EVENT_TIMEOUT_MS);
        emitter.once(name, (...args) => {
            clearTimeout(timer);
            resolve(args);
        });
    });
}

/* A connection of the scenario's own to its server, which stays open when the server ends its side */
function dial(t) {
    const options = { port: t.port, host: '127.0.0.1', allowHalfOpen: true, rejectUnauthorized: false };
    return t.tls ? tls.connect(options) : net.connect(options);
}

/* Where the WebSockets of the scenario's server are */
const urlOf = (t) => `${t.tls ? 'wss' : 'ws'}://127.0.0.1:${t.port}`;

/* A client of ws that keeps the messages that come until next() asks for them; once it is closed, and at once if it was
 * refused, next() says so. opened is true, or the error instead; closed the code and the reason */
function connect(url, { protocols = [], ...options } = {}) {
    const ws = new WebSocket(url, protocols, { ...options, rejectUnauthorized: false });
    const messages = [];
    const waiting = [];
    const come = (message) => {
        if (waiting.length) waiting.shift()(message);
        else messages.push(message);
    };
    ws.on('message', (data, binary) => come(describe(data, binary)));
    let gone = false;
    ws.next = () => new Promise((resolve) => {
        if (messages.length) resolve(messages.shift());
        else if (gone) resolve('(closed)');
        else waiting.push(resolve);
    });
    ws.opened = new Promise((resolve) => {
        ws.on('open', () => resolve(true));
        ws.on('error', (err) => resolve(err.code ?? err.message));
    });
    ws.closed = new Promise((resolve) => {
        ws.on('close', (code, reason) => {
            gone = true;
            for (const each of waiting.splice(0)) each('(closed)');
            resolve([code, String(reason)]);
        });
    });
    return ws;
}

/* A message as it is compared: text, or the length and digest of what is long or binary */
function describe(data, binary) {
    if (!binary && data.length <= 200) return String(data);
    return { binary, length: data.length, digest: digest(data) };
}

/* In letters: among the digits of a hexadecimal one the harness may find the port of a client */
const lettersOf = (hash) => hash.digest('hex').replace(/\d/g, (digit) => 'ghijklmnop'[digit]);
const digest = (data) => lettersOf(crypto.createHash('sha256').update(data));

/* length bytes that tell their place, printable ones */
function bytes(length) {
    const data = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) data[i] = 33 + ((i * 7 + (i >> 8) * 3 + (i >> 16)) % 90);
    return data;
}

module.exports = { HEADERS, ANSWER, event, dial, urlOf, connect, bytes, digest, lettersOf, WebSocketServer: WebSocket.WebSocketServer };
