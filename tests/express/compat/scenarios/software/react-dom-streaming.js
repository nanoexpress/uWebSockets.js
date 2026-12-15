/* react-dom/server on an Express application: renderToPipeableStream with a late Suspense boundary, a shell that fails, a timeout, a client that leaves */
const React = require('react');
const { renderToPipeableStream, renderToString } = require('react-dom/server');
const compression = require('compression');
const express = require('express');

const h = React.createElement;

/* A component that waits for a promise once, as data libraries make them */
const late = (ms, value) => {
    const promise = new Promise((resolve, reject) => setTimeout(() => (value instanceof Error ? reject(value) : resolve(value)), ms));
    return () => h('li', null, React.use(promise));
};
const Page = ({ title, children }) => h('html', null, h('head', null, h('title', null, title)), h('body', null, h('h1', null, title), children));
const Boundary = ({ children }) => h(React.Suspense, { fallback: h('p', null, 'Loading…') }, children);

module.exports = async (t) => {
    const app = express();
    const render = (req, res, element, { wait = 'onShellReady', timeout = 1000 } = {}) => {
        let failed = false;
        const { pipe, abort } = renderToPipeableStream(element, {
            bootstrapScripts: ['/main.js'],
            nonce: 'abc',
            [wait]() {
                res.statusCode = failed ? 500 : 200;
                res.setHeader('Content-Type', 'text/html');
                pipe(res);
            },
            onShellError(err) {
                res.status(500).send(`<!doctype html><p>${err.message}</p>`);
            },
            onError(err) {
                failed = true;
                t.record('render error', { path: req.url, message: err.message });
            },
        });
        const timer = setTimeout(abort, timeout, new Error('render timed out'));
        res.on('close', () => {
            clearTimeout(timer);
            t.record('response closed', { path: req.url, finished: res.writableFinished });
            if (!res.writableFinished) abort(new Error('client left'));
        });
    };
    app.get('/string', (req, res) => res.send('<!doctype html>' + renderToString(h(Page, { title: 'String' }, h('p', null, 'größer')))));
    app.get('/shell', (req, res) => render(req, res, h(Page, { title: 'Shell' }, h(Boundary, null, h(late(20, 'late item'))))));
    app.get('/all', (req, res) => render(req, res, h(Page, { title: 'All' }, h(Boundary, null, h(late(20, 'late item')))), { wait: 'onAllReady' }));
    app.get('/compressed', compression({ threshold: 0 }), (req, res) => render(req, res, h(Page, { title: 'Compressed' }, h(Boundary, null, h(late(20, 'late item'))))));
    app.get('/broken-shell', (req, res) => render(req, res, h(() => {
        throw new Error('shell failed');
    })));
    app.get('/broken-item', (req, res) => render(req, res, h(Page, { title: 'Item' }, h(Boundary, null, h(late(10, new Error('item failed')))))));
    app.get('/timeout', (req, res) => render(req, res, h(Page, { title: 'Timeout' }, h(Boundary, null, h(late(400, 'too late')))), { timeout: 30 }));
    app.get('/left', (req, res) => render(req, res, h(Page, { title: 'Left' }, h(Boundary, null, h(late(400, 'nobody waits'))))));
    app.get('/large', (req, res) => render(req, res, h(Page, { title: 'Large' }, h('ul', null, Array.from({ length: 3000 }, (_, i) => h('li', { key: i }, `item ${i}`)))), { wait: 'onAllReady' }));
    await t.listen(app);
    for (const path of ['/string', '/shell', '/all', '/broken-shell', '/broken-item', '/timeout', '/large']) await t.request({ path });
    await t.request({ path: '/compressed', headers: { 'Accept-Encoding': 'gzip' } });
    const client = t.connect();
    client.send({ path: '/left' });
    await client.until('Loading');
    client.abort();
    await t.waitFor('response closed', { count: 8 });
};
