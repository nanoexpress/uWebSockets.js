'use strict';

/* A plain HTTP/1.1 server on node:net, for proxies to forward to. Its answers are exactly what the
 * scenario's handler returns, so they are the same on every engine; it hands the handler what it
 * received: { method, url, headers: [[name, value]], body } */

const net = require('net');

const HEAD_END = Buffer.from('\r\n\r\n');

function parseRequest(buf) {
    const headEnd = buf.indexOf(HEAD_END);
    if (headEnd === -1) return null;
    const lines = buf.toString('latin1', 0, headEnd).split('\r\n');
    const [method, url] = lines[0].split(' ');
    const headers = lines.slice(1).map((line) => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon), line.slice(colon + 1).trim()];
    });
    const field = (name) => (headers.find(([key]) => key.toLowerCase() === name) || [])[1];
    let at = headEnd + 4;
    let body;
    if (/chunked/i.test(field('transfer-encoding') || '')) {
        const parts = [];
        for (;;) {
            const lineEnd = buf.indexOf('\r\n', at);
            if (lineEnd === -1) return null;
            const size = parseInt(buf.toString('latin1', at, lineEnd), 16);
            at = lineEnd + 2;
            if (size === 0) {
                const end = buf.indexOf(HEAD_END, at - 2);
                if (end === -1) return null;
                at = end + 4;
                break;
            }
            if (buf.length < at + size + 2) return null;
            parts.push(buf.subarray(at, at + size));
            at += size + 2;
        }
        body = Buffer.concat(parts);
    } else {
        const length = Number(field('content-length') || 0);
        if (buf.length < at + length) return null;
        body = buf.subarray(at, at + length);
        at += length;
    }
    return { end: at, request: { method, url, headers, body: body.toString('utf8') } };
}

/* handler(request) returns { status, reason, headers: [[name, value]] or {}, body } or a promise of it */
function startUpstream(handler) {
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        let buf = Buffer.alloc(0);
        let busy = Promise.resolve();
        socket.on('data', (data) => {
            buf = Buffer.concat([buf, data]);
            for (let parsed = parseRequest(buf); parsed !== null; parsed = parseRequest(buf)) {
                buf = buf.subarray(parsed.end);
                const request = parsed.request;
                busy = busy.then(async () => {
                    const answer = (await handler(request)) || {};
                    const body = Buffer.from(answer.body ?? '');
                    const headers = Array.isArray(answer.headers) ? answer.headers : Object.entries(answer.headers || {});
                    let head = `HTTP/1.1 ${answer.status ?? 200} ${answer.reason ?? 'OK'}\r\n`;
                    for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
                    if (!headers.some(([name]) => /^(content-length|transfer-encoding)$/i.test(name))) head += `Content-Length: ${body.length}\r\n`;
                    if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from(head + '\r\n', 'latin1'), body]));
                });
            }
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({
                port: server.address().port,
                close() {
                    for (const socket of sockets) socket.destroy();
                    server.close();
                },
            });
        });
    });
}

module.exports = { startUpstream };
