/* Header changes once the response has started: what throws and what the client gets */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const attempt = (name, fn) => {
        try {
            fn();
            t.record(`${name} accepted`);
        } catch (err) {
            t.record(`${name} threw`, { code: err.code, message: err.message });
        }
    };
    app.get('/', (req, res) => {
        res.setHeader('X-Before', '1');
        res.write('body started');
        t.record('state', { headersSent: res.headersSent, header: typeof res._header });
        attempt('setHeader', () => res.setHeader('X-After', '1'));
        attempt('removeHeader', () => res.removeHeader('X-Before'));
        attempt('appendHeader', () => res.appendHeader('X-After', '2'));
        attempt('writeHead', () => res.writeHead(500));
        attempt('res.set', () => res.set('X-Set', '1'));
        attempt('res.status', () => res.status(404));
        t.record('getHeader still works', res.getHeader('x-before'));
        t.record('statusCode after', res.statusCode);
        res.end(';end');
    });
    app.get('/send-twice', (req, res) => {
        res.send('first');
        attempt('second send', () => res.send('second'));
        attempt('json after', () => res.json({}));
        attempt('redirect after', () => res.redirect('/x'));
    });
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/send-twice' });
};
