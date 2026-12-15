/* The response helpers: set, get, append, type, vary, links, format, sendStatus, status chains */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/set', (req, res) => {
        res.set({ 'X-A': 'a', 'X-List': ['1', '2'], 'Content-Type': 'text/plain' });
        res.set('X-Num', 5);
        res.append('X-A', 'a2');
        res.vary('Accept').vary('Accept-Encoding').vary('accept');
        res.links({ next: '/p/2', last: '/p/9' });
        res.links({ prev: '/p/0' });
        t.record('get', { a: res.get('X-A'), type: res.get('content-type'), vary: res.get('Vary') });
        res.status(299).send('set');
    });
    app.get('/type/:t', (req, res) => res.type(req.params.t).send('typed'));
    app.get('/format', (req, res) => res.format({
        'text/plain': () => res.send('plain'),
        html: () => res.send('<b>html</b>'),
        json: () => res.json({ json: true }),
    }));
    app.get('/format-default', (req, res) => res.format({ json: () => res.json({}), default: () => res.status(406).send('default') }));
    app.get('/format-none', (req, res) => res.format({ json: () => res.json({}) }));
    app.get('/content-type-charset', (req, res) => res.set('Content-Type', 'text/html').send('html without charset'));
    app.get('/sendStatus/:code', (req, res) => res.sendStatus(Number(req.params.code)));
    app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));
    await t.listen(app);
    await t.request({ path: '/set' });
    for (const type of ['json', 'html', '.txt', 'png', 'application/x-custom', 'text', 'nonsense-ext']) await t.request({ path: `/type/${encodeURIComponent(type)}` });
    for (const accept of ['text/plain', 'text/html', 'application/json', 'image/png', '*/*', 'text/*;q=0.5, application/json']) await t.request({ path: '/format', headers: { Accept: accept } });
    await t.request({ path: '/format-default', headers: { Accept: 'image/png' } });
    await t.request({ path: '/format-none', headers: { Accept: 'image/png' } });
    await t.request({ path: '/content-type-charset' });
    for (const code of [200, 201, 299, 404, 418, 500, 599]) await t.request({ path: `/sendStatus/${code}` });
};
