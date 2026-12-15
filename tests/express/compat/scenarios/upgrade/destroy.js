/* The ends of an upgraded connection that are no end(): destroy(), an error, a reset, writes that come too late */
const express = require('express');
const { HEADERS, ANSWER, event } = require('../../lib/upgrade');

module.exports = async (t) => {
    const server = await t.listen(express());
    const code = (err) => (err ? err.code ?? err.message : err);
    /* run(socket, c, log) with a new connection, then its events */
    const connection = async (label, run, { inListener = false } = {}) => {
        const log = [];
        const c = t.connect();
        let closed;
        server.once('upgrade', (req, socket) => {
            socket.on('error', (err) => log.push(['error', code(err), err.syscall]));
            socket.on('close', (hadError) => log.push(['close', hadError]));
            closed = event(socket, 'close');
            socket.resume();
            if (inListener) run(socket, c, log);
            else {
                socket.write(ANSWER);
                setTimeout(run, 30, socket, c, log);
            }
        });
        const given = event(server, 'upgrade');
        await c.send({ path: '/', headers: HEADERS });
        await given;
        await closed;
        await t.sleep(20);
        t.record(label, log);
        await c.closed();
        t.record('the client received', c.received.length);
        c.abort();
    };
    const callback = (log, name) => (err) => log.push([name, code(err)]);

    await connection('destroy()', (socket, c, log) => {
        socket.destroy();
        log.push([socket.readyState, socket.destroyed, socket.write('late', callback(log, 'written late'))]);
    });
    await connection('destroy(err)', (socket) => socket.destroy(new Error('of the application')));
    await connection('destroySoon()', (socket, c, log) => {
        socket.write('before', callback(log, 'written'));
        socket.destroySoon();
    });
    await connection('write and destroy() in the listener', (socket, c, log) => {
        socket.write(Buffer.alloc(100000, 'a'), callback(log, 'written'));
        socket.destroy();
    }, { inListener: true });
    /* (over TLS in tests/express/upgrade-tls.js: there the client's socket cannot reset the connection) */
    if (!t.tls) {
        await connection('a reset', (socket, c) => c.socket.resetAndDestroy());
        await connection('a reset under a write', (socket, c, log) => {
            c.pause();
            socket.write(Buffer.alloc(30 << 20), callback(log, 'written'));
            socket.write('behind it', callback(log, 'written behind it'));
            setTimeout(() => c.socket.resetAndDestroy(), 30);
        });
    }
    await connection('destroy() under a write', (socket, c, log) => {
        c.pause();
        socket.write(Buffer.alloc(30 << 20), callback(log, 'written'));
        socket.write('behind it', callback(log, 'written behind it'));
        setTimeout(() => {
            socket.destroy();
            c.abort();
        }, 30);
    });
    await connection('writes to a client that is gone', async (socket, c) => {
        const ended = event(socket, 'end');
        c.abort();
        await ended;
        socket.write('answered with a reset');
        await t.sleep(30);
        socket.write('so this one fails');
    });
    await connection('end() to a client that is gone', async (socket, c, log) => {
        const ended = event(socket, 'end');
        c.abort();
        await ended;
        socket.write('answered with a reset');
        await t.sleep(30);
        socket.end(() => log.push('ended'));
    });
    await connection('what cannot be written', (socket, c, log) => {
        for (const value of [5, null, {}]) {
            try {
                socket.write(value);
            } catch (err) {
                log.push(code(err));
            }
        }
        socket.destroy();
    });
};
