/* Bytes beyond ASCII in header values, both ways */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/in', (req, res) => {
        t.record('latin1 header', req.headers['x-latin']);
        t.record('utf8 bytes header', req.headers['x-utf8']);
        res.end();
    });
    app.get('/out', (req, res) => {
        res.setHeader('X-Latin1', 'café');
        try {
            res.setHeader('X-Wide', 'snow ☃');
            t.record('wide char accepted');
        } catch (err) {
            t.record('wide char refused', err.code);
        }
        try {
            res.setHeader('X-Newline', 'a\nb');
        } catch (err) {
            t.record('newline refused', err.code);
        }
        res.end('out');
    });
    await t.listen(app);
    await t.request({ path: '/in', headers: { 'X-Latin': 'café', 'X-Utf8': Buffer.from('café ✓', 'utf8').toString('latin1') } });
    await t.request({ path: '/out' });
};
