/* The events applications listen to on the server: connection (to track sockets), request, close */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    const server = await t.listen(app);
    server.on('connection', (socket) => t.record('connection event', { remoteAddress: socket.remoteAddress, destroy: typeof socket.destroy }));
    server.on('request', (req, res) => t.record('request event', { url: req.url, expressResponse: typeof res.send }));
    server.on('close', () => t.record('close event'));
    await t.request({ path: '/' });
    server.close();
    await t.waitFor('close event');
};
