/* express-http-proxy: a proxied path, a decorated response, a filter */
const proxy = require('express-http-proxy');
const express = require('express');

module.exports = async (t) => {
    const upstream = await t.upstream((req) => ({ headers: { 'Content-Type': 'application/json', 'X-Up': '1' }, body: JSON.stringify({ path: req.url, method: req.method }) }));
    const app = express();
    app.use('/plain', proxy(`127.0.0.1:${upstream}`));
    app.use('/decorated', proxy(`127.0.0.1:${upstream}`, {
        proxyReqPathResolver: (req) => `/resolved${req.url}`,
        userResDecorator: (proxyRes, data) => JSON.stringify({ wrapped: JSON.parse(data.toString()) }),
        userResHeaderDecorator: (headers) => ({ ...headers, 'x-decorated': 'yes' }),
        filter: (req) => req.method === 'GET',
    }));
    app.use((req, res) => res.status(404).send('filtered out'));
    await t.listen(app);
    await t.request({ path: '/plain/a?b=1' });
    await t.request({ path: '/decorated/c' });
    await t.request({ method: 'POST', path: '/decorated/c', body: 'x' });
};
