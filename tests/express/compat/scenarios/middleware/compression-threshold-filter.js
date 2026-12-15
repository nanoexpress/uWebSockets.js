/* compression's threshold, its filter, Cache-Control no-transform, and types it skips */
const compression = require('compression');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/t0', compression({ threshold: 0 }));
    app.use('/t1k', compression({ threshold: '1kb' }));
    app.use('/filter', compression({ filter: (req, res) => (req.headers['x-no-compression'] ? false : compression.filter(req, res)) }));
    app.use('/level', compression({ level: 1, memLevel: 9, chunkSize: 1024 }));
    const handler = (req, res) => {
        if (req.query.nt) res.set('Cache-Control', 'no-transform');
        res.type(req.query.type || 'text').send('z'.repeat(Number(req.query.size || 2000)));
    };
    app.get('/*path', handler);
    await t.listen(app);
    const gz = { 'Accept-Encoding': 'gzip' };
    for (const path of ['/t0/x?size=10', '/t1k/x?size=500', '/t1k/x?size=2000', '/filter/x', '/t0/x?nt=1', '/t0/x?type=png', '/t0/x?type=svg', '/level/x?size=50000']) {
        await t.request({ path, headers: gz });
    }
    await t.request({ path: '/filter/x', headers: { ...gz, 'X-No-Compression': '1' } });
};
