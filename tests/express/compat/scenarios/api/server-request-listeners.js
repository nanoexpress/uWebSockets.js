/* The application is a listener of the server's 'request' event: what socket.io and engine.io do on attach (take the
 * listeners away, answer some requests, hand the rest to them), and what any listener before or after it sees */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('app'));
    const server = await t.listen(app);
    const listeners = (label) => t.record(label, {
        listeners: server.listeners('request').map((each) => (each === app ? 'app' : 'other')),
        raw: server.rawListeners('request').map((each) => (each === app ? 'app' : 'other')),
        count: server.listenerCount('request'),
        named: server.eventNames().includes('request'),
    });
    listeners('as it listens');
    await t.request({ path: '/' });

    /* engine.io */
    const taken = server.listeners('request').slice(0);
    server.removeAllListeners('request');
    listeners('taken out');
    const nobody = t.connect();
    await nobody.send({ path: '/' });
    await nobody.response({ timeout: 200 });
    await nobody.closed(50);
    nobody.abort();
    server.on('request', (req, res) => {
        if (req.url.startsWith('/io/')) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('engine');
        } else {
            for (const each of taken) each.call(server, req, res);
        }
    });
    listeners('replaced');
    await t.request({ path: '/io/poll' });
    await t.request({ path: '/' });
    await t.request({ path: '/nothing' });

    /* one that looks at each request in front of the application, and one behind it */
    server.removeAllListeners('request');
    server.on('request', app);
    server.prependListener('request', function (req, res) {
        t.record('before', { server: this === server, url: req.url, sent: res.headersSent });
        res.setHeader('X-Seen', 'yes');
    });
    server.on('request', (req, res) => t.record('behind', { url: req.url, sent: res.headersSent, ended: res.writableEnded }));
    server.once('request', () => t.record('once'));
    listeners('several');
    await t.request({ path: '/' });
    await t.request({ path: '/' });

    /* one that answers in front of the application, which then cannot */
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
        if (req.url === '/mine') res.setHeader('Content-Type', 'text/plain').end('mine');
    });
    server.on('request', (req, res) => {
        if (!res.writableEnded) app(req, res);
    });
    await t.request({ path: '/mine' });
    await t.request({ path: '/' });

    /* the application itself behind it: what it does then is its own fault */
    server.removeAllListeners('request');
    server.on('request', (req, res) => res.setHeader('Content-Type', 'text/plain').end('first'));
    server.on('request', app);
    await t.request({ path: '/' });

    /* removed, added once */
    server.removeAllListeners('request');
    server.on('request', app);
    server.on('request', () => t.record('left alone'));
    server.removeListener('request', app);
    listeners('removed');
    await t.request({ path: '/', timeout: 100 });
    server.removeAllListeners('request');
    server.once('request', app);
    listeners('once');
    await t.request({ path: '/' });
    listeners('it was once');
    await t.request({ path: '/', timeout: 100 });

    /* a body that comes to no listener does not stand in the way of what follows on the connection */
    server.on('request', app);
    await t.request({ path: '/' });
};
