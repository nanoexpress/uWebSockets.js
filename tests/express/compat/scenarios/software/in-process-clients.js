/* light-my-request and node-mocks-http: tests that hand the application, a router or one middleware a request and a response without a connection */
const inject = require('light-my-request');
const httpMocks = require('node-mocks-http');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    /* no stack in the error page: its length is not the scenario's */
    app.set('env', 'production');
    app.set('view engine', 'txt');
    app.engine('txt', (file, options, done) => done(null, `view of ${options.name}`));
    app.set('views', t.dir);
    t.file('page.txt', '');
    app.use(express.json(), express.text());
    app.get('/hello/:name', (req, res) => res.cookie('a', '1').json({ hello: req.params.name, query: req.query, ip: req.ip, agent: req.get('user-agent') }));
    app.post('/echo', (req, res) => res.status(201).send(req.body));
    app.get('/page', (req, res) => res.render('page', { name: 'ann' }));
    app.get('/streamed', (req, res) => {
        res.write('first ');
        setImmediate(() => res.end('last'));
    });
    app.get('/fails', (req, res, next) => next(Object.assign(new Error('not today'), { status: 503, headers: { 'Retry-After': '5' } })));

    const tell = (label, { statusCode, statusMessage, headers, payload, cookies }) => {
        const { date, ...rest } = headers;
        t.record(label, { statusCode, statusMessage, headers: rest, payload, cookies });
    };
    for (const request of [
        '/hello/ann?a=1', { method: 'POST', url: '/echo', payload: { json: true } }, { method: 'POST', url: '/echo', payload: 'plain', headers: { 'Content-Type': 'text/plain' } }, '/page', '/streamed', '/fails', '/none',
        { method: 'HEAD', url: '/hello/ann' }, { url: 'http://other.test:8080/hello/bob', remoteAddress: '203.0.113.9' },
    ]) tell(typeof request === 'string' ? request : `${request.method ?? 'GET'} ${request.url}`, await inject(app, request));
    tell('chained', await inject(app).get('/hello/chain').query({ b: '2' }).end());

    /* node-mocks-http: the whole application, a router, a handler alone */
    const mock = (handler, options, mocked = {}) => new Promise((resolve) => {
        const req = httpMocks.createRequest(options);
        const res = httpMocks.createResponse({ eventEmitter: require('events').EventEmitter, req, ...mocked });
        res.on('end', () => resolve(res));
        handler(req, res, (err) => resolve({ passed: err?.message ?? 'to next' }));
    });
    const told = (label, res) => t.record(label, res.passed ?? { status: res.statusCode, data: res._getData(), type: res.getHeader('content-type'), redirect: res._getRedirectUrl(), view: res._getRenderView() });
    const router = express.Router();
    router.get('/users/:id', (req, res) => res.status(200).json({ id: req.params.id, base: req.baseUrl }));
    router.get('/moved', (req, res) => res.redirect('/users/1'));
    router.post('/users', (req, res, next) => (req.body.name ? res.status(201).send(`made ${req.body.name}`) : next(new Error('no name'))));
    router.get('/page', (req, res) => res.render('page', { name: 'ann' }));
    told('router get', await mock(router, { method: 'GET', url: '/users/7' }));
    told('router redirect', await mock(router, { method: 'GET', url: '/moved' }));
    told('router post', await mock(router, { method: 'POST', url: '/users', body: { name: 'eve' } }));
    told('router error', await mock(router, { method: 'POST', url: '/users', body: {} }));
    told('router render', await mock(router, { method: 'GET', url: '/page' }));
    told('router none', await mock(router, { method: 'GET', url: '/other' }));
    const { req, res } = httpMocks.createMocks({ method: 'GET', url: '/', headers: { Accept: 'text/html' }, query: { page: '2' } });
    ((req, res) => res.set('X-Page', req.query.page).format({ html: () => res.send('<p>page</p>'), json: () => res.json({}) }))(req, res);
    told('handler', res);
};
