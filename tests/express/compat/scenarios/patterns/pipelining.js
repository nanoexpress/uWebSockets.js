/* Requests written all at once on one connection: answered in order, the slow one first */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/slow', (req, res) => setTimeout(() => res.send('slow'), 40));
    app.get('/fast/:n', (req, res) => res.send(`fast ${req.params.n}`));
    app.post('/body', express.text({ type: '*/*' }), (req, res) => res.send(`body ${req.body}`));
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/slow' });
    c.send({ path: '/fast/1' });
    c.send({ method: 'POST', path: '/body', body: 'pipelined' });
    c.send({ method: 'HEAD', path: '/fast/2' });
    c.send({ path: '/fast/3' });
    for (let i = 0; i < 5; i++) await c.response();
};
