/* An event stream with a timer; the client goes away: the events and flags the handler sees */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/stream', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const timer = setInterval(() => res.write('data: tick\n\n'), 10);
        res.write('data: hello\n\n');
        req.on('close', () => {
            clearInterval(timer);
            t.record('req close', { aborted: req.aborted, destroyed: req.destroyed, complete: req.complete });
        });
        res.on('close', () => {
            t.record('res close', { writableEnded: res.writableEnded, writableFinished: res.writableFinished, destroyed: res.destroyed });
            t.record('write after close returns', res.write('data: late\n\n'));
        });
        res.on('finish', () => t.record('res finish'));
        res.on('error', (err) => t.record('res error', err.code));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/stream' });
    await c.until('data: tick');
    c.abort();
    await t.waitFor('res close');
    await t.sleep(30);
};
