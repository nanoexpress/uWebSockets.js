/* The default final handler in development: the stack in the page, the error logged */
const express = require('express');

module.exports = async (t) => {
    t.captureConsole();
    const app = express();
    app.get('/throw', () => { throw new TypeError('development boom'); });
    app.get('/http', (req, res, next) => { const err = new Error('not here'); err.status = 404; next(err); });
    app.get('/non-error', (req, res, next) => next('just a string'));
    await t.listen(app);
    t.record('env', app.get('env'));
    for (const path of ['/throw', '/http', '/non-error', '/missing']) await t.request({ path });
};
