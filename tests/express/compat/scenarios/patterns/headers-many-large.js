/* Many request headers, one large header, and a head larger than the parser takes */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.json({ count: Object.keys(req.headers).length, raw: req.rawHeaders.length, big: (req.headers['x-big'] || '').length }));
    await t.listen(app);
    const many = {};
    for (let i = 0; i < 90; i++) many[`X-H${i}`] = `v${i}`;
    await t.request({ path: '/', headers: many });
    await t.request({ path: '/', headers: { 'X-Big': 'b'.repeat(8000) } });
    await t.request({ path: '/', headers: { 'X-Huge': 'h'.repeat(20000) } });
    const lots = {};
    for (let i = 0; i < 2100; i++) lots[`X-L${i}`] = '1';
    await t.request({ path: '/', headers: lots });
};
