/* Ending a connection from a handler: res.destroy, req.destroy, destroy with an error, socket.end, socket.destroy after a write */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/res-destroy', (req, res) => {
        res.on('close', () => t.record('res-destroy close', { destroyed: res.destroyed, writableEnded: res.writableEnded }));
        res.destroy();
    });
    app.get('/req-destroy', (req, res) => {
        req.on('close', () => t.record('req-destroy close', { destroyed: req.destroyed }));
        req.destroy();
    });
    app.get('/destroy-error', (req, res) => {
        res.on('error', (err) => t.record('res error event', err.message));
        req.socket.on('error', (err) => t.record('socket error event', err.message));
        res.destroy(new Error('destroyed on purpose'));
    });
    app.get('/socket-end', (req, res) => res.socket.end());
    app.get('/socket-destroy-after-write', (req, res) => {
        res.write('partial');
        setTimeout(() => res.socket.destroy(), 20);
    });
    await t.listen(app);
    for (const path of ['/res-destroy', '/req-destroy', '/destroy-error', '/socket-end', '/socket-destroy-after-write']) {
        await t.request({ path, timeout: 1000 });
        await t.sleep(20);
    }
};
