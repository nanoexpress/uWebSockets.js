/* A client that reads late holds back what is written to it, and a socket that is paused the client */
const express = require('express');
const crypto = require('crypto');
const { ANSWER, event, dial, digest, lettersOf } = require('../../lib/upgrade');

/* Bytes that tell their place, more than the system holds of a connection */
const DATA = Buffer.allocUnsafe(24 << 20);
for (let i = 0; i < DATA.length; i++) DATA[i] = (i * 31 + (i >> 8) * 7 + (i >> 16)) & 255;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* The next that comes of a paused stream */
const next = (stream) => new Promise((resolve) => {
    stream.once('data', (data) => {
        stream.pause();
        resolve(String(data));
    });
    stream.resume();
});

/* What comes of a stream, as its length and digest, at its end */
function digestOf(stream) {
    const hash = crypto.createHash('sha256');
    let length = 0;
    stream.on('data', (data) => {
        length += data.length;
        hash.update(data);
    });
    return { length: () => length, end: new Promise((resolve) => stream.on('end', () => resolve({ length, digest: lettersOf(hash) }))) };
}

module.exports = async (t) => {
    const server = await t.listen(express());
    /* a connection whose answer the client has read; it is paused from then on */
    const open = async () => {
        const given = event(server, 'upgrade');
        const client = dial(t);
        client.write('GET / HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        const [, socket] = await given;
        socket.write(ANSWER);
        await next(client);
        return { client, socket };
    };
    t.record('sent', digest(DATA));

    {
        /* written until write() says no, and on at each 'drain' */
        const { client, socket } = await open();
        let sent = 0;
        let full = 0;
        const writeOn = () => {
            while (sent < DATA.length) {
                const chunk = DATA.subarray(sent, sent + 65536);
                sent += chunk.length;
                if (!socket.write(chunk)) {
                    full++;
                    socket.once('drain', writeOn);
                    return;
                }
            }
            socket.end(() => t.record('all written', { bytesWritten: socket.bytesWritten, writableLength: socket.writableLength }));
        };
        writeOn();
        await sleep(200);
        t.record('the client holds the server back', { some: sent > 0, all: sent === DATA.length, needDrain: socket.writableNeedDrain, buffered: socket.writableLength > 0 });
        const received = digestOf(client);
        client.resume();
        /* over TLS the end of one side is that of both */
        if (!t.tls) client.end();
        t.record('it all came', { ...(await received.end), full: full > 0 });
        client.end();
    }
    {
        /* and in one write */
        const { client, socket } = await open();
        let done = false;
        const answer = socket.write(DATA, () => {
            done = true;
        });
        await sleep(100);
        t.record('one large write', { answer, done, writableLength: socket.writableLength, bytesWritten: socket.bytesWritten });
        const received = digestOf(client);
        client.resume();
        socket.end();
        t.record('it came whole', await received.end);
        client.end();
    }
    {
        /* paused before anything was read; what is written in the meantime goes on */
        const { client, socket } = await open();
        socket.pause();
        const received = digestOf(socket);
        socket.pause();
        client.end(DATA);
        await sleep(200);
        t.record('the server holds the client back', { received: received.length(), held: client.writableLength > 0, paused: socket.isPaused() });
        socket.write('while paused');
        t.record('the other way', await next(client));
        socket.resume();
        t.record('read to the end', await received.end);
        socket.end();
    }
    {
        /* paused now and then, while the client sends as fast as it can: nothing comes then, and little is read ahead */
        const { client, socket } = await open();
        const received = digestOf(socket);
        let pauses = 0;
        let came = 0;
        let ahead = 0;
        socket.on('data', () => {
            const length = received.length();
            if (length < (pauses + 1) * (4 << 20)) return;
            pauses++;
            socket.pause();
            const { bytesRead } = socket;
            setTimeout(() => {
                came += received.length() - length;
                ahead = Math.max(ahead, socket.bytesRead - bytesRead);
                socket.resume();
            }, 50);
        });
        client.end(DATA);
        const whole = await received.end;
        t.record('paused on the way', { ...whole, pauses, came, ahead: ahead < 1 << 20 });
        socket.end();
    }
    {
        /* as ws writes: two pieces under cork() */
        const { client, socket } = await open();
        socket.cork();
        socket.write('head ');
        socket.write('body');
        t.record('corked', { corked: socket.writableCorked, length: socket.writableLength, bytesWritten: socket.bytesWritten });
        socket.uncork();
        t.record('uncorked', { corked: socket.writableCorked });
        t.record('in one', await next(client));
        socket.destroy();
    }
    {
        /* what was read is put back */
        const { client, socket } = await open();
        client.write('something');
        t.record('read', await next(socket));
        socket.unshift('put back');
        t.record('in the buffer', socket.readableLength);
        t.record('read again', await next(socket));
        socket.destroy();
    }
};
