/* express-prom-bundle: request metrics by method, path and status, then the metrics endpoint */
const promBundle = require('express-prom-bundle');
const promClient = require('prom-client');
const express = require('express');

module.exports = async (t) => {
    promClient.register.clear();
    const app = express();
    app.use(promBundle({ includeMethod: true, includePath: true, includeStatusCode: true, buckets: [0.1, 1], promClient: { collectDefaultMetrics: false } }));
    app.get('/a', (req, res) => res.send('a'));
    app.get('/b/:id', (req, res) => res.status(201).send('b'));
    await t.listen(app);
    for (const path of ['/a', '/a', '/b/1', '/missing', '/metrics']) await t.request({ path });
};
