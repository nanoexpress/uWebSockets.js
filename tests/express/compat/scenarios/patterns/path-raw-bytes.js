/* Paths with raw bytes that should have been encoded: UTF-8, spaces, quotes, a fragment */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res) => res.json({ url: req.url, path: req.path, query: req.query }));
    await t.listen(app);
    const raw = (text) => Buffer.from(text, 'utf8').toString('latin1');
    for (const path of [raw('/café'), '/a"b', "/it's", '/frag#ment', '/q?a=1&a=2&b[c]=3', '/semi;colon', '/~tilde', '/a//b///c', '/./a/../b']) {
        await t.request({ path });
    }
};
