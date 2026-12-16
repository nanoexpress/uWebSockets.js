/* Uploads that are answered while they come, when nobody reads them on: the answer goes out all the same, and who reads
 * on after it gets the rest */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const answer = (res) => setTimeout(() => res.send('answered'), 10);
    /* its stream is there, and nobody reads it */
    app.post('/unread', (req, res) => {
        req.pause();
        answer(res);
    });
    const stopped = (pause, resume) => (req, res) => {
        let size = 0;
        req.on('data', (chunk) => {
            if (size === 0) {
                pause(req);
                answer(res);
            }
            size += chunk.length;
        });
        req.on('end', () => t.record(req.url, size));
        res.on('finish', () => setTimeout(() => resume(req), 10));
    };
    app.post('/stopped', stopped((req) => req.pause(), (req) => req.resume()));
    app.post('/socket', stopped((req) => req.socket.pause(), (req) => req.socket.resume()));
    await t.listen(app);
    for (const path of ['/unread', '/stopped', '/socket']) {
        const c = t.connect();
        c.send({ method: 'POST', path, body: [Buffer.alloc(250000), { delay: 40 }, Buffer.alloc(250000)] });
        await c.response();
        if (path !== '/unread') await t.waitFor(path, { timeout: 1000 });
    }
};
