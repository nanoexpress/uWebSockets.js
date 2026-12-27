/* 204, 304, 205 and HEAD: bodies and body headers dropped as HTTP says; 1xx sent on the way */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/204', (req, res) => res.status(204).send('ignored'));
    app.get('/304', (req, res) => res.status(304).set('ETag', '"x"').send('ignored'));
    app.get('/205', (req, res) => res.status(205).send('reset'));
    app.get('/204-headers', (req, res) => res.status(204).set({ 'Content-Type': 'text/plain', 'Content-Length': '5', 'Transfer-Encoding': 'chunked' }).end());
    app.get('/204-write', (req, res) => {
        res.statusCode = 204;
        t.record('write on 204 returns', res.write('x'));
        res.end();
    });
    app.get('/continue', (req, res) => {
        res.writeContinue();
        res.send('after continue');
    });
    app.get('/processing', (req, res) => {
        res.writeProcessing();
        res.send('after processing');
    });
    app.get('/hints', (req, res) => {
        res.writeEarlyHints({ link: ['</style.css>; rel=preload; as=style', '</app.js>; rel=preload; as=script'], 'x-hint': 'yes' });
        res.send('after hints');
    });
    await t.listen(app);
    for (const path of ['/204', '/304', '/205', '/204-headers', '/204-write', '/continue', '/processing', '/hints']) await t.request({ path });
};
