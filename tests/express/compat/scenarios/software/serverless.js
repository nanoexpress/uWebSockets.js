/* serverless-http and @vendia/serverless-express: the application as the handler of a function, called with a request and a response they make of node:http's classes */
const serverlessExpress = require('@vendia/serverless-express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const serverless = require('serverless-http');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    /* no stack in the error page: its length is not the scenario's */
    app.set('env', 'production');
    app.use(cookieParser(), compression({ threshold: 100 }));
    app.use(express.json(), express.urlencoded({ extended: true }));
    app.use('/files', express.static(t.dir));
    t.file('a.txt', 'a file');
    app.get('/items/:id', (req, res) => {
        res.cookie('seen', req.params.id).cookie('second', '2').set('X-Agent', req.get('user-agent') ?? 'none');
        res.json({ id: req.params.id, query: req.query, cookies: req.cookies, ip: req.ip, secure: req.secure, host: req.hostname, url: req.originalUrl, fresh: req.fresh, xhr: req.xhr });
    });
    app.post('/items', (req, res) => {
        res.on('finish', () => t.record('finish', { status: res.statusCode, finished: res.writableFinished, sent: res.headersSent }));
        res.status(201).location('/items/new').json({ got: req.body });
    });
    app.get('/written', (req, res) => {
        res.writeHead(203, { 'Content-Type': 'text/plain', 'X-Written': 'yes' });
        res.write('in ');
        res.write(Buffer.from('three '));
        setTimeout(() => res.end('parts'), 5);
    });
    app.get('/large', (req, res) => res.send('compress me '.repeat(50)));
    app.get('/binary', (req, res) => res.type('png').send(Buffer.from([137, 80, 78, 71, 255])));
    app.get('/moved', (req, res) => res.redirect('/items/1'));
    app.get('/empty', (req, res) => res.sendStatus(204));
    app.get('/fails', () => {
        throw Object.assign(new Error('it failed'), { status: 418 });
    });
    app.use((err, req, res, next) => (err.status === 400 ? res.status(400).send(err.type) : next(err)));

    const tell = (label, { statusCode, headers, multiValueHeaders, cookies, body, isBase64Encoded }) => {
        const { date, ...rest } = headers ?? {};
        /* the bytes of a compressed body are the zlib's */
        const compressed = Object.entries({ ...rest, ...multiValueHeaders }).some(([name, value]) => name.toLowerCase() === 'content-encoding' && String(value) === 'gzip');
        t.record(label, { statusCode, headers: rest, multiValueHeaders, cookies, isBase64Encoded, body: compressed ? 'compressed' : body });
    };
    const context = { awsRequestId: 'request-1' };
    const v1 = (method, path, { query, headers = {}, body, encoded = false } = {}) => ({
        resource: '/{proxy+}', path, httpMethod: method, headers: { Host: 'api.test', 'User-Agent': 'function', ...headers },
        multiValueHeaders: Object.fromEntries(Object.entries({ Host: 'api.test', 'User-Agent': 'function', ...headers }).map(([name, value]) => [name, [value]])),
        queryStringParameters: query ?? null, multiValueQueryStringParameters: query ? Object.fromEntries(Object.entries(query).map(([name, value]) => [name, [value]])) : null,
        pathParameters: { proxy: path.slice(1) }, stageVariables: null, requestContext: { httpMethod: method, path, stage: 'test', identity: { sourceIp: '203.0.113.7' } }, body: body ?? null, isBase64Encoded: encoded,
    });
    const v2 = (method, path, { query = '', headers = {}, cookies, body, encoded = false } = {}) => ({
        version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: query, cookies, headers: { host: 'api.test', 'user-agent': 'function', ...headers },
        requestContext: { http: { method, path, protocol: 'HTTP/1.1', sourceIp: '203.0.113.8' }, domainName: 'api.test', stage: '$default' }, body, isBase64Encoded: encoded,
    });

    const json = { 'content-type': 'application/json' };
    for (const [name, handler] of [['serverless-http', serverless(app, { binary: ['image/*'] })], ['serverless-express', serverlessExpress({ app, binarySettings: { contentTypes: ['image/*'] } })]]) {
        const call = async (label, event) => {
            const answer = await Promise.race([handler(event, context), t.sleep(1000)]);
            if (answer === undefined) throw new Error(`${name}: no answer to ${label}`);
            tell(`${name}: ${label}`, answer);
        };
        await call('v1 get', v1('GET', '/items/1', { query: { a: '1' }, headers: { Cookie: 'x=1', 'X-Requested-With': 'XMLHttpRequest' } }));
        await call('v2 get', v2('GET', '/items/2', { query: 'a=1&b[c]=2', cookies: ['x=1', 'y=2'] }));
        await call('v1 post', v1('POST', '/items', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'one' }) }));
        await call('v2 post encoded', v2('POST', '/items', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from('a=1&b=2').toString('base64'), encoded: true }));
        await call('v2 bad json', v2('POST', '/items', { headers: json, body: '{bad' }));
        for (const path of ['/written', '/binary', '/moved', '/empty', '/fails', '/none', '/files/a.txt']) await call(path, v2('GET', path));
        await call('compressed', v2('GET', '/large', { headers: { 'accept-encoding': 'gzip' } }));
    }
};
