/* Long paths and query strings, up to where the HTTP parser refuses them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/*splat', (req, res) => res.json({ length: req.url.length, segments: req.params.splat.length }));
    await t.listen(app);
    await t.request({ path: '/' + 'a/'.repeat(1000) + 'end' });
    await t.request({ path: '/q?' + 'k=v&'.repeat(1500) });
    await t.request({ path: '/' + 'x'.repeat(8000) });
    await t.request({ path: '/' + 'y'.repeat(70000) });
};
