/* apicache: the second request answered from the cache with the same headers, bypass, and clear */
const apicache = require('apicache');
const express = require('express');

module.exports = async (t) => {
    const cache = apicache.newInstance({ statusCodes: { include: [200] }, headers: { 'cache-control': 'no-cache' } });
    const app = express();
    let calls = 0;
    app.get('/data', cache.middleware('5 minutes'), (req, res) => {
        calls++;
        res.set('X-Calls', String(calls)).json({ calls });
    });
    app.get('/stream', cache.middleware('5 minutes'), (req, res) => {
        calls++;
        res.type('text');
        res.write(`call ${calls};`);
        res.end('end');
    });
    app.get('/clear', (req, res) => res.json({ cleared: cache.clear() }));
    await t.listen(app);
    for (let i = 0; i < 2; i++) await t.request({ path: '/data' });
    await t.request({ path: '/data', headers: { 'x-apicache-bypass': 'true' } });
    for (let i = 0; i < 2; i++) await t.request({ path: '/stream' });
    await t.request({ path: '/clear' });
    await t.request({ path: '/data' });
    t.record('handler calls', calls);
};
