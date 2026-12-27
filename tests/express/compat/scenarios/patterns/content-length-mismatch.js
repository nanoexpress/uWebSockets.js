/* A Content-Length set by the application that the body does not match: shorter and longer */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/short', (req, res) => {
        res.setHeader('Content-Length', '10');
        res.end('abc');
    });
    app.get('/long', (req, res) => {
        res.setHeader('Content-Length', '2');
        res.on('error', (err) => t.record('long error event', err.code));
        try {
            res.end('abcdef');
        } catch (err) {
            t.record('long threw', err.code);
        }
    });
    app.get('/long-written', (req, res) => {
        res.setHeader('Content-Length', '3');
        res.write('ab');
        res.write('cd');
        res.end();
    });
    await t.listen(app);
    for (const path of ['/short', '/long', '/long-written']) await t.request({ path, timeout: 500 });
};
