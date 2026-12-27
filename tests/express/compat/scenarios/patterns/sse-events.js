/* Server-sent events: headers flushed first, then events one by one as the client receives them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let send;
    app.get('/events', (req, res) => {
        res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.flushHeaders();
        t.record('headersSent after flushHeaders', res.headersSent);
        res.write('retry: 1000\n\n');
        let id = 0;
        send = (data) => res.write(`id: ${++id}\ndata: ${data}\n\n`);
        req.on('close', () => t.record('req close'));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/events', headers: { Accept: 'text/event-stream' } });
    await c.until('retry: 1000');
    send('first');
    await c.until('data: first');
    send('second');
    await c.until('data: second');
    c.abort();
    await t.waitFor('req close');
};
