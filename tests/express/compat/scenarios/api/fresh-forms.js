/* req.fresh over ETag and date forms: weak and strong, lists, a star, no-cache, invalid dates; the 304 of res.send */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        if (req.query.etag) res.set('ETag', req.query.etag);
        if (req.query.modified) res.set('Last-Modified', req.query.modified);
        t.record(req.originalUrl, { fresh: req.fresh, stale: req.stale });
        res.send('representation');
    });
    await t.listen(app);
    const date = 'Wed, 01 Jan 2025 00:00:00 GMT';
    const cases = [
        ['etag="a"', { 'If-None-Match': '"a"' }],
        ['etag=W/"a"', { 'If-None-Match': '"a"' }],
        ['etag="a"', { 'If-None-Match': 'W/"a"' }],
        ['etag="b"', { 'If-None-Match': '"a", "b"' }],
        ['etag="b"', { 'If-None-Match': '"a","b"' }],
        ['etag="a"', { 'If-None-Match': '*' }],
        ['etag="a"', { 'If-None-Match': '"a"', 'Cache-Control': 'no-cache' }],
        ['etag="a"', { 'If-None-Match': '"a"', 'Cache-Control': 'max-age=0, no-cache' }],
        [`modified=${date}`, { 'If-Modified-Since': date }],
        ['modified=Wed, 01 Jan 2025 00:00:01 GMT', { 'If-Modified-Since': date }],
        ['modified=garbage', { 'If-Modified-Since': date }],
        [`modified=${date}`, { 'If-Modified-Since': 'garbage' }],
        [`etag="a"&modified=${date}`, { 'If-None-Match': '"b"', 'If-Modified-Since': 'Thu, 02 Jan 2025 00:00:00 GMT' }],
        ['', { 'If-None-Match': '"a"' }],
    ];
    for (const [query, headers] of cases) await t.request({ path: `/?${query.replace(/ /g, '%20').replace(/"/g, '%22')}`, headers });
};
