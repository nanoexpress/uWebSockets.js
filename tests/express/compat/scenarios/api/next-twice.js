/* Handlers that call next twice, call next after answering, or answer twice */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/next-twice', (req, res, next) => {
        next();
        next();
        t.record('second next returned');
    });
    app.get('/next-twice', (req, res) => {
        t.record('next handler runs, headersSent', res.headersSent);
        if (!res.headersSent) res.send('once');
    });
    app.get('/next-after-send', (req, res, next) => {
        res.send('sent');
        next();
    });
    app.get('/send-twice', (req, res) => {
        res.send('first');
        try {
            res.send('second');
            t.record('send twice', 'no error');
        } catch (err) {
            t.record('send twice', { code: err.code, message: err.message });
        }
    });
    await t.listen(app);
    for (const path of ['/next-twice', '/next-after-send', '/send-twice']) await t.request({ path });
};
