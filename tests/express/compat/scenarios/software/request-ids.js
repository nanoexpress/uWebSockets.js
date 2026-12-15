/* express-request-id and cls-rtracer: an id per request in the header and in everything that runs for it: timers, a parsed body, a stream, events of the response, requests that overlap */
const { EventEmitter } = require('events');
const rTracer = require('cls-rtracer');
const express = require('express');

module.exports = async (t) => {
    const { default: requestId } = await import('express-request-id');
    const bus = new EventEmitter();
    const app = express();
    app.use(requestId({ generator: () => `made-${++made}` }));
    app.use(rTracer.expressMiddleware({ useHeader: true, headerName: 'X-Trace', echoHeader: true, requestIdFactory: (req) => ({ of: req.id }) }));
    let made = 0;
    const id = () => {
        const current = rTracer.id();
        return typeof current === 'object' ? current?.of : current;
    };
    app.get('/', (req, res) => res.json({ id: req.id, traced: id() }));
    app.get('/later/:ms', async (req, res) => {
        const seen = [id()];
        await new Promise((resolve) => setTimeout(resolve, Number(req.params.ms)));
        seen.push(id());
        setImmediate(() => {
            seen.push(id());
            process.nextTick(() => res.json({ path: req.path, seen }));
        });
    });
    app.post('/body', express.json(), (req, res) => {
        res.on('finish', () => t.record('finish', id()));
        res.json({ got: req.body, traced: id() });
    });
    app.post('/stream', (req, res) => {
        const seen = new Set();
        req.on('data', () => seen.add(id()));
        req.on('end', () => {
            seen.add(id());
            res.write('');
            res.end(JSON.stringify([...seen]));
        });
    });
    app.get('/bound', (req, res) => {
        bus.once('ready', () => res.send(`not bound: ${id()}`));
        setTimeout(() => bus.emit('ready'), 5);
    });
    app.get('/error', (req, res, next) => setTimeout(() => next(new Error('late')), 1));
    app.use((err, req, res, next) => res.status(500).send(`${err.message} for ${id()}`));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/', headers: { 'X-Request-Id': 'from-client', 'X-Trace': 'trace-1' } });
    const overlapping = [20, 10, 1].map((ms) => {
        const connection = t.connect();
        connection.send({ path: `/later/${ms}`, headers: { 'X-Request-Id': `id-${ms}` } });
        return connection;
    });
    for (const connection of overlapping) await connection.response();
    await t.request({ method: 'POST', path: '/body', headers: { 'Content-Type': 'application/json', 'X-Trace': 'trace-2' }, body: ['{"a":', { delay: 5 }, '1}'] });
    await t.waitFor('finish');
    await t.request({ method: 'POST', path: '/stream', headers: { 'X-Trace': 'trace-3' }, body: ['first', { delay: 5 }, 'second'] });
    await t.request({ path: '/bound', headers: { 'X-Trace': 'trace-4' } });
    await t.request({ path: '/error' });
    t.record('outside', id());
};
