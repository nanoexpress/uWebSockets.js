/* Methods the HTTP parser may refuse: unknown tokens, lower case, a method with a body on GET */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.all('/', (req, res) => res.send(`method ${req.method}`));
    app.get('/body', express.text({ type: '*/*' }), (req, res) => res.send(`GET with body ${JSON.stringify(req.body)}`));
    await t.listen(app);
    await t.request({ method: 'FOOBAR', path: '/' });
    await t.request({ method: 'get', path: '/' });
    await t.request({ method: 'CONNECT', path: 'compat.test:443' });
    await t.request({ method: 'GET', path: '/body', headers: { 'Content-Type': 'text/plain' }, body: 'payload' });
};
