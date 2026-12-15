/* compression: gzip, br, deflate and identity as the client asks, on a body above the threshold */
const compression = require('compression');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(compression());
    const text = 'compressible text '.repeat(500);
    app.get('/', (req, res) => res.type('text').send(text));
    app.get('/json', (req, res) => res.json({ items: Array.from({ length: 300 }, (_, i) => ({ i, name: `item ${i}` })) }));
    await t.listen(app);
    for (const encoding of ['gzip', 'br', 'deflate', 'identity', 'gzip;q=0.5, br;q=1', 'br;q=0, gzip', '*', '']) {
        await t.request({ path: '/', headers: encoding ? { 'Accept-Encoding': encoding } : {} });
    }
    await t.request({ path: '/json', headers: { 'Accept-Encoding': 'gzip' } });
    await t.request({ method: 'HEAD', path: '/', headers: { 'Accept-Encoding': 'gzip' } });
};
