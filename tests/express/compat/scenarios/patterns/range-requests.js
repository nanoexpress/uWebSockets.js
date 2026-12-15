/* Range requests on res.sendFile: one range, a suffix, several, unsatisfiable, If-Range */
const express = require('express');

module.exports = async (t) => {
    const file = t.file('letters.txt', 'abcdefghijklmnopqrstuvwxyz');
    const app = express();
    app.get('/file', (req, res) => res.sendFile(file));
    app.get('/no-ranges', (req, res) => res.sendFile(file, { acceptRanges: false }));
    app.get('/range', (req, res) => res.json({ range: req.range(26), combined: req.range(26, { combine: true }) }));
    await t.listen(app);
    const first = await t.request({ path: '/file' });
    for (const range of ['bytes=0-4', 'bytes=-3', 'bytes=20-', 'bytes=0-1,5-6', 'bytes=30-40', 'bytes=abc', 'items=0-1']) {
        await t.request({ path: '/file', headers: { Range: range } });
    }
    await t.request({ path: '/file', headers: { Range: 'bytes=0-1', 'If-Range': first.headers.etag } });
    await t.request({ path: '/file', headers: { Range: 'bytes=0-1', 'If-Range': '"stale"' } });
    await t.request({ path: '/no-ranges', headers: { Range: 'bytes=0-1' } });
    await t.request({ path: '/range', headers: { Range: 'bytes=0-1,1-3' } });
};
