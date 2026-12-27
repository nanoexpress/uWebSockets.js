/* response-time: the default header, its options, and the callback form */
const responseTime = require('response-time');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/default', responseTime());
    app.use('/options', responseTime({ digits: 0, header: 'X-Elapsed', suffix: false }));
    app.use('/callback', responseTime((req, res, time) => {
        t.record('callback', { url: req.url, time, statusCode: res.statusCode, headersSent: res.headersSent });
        res.setHeader('X-From-Callback', String(time));
    }));
    app.use((req, res) => {
        t.clock.advance(12);
        res.send('timed');
    });
    await t.listen(app);
    for (const path of ['/default', '/options', '/callback']) await t.request({ path });
    await t.request({ method: 'HEAD', path: '/default' });
};
