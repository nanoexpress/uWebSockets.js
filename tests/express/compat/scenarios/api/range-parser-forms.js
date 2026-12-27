/* req.range over many Range forms, with and without combine */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const show = (range) => (Array.isArray(range) ? { type: range.type, ranges: [...range] } : String(range));
    app.get('/range', (req, res) => res.json({ plain: show(req.range(1000)), combined: show(req.range(1000, { combine: true })) }));
    await t.listen(app);
    const ranges = ['bytes=0-99', 'bytes=-100', 'bytes=900-', 'bytes=0-0,-1', 'bytes=0-10,5-20,100-200', 'bytes=1000-2000', 'bytes=500-400',
        'bytes=0-2000', 'items=0-5', 'bytes=abc', 'bytes= 1-2', 'bytes=0-1,'];
    for (const range of ranges) await t.request({ path: '/range', headers: { Range: range } });
    await t.request({ path: '/range' });
};
