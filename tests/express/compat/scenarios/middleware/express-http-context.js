/* express-http-context: a value kept per request across a timer and the request body events, two requests at once */
const httpContext = require('express-http-context');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(httpContext.middleware);
    app.use((req, res, next) => {
        httpContext.set('requestPath', req.path);
        next();
    });
    app.get('/later', async (req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.json({ path: httpContext.get('requestPath') });
    });
    app.post('/body', (req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => res.json({ path: httpContext.get('requestPath'), body: Buffer.concat(chunks).toString() }));
    });
    await t.listen(app);
    await Promise.all([t.request({ path: '/later' }), t.request({ method: 'POST', path: '/body', body: ['first ', { delay: 10 }, 'second'] })]);
};
