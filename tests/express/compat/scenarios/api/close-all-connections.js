/* closeAllConnections and closeIdleConnections on the returned server */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('x'));
    app.get('/hang', (req, res) => t.record('hang started'));
    const server = await t.listen(app);
    t.record('methods', { closeAll: typeof server.closeAllConnections, closeIdle: typeof server.closeIdleConnections });
    const idle = t.connect();
    idle.send({ path: '/' });
    await idle.response();
    server.closeIdleConnections();
    await idle.closed(500);
    const hanging = t.connect();
    hanging.send({ path: '/hang' });
    await t.waitFor('hang started');
    server.close();
    server.closeAllConnections();
    await hanging.response({ timeout: 500 });
};
