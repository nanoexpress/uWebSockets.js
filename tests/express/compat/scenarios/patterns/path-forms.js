/* Request targets in absolute form and asterisk form, and paths without a leading slash */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res) => res.json({ url: req.url, path: req.path, hostname: req.hostname, originalUrl: req.originalUrl }));
    await t.listen(app);
    await t.request({ path: 'http://compat.test/abs/path?x=1' });
    await t.request({ path: 'http://other.test:8080/abs' });
    await t.request({ method: 'OPTIONS', path: '*' });
    await t.request({ path: 'noslash' });
};
