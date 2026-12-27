/* express-interceptor: a response held back through res.write and res.end, rewritten, then sent */
const interceptor = require('express-interceptor');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(interceptor((req, res) => ({
        isInterceptable: () => /text\/html/.test(res.get('Content-Type')),
        intercept: (body, send) => {
            t.record('intercepted', { length: body.length, status: res.statusCode });
            res.set('X-Intercepted', '1');
            send(body.replace('</body>', '<footer>added</footer></body>'));
        },
        afterSend: (oldBody, newBody) => t.record('after send', { from: oldBody.length, to: newBody.length }),
    })));
    app.get('/html', (req, res) => res.send('<html><body><p>page</p></body></html>'));
    app.get('/pieces', (req, res) => {
        res.type('html');
        res.write('<body>');
        res.write('<p>in pieces</p>');
        res.end('</body>');
    });
    app.get('/json', (req, res) => res.json({ untouched: true }));
    await t.listen(app);
    for (const path of ['/html', '/pieces', '/json']) await t.request({ path });
};
