/* Server properties that applications tune and read: the timeouts, the limits, setTimeout, getConnections */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    const server = await t.listen(app);
    const read = () => ({ keepAliveTimeout: server.keepAliveTimeout, headersTimeout: server.headersTimeout, requestTimeout: server.requestTimeout,
        timeout: server.timeout, maxHeadersCount: server.maxHeadersCount, maxRequestsPerSocket: server.maxRequestsPerSocket, maxConnections: server.maxConnections });
    t.record('defaults', read());
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.requestTimeout = 0;
    t.record('setTimeout returns the server', server.setTimeout(1000) === server);
    t.record('after setting', read());
    const c = t.connect();
    c.send({ path: '/' });
    await c.response();
    if (typeof server.getConnections !== 'function') {
        t.record('getConnections', typeof server.getConnections);
        return;
    }
    await new Promise((resolve) => server.getConnections((err, count) => resolve(t.record('getConnections', { err: err && err.message, count }))));
};
