/* Promises from handlers and middleware: resolved, rejected, rejected with nothing, a thenable */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'test');
    app.use(async (req, res, next) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        req.stamp = 'async middleware ran';
        next();
    });
    app.get('/ok', async (req, res) => res.send(req.stamp));
    app.get('/reject', async () => { throw Object.assign(new Error('async fail'), { status: 409 }); });
    app.get('/reject-falsy', () => Promise.reject(null));
    app.get('/reject-undefined', () => Promise.reject());
    app.get('/returns-value', async () => 'ignored value');
    app.get('/returns-value', (req, res) => res.send('second handler'));
    app.get('/thenable', () => ({ then: (resolve, reject) => reject(new Error('thenable rejected')) }));
    app.use((err, req, res, next) => res.status(err && err.status || 500).json({ message: err && err.message, err: err === null ? 'null' : typeof err }));
    await t.listen(app);
    for (const path of ['/ok', '/reject', '/reject-falsy', '/reject-undefined', '/returns-value', '/thenable']) await t.request({ path, timeout: 1000 });
};
