/* setTimeout() of an upgraded socket says that nothing came or went for so long, and closes nothing; those of the server
 * are over with the upgrade */
const express = require('express');
const { HEADERS, ANSWER, event } = require('../../lib/upgrade');

module.exports = async (t) => {
    const server = await t.listen(express());
    const open = async () => {
        const given = event(server, 'upgrade');
        const c = t.connect();
        await c.send({ path: '/', headers: HEADERS });
        const [, socket] = await given;
        socket.on('data', (data) => socket.write(data));
        socket.write(ANSWER);
        await c.response();
        return { c, socket };
    };

    {
        const { c, socket } = await open();
        let timeouts = 0;
        socket.on('timeout', () => timeouts++);
        t.record('set', { self: socket.setTimeout(250, () => t.record('timeout callback', timeouts)) === socket, timeout: socket.timeout });
        for (let i = 0; i < 4; i++) {
            await t.sleep(100);
            c.write('busy');
        }
        t.record('busy', timeouts);
        await t.waitFor('timeout callback');
        t.record('idle', { destroyed: socket.destroyed, timeouts });
        socket.setTimeout(0);
        await t.sleep(300);
        t.record('off', { timeout: socket.timeout, timeouts });
        socket.destroy();
        t.record('on a destroyed one', { self: socket.setTimeout(10) === socket, timeout: socket.timeout });
        c.abort();
    }
    {
        server.setTimeout(100, () => t.record("the server's timeout"));
        const { c, socket } = await open();
        socket.on('timeout', () => t.record("the socket's timeout"));
        t.record('from the server', socket.timeout);
        await t.waitFor("the socket's timeout");
        c.write('still open');
        await c.until('still open');
        server.setTimeout(0);
        socket.destroy();
        c.abort();
    }
    {
        server.keepAliveTimeout = server.headersTimeout = server.requestTimeout = 50;
        const { c, socket } = await open();
        await t.sleep(400);
        c.write('longer than any of them');
        await c.until('longer than any of them');
        socket.destroy();
        c.abort();
    }
};
