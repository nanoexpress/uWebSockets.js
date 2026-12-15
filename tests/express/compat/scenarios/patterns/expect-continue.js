/* Expect: 100-continue: the interim answer before the body is sent, and an unknown expectation */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', express.text({ type: '*/*' }), (req, res) => res.send(`body: ${req.body}`));
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/', headers: { 'Content-Type': 'text/plain', 'Content-Length': '5', Expect: '100-continue' } });
    await c.until('100 Continue', 1000);
    c.write('hello');
    await c.response();
    await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': 'text/plain', Expect: 'something-else' }, body: 'x' });
};
