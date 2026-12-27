/* request-ip: the client address from the socket and from proxy headers */
const requestIp = require('request-ip');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(requestIp.mw());
    app.get('/', (req, res) => res.json({ clientIp: req.clientIp, direct: requestIp.getClientIp(req) }));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/', headers: { 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' } });
    await t.request({ path: '/', headers: { 'CF-Connecting-IP': '203.0.113.5' } });
    await t.request({ path: '/', address: '::1' });
};
