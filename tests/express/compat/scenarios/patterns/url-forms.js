/* Request targets with dot segments, double slashes, an empty query, odd queries, semicolons and sub-delimiters */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res) => res.json({ url: req.url, path: req.path, query: req.query }));
    await t.listen(app);
    const paths = ['//double//slash', '/a/./b/../c', '/../../etc/passwd', '/trailing?', '/q?a=1&a=2&b[]=x&=empty&noval&%ZZ=1', '/q?a=%26&b=%3D&c=%2B+plus',
        '/semi;param=1', '/tilde~/under_score/dash-', "/sub-delims!$&'()*+,;=", '/%2e%2e/encoded-dots'];
    for (const path of paths) await t.request({ path });
};
