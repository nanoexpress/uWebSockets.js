/* Each side of an upgraded connection ends on its own: what comes from the other still arrives. Over TLS the end of the
 * client is that of both */
const express = require('express');
const { ANSWER, event, dial } = require('../../lib/upgrade');

module.exports = async (t) => {
    const server = await t.listen(express());
    /* a client that stays open when the server ended, and both logs of what happened, recorded at the end */
    const open = async () => {
        const log = [];
        const given = event(server, 'upgrade');
        const client = dial(t);
        client.received = '';
        client.on('data', (data) => {
            client.received += data.toString('latin1');
        });
        client.write('GET / HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        const [, socket] = await given;
        for (const name of ['end', 'finish', 'close']) socket.on(name, (...args) => log.push([name, ...args]));
        socket.on('data', (data) => log.push(String(data)));
        socket.write(ANSWER);
        await event(client, 'data');
        return { client, socket, log };
    };
    const state = (label, socket) => t.record(label, { readyState: socket.readyState, readable: socket.readable, writable: socket.writable, destroyed: socket.destroyed });

    {
        const { client, socket, log } = await open();
        client.end('last words');
        await event(socket, 'end');
        state('the client ended', socket);
        const gone = [event(client, 'close'), event(socket, 'close')];
        if (!t.tls) {
            socket.write('still here, ');
            await event(client, 'data');
            socket.end('bye');
        }
        await Promise.all(gone);
        t.record('client first', { log, received: client.received.slice(ANSWER.length) });
    }
    {
        const { client, socket, log } = await open();
        socket.end('bye');
        await event(client, 'end');
        state('the server ended', socket);
        client.write('late');
        await event(socket, 'data');
        const closed = event(socket, 'close');
        client.end();
        await closed;
        state('both ended', socket);
        t.record('server first', { log, received: client.received.slice(ANSWER.length) });
    }
    {
        /* more than the system holds of a connection, behind which both end */
        const { client, socket, log } = await open();
        const closed = event(socket, 'close');
        socket.end(Buffer.alloc(16 << 20, 'x'));
        client.end();
        await event(client, 'close');
        await closed;
        t.record('a large end', { log, received: client.received.length - ANSWER.length });
    }
};
