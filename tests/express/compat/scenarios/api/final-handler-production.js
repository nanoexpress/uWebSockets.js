/* The default final handler in production: 404, 500 without the stack, error headers and exposure */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'production');
    app.get('/boom', () => { throw new Error('secret detail'); });
    app.get('/client', () => { const err = new Error('bad input'); err.status = 400; err.expose = true; throw err; });
    app.get('/headers', () => { const err = new Error('later'); err.status = 503; err.headers = { 'Retry-After': '30', 'X-Error': 'yes' }; throw err; });
    app.get('/server-headers', () => { const err = new Error('x'); err.status = 500; err.headers = { 'X-Not-Sent': 'no' }; throw err; });
    await t.listen(app);
    for (const path of ['/missing', '/boom', '/client', '/headers', '/server-headers', '/%E0%A4%A']) await t.request({ path });
    await t.request({ method: 'POST', path: '/boom' });
};
