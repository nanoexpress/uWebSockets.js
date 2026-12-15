/* morgan with custom tokens, header tokens, immediate logging and skip */
const morgan = require('morgan');
const express = require('express');

module.exports = async (t) => {
    morgan.token('id', (req) => req.id);
    morgan.token('body-length', (req, res) => String(res.getHeader('content-length')));
    const app = express();
    let n = 0;
    app.use((req, res, next) => { req.id = `req-${++n}`; next(); });
    const log = (label) => ({ write: (line) => t.record(label, line) });
    app.use(morgan(':id :method :url :status :res[content-type] :req[x-custom] :body-length :http-version :remote-addr :response-time :total-time :date[iso] :date[clf] :date[web]', { stream: log('custom') }));
    app.use(morgan(':method :url :status', { immediate: true, stream: log('immediate') }));
    app.use(morgan('tiny', { skip: (req, res) => res.statusCode < 400, stream: log('errors only') }));
    app.use(morgan((tokens, req, res) => `fn ${tokens.method(req, res)} ${tokens.status(req, res)} ${tokens.url(req, res)}`, { stream: log('function') }));
    app.get('/ok', (req, res) => res.json({ ok: true }));
    await t.listen(app);
    for (const path of ['/ok', '/nope']) {
        const c = t.connect();
        c.send({ path, headers: { 'X-Custom': 'custom-value' } });
        await c.response();
        await t.waitFor('function', { count: path === '/ok' ? 1 : 2 });
        c.abort();
    }
};
