/* An aborted body under express.json: the parser's error and the handler not being called */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let arrived;
    const arrival = new Promise((resolve) => { arrived = resolve; });
    app.post('/', (req, res, next) => {
        req.on('aborted', () => t.record('aborted'));
        arrived();
        next();
    }, express.json(), (req, res) => {
        t.record('handler reached');
        res.json(req.body);
    });
    app.use((err, req, res, next) => {
        t.record('error middleware', { type: err.type, status: err.status, code: err.code, message: err.message, expected: err.expected, received: err.received });
        res.status(err.status || 500).end();
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/', headers: { 'Content-Type': 'application/json', 'Content-Length': '100' }, body: ['{"a": "'] });
    await arrival;
    await t.sleep(30);
    c.abort();
    await t.waitFor('error middleware');
};
