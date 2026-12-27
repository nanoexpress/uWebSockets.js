/* An upgrade on a connection that sent files before: one that the package reads whole, and one the kernel sends */
const express = require('express');
const { ANSWER } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    t.file('files/small.txt', 'a small file');
    t.file('files/large.txt', Array.from({ length: 20000 }, (_, i) => `line ${i}\n`).join(''));
    app.use(express.static('files'));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket, head) => {
        t.record('upgrade', { url: req.url, head: String(head) });
        socket.on('data', (data) => socket.write(`echo:${data}`));
        socket.on('end', () => socket.end());
        socket.on('close', (hadError) => t.record('close', hadError));
        socket.write(ANSWER);
    });

    for (const files of [['/small.txt'], ['/large.txt'], ['/large.txt', '/missing.txt', '/small.txt', '/large.txt']]) {
        const client = t.connect();
        for (const path of files) {
            client.send({ path });
            await client.response();
        }
        client.write('GET /chat HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\nearly');
        await client.until(ANSWER);
        client.write('later');
        await client.until('echo:later');
        client.end();
        await client.closed();
    }
    await t.waitFor('close', { count: 3 });
};
