/* req.readable, complete, readableEnded, closed and destroyed before, while and after the body is read */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const flags = (req) => ({ readable: req.readable, complete: req.complete, readableEnded: req.readableEnded, closed: req.closed, destroyed: req.destroyed });
    app.get('/get', (req, res) => {
        t.record('GET in the handler', flags(req));
        setTimeout(() => {
            t.record('GET a moment later', flags(req));
            res.send('ok');
        }, 20);
    });
    app.post('/post', (req, res) => {
        t.record('POST in the handler', flags(req));
        req.on('end', () => {
            t.record('POST at end', flags(req));
            res.send('ok');
        });
        req.resume();
    });
    app.post('/unread', (req, res) => {
        setTimeout(() => {
            t.record('POST unread a moment later', flags(req));
            res.send('ok');
        }, 20);
    });
    await t.listen(app);
    await t.request({ path: '/get' });
    await t.request({ method: 'POST', path: '/post', body: 'abc' });
    await t.request({ method: 'POST', path: '/unread', body: 'abc' });
};
