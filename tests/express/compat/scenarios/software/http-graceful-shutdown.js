/* http-graceful-shutdown: the hooks of a shutdown with an idle connection and a pending answer, a request during it */
const gracefulShutdown = require('http-graceful-shutdown');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    app.get('/slow', (req, res) => {
        t.record('slow started');
        setTimeout(() => res.send('slow'), 150);
    });
    const server = await t.listen(app);
    const shutdown = gracefulShutdown(server, {
        timeout: 1000,
        forceExit: false,
        preShutdown: async (signal) => {
            t.record('preShutdown', signal);
            await t.sleep(50);
        },
        onShutdown: async () => t.record('onShutdown', { listening: server.listening }),
        finally: () => t.record('finally'),
    });
    const idle = t.connect();
    idle.send({ path: '/' });
    await idle.response();
    const busy = t.connect();
    busy.send({ path: '/slow' });
    await t.waitFor('slow started');
    const done = shutdown();
    await t.request({ path: '/' });
    await busy.response();
    await busy.closed(500);
    await idle.closed(500);
    await done;
};
