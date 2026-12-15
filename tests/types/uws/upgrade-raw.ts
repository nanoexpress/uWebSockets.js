/* upgradeRaw: the connection of a request taken out of HTTP, and the upgrade handler of any(). */
import { App } from 'uWebSockets.js';
import type { RawSocket, RawSocketBehavior } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const waiting = new Map<RawSocket, ArrayBuffer[]>();

function send(socket: RawSocket, data: ArrayBuffer) {
    const taken = socket.write(data);
    type Taken = Expect<Equal<typeof taken, number>>;
    if (taken < data.byteLength) waiting.get(socket)?.push(data.slice(taken));
}

const echo: RawSocketBehavior = {
    open(socket, head) {
        waiting.set(socket, []);
        socket.setNoDelay(true).setKeepAlive(true, 60);
        socket.write(['HTTP/1.1 101 Switching Protocols\r\n', new Uint8Array([13, 10])]);
        if (head.byteLength) send(socket, head);
    },
    data: send,
    drain(socket) {
        for (const data of waiting.get(socket)?.splice(0) ?? []) send(socket, data);
    },
    end(socket) {
        const sent: boolean = socket.end();
        if (!sent) socket.close();
    },
    close(socket, failed) {
        waiting.delete(socket);
        if (failed) console.error('lost', socket.name);
    },
};

App().any('/*', (res) => {
    res.end('not an upgrade');
}, (res, req) => {
    if (req.getHeader('upgrade') === 'echo') res.upgradeRaw(echo);
    else res.writeStatus('426 Upgrade Required').end();
});

App().get('/later', (res) => {
    let aborted = false;
    res.onAborted(() => {
        aborted = true;
    });
    setTimeout(() => {
        if (!aborted) res.upgradeRaw(echo);
    }, 10);
    // @ts-expect-error all handlers are required
    res.upgradeRaw({ data: echo.data });
});
