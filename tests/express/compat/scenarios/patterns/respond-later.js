/* Answers given after the handler returned: in a microtask, nextTick, setImmediate, a timer, in pieces, after the body */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/microtask', (req, res) => queueMicrotask(() => res.send('microtask')));
    app.get('/nexttick', (req, res) => process.nextTick(() => res.send('nextTick')));
    app.get('/immediate', (req, res) => setImmediate(() => res.send('immediate')));
    app.get('/timer', (req, res) => setTimeout(() => res.send('timer'), 10));
    app.get('/pieces-later', (req, res) => {
        res.write('a');
        setImmediate(() => {
            res.write('b');
            setTimeout(() => res.end('c'), 5);
        });
    });
    app.post('/after-body', (req, res) => {
        req.resume();
        req.on('end', () => setImmediate(() => res.status(201).json({ done: true })));
    });
    await t.listen(app);
    const c = t.connect();
    for (const path of ['/microtask', '/nexttick', '/immediate', '/timer', '/pieces-later']) {
        c.send({ path });
        await c.response();
    }
    c.send({ method: 'POST', path: '/after-body', body: ['part1', { delay: 10 }, 'part2'] });
    await c.response();
};
