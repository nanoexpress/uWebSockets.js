'use strict';

/* Functions of the layer that V8 never gets to optimize.
 *
 * A server that is sent the same request again and again, as a benchmark sends it and as an application with one
 * kind of client gets it, can keep an inline cache from settling: each call changes its feedback, and after each
 * change V8 puts the optimization of the function off (lastKey in src/express/lib/qs.js has the case that was
 * found so). A function can also be optimized and thrown back to the interpreter in a loop. Neither shows in a
 * test of behaviour, and both cost a multiple of the function's time.
 *
 * Each request below goes REQUESTS times to a server of its own, which runs with --trace-opt-verbose and
 * --trace-deopt, and what V8 prints is counted by function. A function that is put off for more than half of the
 * requests, or deoptimized more than DEOPTS times, fails. (A function of Node counts like one of the layer: the
 * lines have names only.)
 *
 * V8 stops putting a small function off once it is compiled into its caller, and the cache goes on missing: so the
 * server also runs with --log-ic, which writes a line for each change of an inline cache, and a place in the code
 * that has one for more than a quarter of the requests fails too. A cache that has settled writes none: the most
 * that any place of a healthy server has is about three hundred (the store of a route parameter into req.params,
 * which ends when the function is compiled).
 *
 *   node tier-up.js [--target <dist/index.js>] [--only <text in the name>] [--verbose]
 * Node only: the flags are V8's. */

const { spawn } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const argument = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const target = path.resolve(argument('--target') ?? path.join(__dirname, '..', '..', 'dist', 'index.js'));
const REQUESTS = 6000;
const DEOPTS = 20;
const SECRET = 'tier-up';

const json = (value) => (req, res) => res.json(value(req, res));
const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
const browser = { Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.5', 'Accept-Encoding': 'gzip, deflate, br', 'Accept-Charset': 'utf-8' };
const FIELDS = Array.from({ length: 13 }, (unused, i) => `X-Field-${i}`);
/* the tag Express gives a body */
const tagOf = (body) => `W/"${Buffer.byteLength(body).toString(16)}-${createHash('sha1').update(body).digest('base64').slice(0, 27)}"`;
const USER = { type: 'object', properties: { name: { type: 'string' }, age: { type: 'integer', minimum: 0 } }, required: ['name'] };

/* name, request, and the application that answers it (express, app, the folder of files) */
const multipartForm = { 'Content-Type': 'multipart/form-data; boundary=----uWS7MA4YWxkTrZu0gW' };
const multipartBody = ['name', 'note'].map((name) => `------uWS7MA4YWxkTrZu0gW\r\nContent-Disposition: form-data; name="${name}"\r\n\r\nAda\r\n`).join('') + '------uWS7MA4YWxkTrZu0gW--\r\n';
const CASES = [
    ['res.send() of text', { path: '/' }, (e, app) => app.get('/', (req, res) => res.type('text').send('Hello, world'))],
    ['res.json()', { path: '/' }, (e, app) => app.get('/', json(() => ({ id: 1, name: 'Ada', tags: ['a', 'b'] })))],
    ['one route parameter', { path: '/users/42' }, (e, app) => app.get('/users/:id', json((req) => req.params))],
    ['one query key, simple parser', { path: '/?q=express' }, (e, app) => app.get('/', json((req) => req.query))],
    ['one bracketed query key, extended parser', { path: '/?filter[id]=42' }, (e, app) => app.set('query parser', 'extended').get('/', json((req) => req.query))],
    ['one array query key, extended parser', { path: '/?ids[]=7&ids[]=8' }, (e, app) => app.set('query parser', 'extended').get('/', json((req) => req.query))],
    ['one flat query key, extended parser', { path: '/?q=express' }, (e, app) => app.set('query parser', 'extended').get('/', json((req) => req.query))],
    ['one cookie read, one set', { path: '/', headers: { Cookie: 'session=4f2a9c1e7b3d' } },
        (e, app) => app.use(require('cookie-parser')()).get('/', (req, res) => res.cookie('seen', '1', { httpOnly: true }).json(req.cookies))],
    ['one signed cookie', { path: '/', headers: { Cookie: `session=${encodeURIComponent('s:' + require('cookie-signature').sign('4f2a9c1e7b3d', SECRET))}` } },
        (e, app) => app.use(require('cookie-parser')(SECRET)).get('/', (req, res) => res.cookie('seen', '1', { signed: true }).json(req.signedCookies))],
    ['express.json()', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Ada","age":36}' },
        (e, app) => app.use(e.json()).post('/', json((req) => ({ name: req.body.name })))],
    ['express.json(), a body that comes after its head', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json', Expect: '100-continue' }, body: '{"name":"Ada","age":36}' },
        (e, app) => app.use(e.json()).post('/', json((req) => ({ name: req.body.name })))],
    ['express.json(), and somebody listens to a body that comes after its head', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json', Expect: '100-continue' }, body: '{"name":"Ada","age":36}' },
        (e, app) => app.use((req, res, next) => { next(); req.on('end', () => { res.locals.ended = true; }); }, e.json()).post('/', json((req) => ({ name: req.body.name })))],
    ['express.urlencoded(), one key', { method: 'POST', path: '/', headers: form, body: 'name=Ada' },
        (e, app) => app.use(e.urlencoded({ extended: false })).post('/', json((req) => req.body))],
    ['express.urlencoded({ extended }), one bracketed key', { method: 'POST', path: '/', headers: form, body: 'filter[id]=42' },
        (e, app) => app.use(e.urlencoded({ extended: true })).post('/', json((req) => req.body))],
    ['express.text()', { method: 'POST', path: '/', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'some text' },
        (e, app) => app.use(e.text()).post('/', json((req) => ({ length: req.body.length })))],
    ['express.raw()', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/octet-stream' }, body: 'some bytes' },
        (e, app) => app.use(e.raw()).post('/', json((req) => ({ length: req.body.length })))],
    ['req.is()', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{}' },
        (e, app) => app.post('/', json((req) => ({ is: req.is('json'), many: req.is(['html', 'json']) })))],
    ['express.static(), a file', { path: '/file.txt' }, (e, app, dir) => app.use(e.static(dir))],
    ['express.static(), the index of a folder', { path: '/' }, (e, app, dir) => app.use(e.static(dir))],
    ['express.static(), not modified', { path: '/file.txt', headers: { 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' }, status: 304 }, (e, app, dir) => app.use(e.static(dir))],
    ['a route behind an express.static() that has no file for it', { path: '/api/users/42' },
        (e, app, dir) => app.use(e.static(dir)).get('/api/users/:id', json((req) => req.params))],
    ['res.sendFile()', { path: '/' }, (e, app, dir) => app.get('/', (req, res) => res.sendFile(path.join(dir, 'file.txt')))],
    ['res.download()', { path: '/' }, (e, app, dir) => app.get('/', (req, res) => res.download(path.join(dir, 'file.txt')))],
    ['res.redirect()', { path: '/', status: 302 }, (e, app) => app.get('/', (req, res) => res.redirect('/elsewhere'))],
    ['res.format()', { path: '/', headers: browser }, (e, app) => app.get('/', (req, res) => res.format({ html: () => res.send('<p>hi</p>'), json: () => res.json({ hi: true }) }))],
    ['res.jsonp()', { path: '/?callback=cb' }, (e, app) => app.get('/', (req, res) => res.jsonp({ id: 1 }))],
    ['res.render()', { path: '/' }, (e, app, dir) => app.set('views', dir).set('view engine', 'tpl').engine('tpl', (file, options, done) => done(null, `<p>${options.name}</p>`))
        .get('/', (req, res) => res.render('view', { name: 'Ada' }))],
    ['request fields read, response fields set', { path: '/', headers: { 'X-Request-Id': '7f3c2a9e-1b4d-4c8a-9e2f-5d6b7a8c9d0e', ...browser } },
        (e, app) => app.get('/', (req, res) => res.set('X-Request-Id', req.get('X-Request-Id')).set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' }).append('Warning', '199 misc')
            .vary('Accept-Encoding').links({ next: 'http://localhost/?page=2' }).location('/here').json({ agent: req.get('User-Agent') ?? null, language: req.get('Accept-Language') }))],
    ['content negotiation', { path: '/', headers: browser },
        (e, app) => app.get('/', json((req) => [req.accepts('json', 'html'), req.acceptsLanguages('fr', 'en'), req.acceptsEncodings('br', 'gzip'), req.acceptsCharsets('utf-8')]))],
    ['the fields of a proxy', { path: '/', headers: { 'X-Forwarded-For': '203.0.113.7, 198.51.100.2', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'api.example.com', 'X-Requested-With': 'XMLHttpRequest' } },
        (e, app) => app.set('trust proxy', true).get('/', json((req) => [req.ip, req.ips, req.hostname, req.protocol, req.secure, req.subdomains, req.xhr]))],
    ['req.range()', { path: '/', headers: { Range: 'bytes=0-99' } }, (e, app) => app.get('/', json((req) => req.range(1000)))],
    ['the address of a request', { path: '/a/b?c=d' }, (e, app) => app.get('/a/b', json((req) => [req.path, req.originalUrl, req.baseUrl, req.get('host') !== undefined, req.fresh, req.stale, req.socket.remoteAddress]))],
    ['an error handler', { path: '/', status: 500 }, (e, app) => app.get('/', (req, res, next) => next(new Error('no'))).use((err, req, res, next) => res.status(500).json({ error: err.message }))],
    ['the 404 of the final handler', { path: '/missing', status: 404 }, (e, app) => app.get('/', json(() => 1))],
    ['res.status(404).json()', { path: '/', status: 404 }, (e, app) => app.get('/', (req, res) => res.status(404).json({ error: 'none' }))],
    ['res.sendStatus(204)', { path: '/', status: 204 }, (e, app) => app.get('/', (req, res) => res.sendStatus(204))],
    ['res.attachment()', { path: '/' }, (e, app) => app.get('/', (req, res) => res.attachment('report.txt').send('a report'))],
    ['OPTIONS answered by the router', { method: 'OPTIONS', path: '/' }, (e, app) => app.get('/', json(() => 1)).post('/', json(() => 2))],
    ['HEAD', { method: 'HEAD', path: '/' }, (e, app) => app.get('/', (req, res) => res.type('text').send('Hello, world'))],
    ['two res.write() and res.end()', { path: '/' }, (e, app) => app.get('/', (req, res) => { res.write('one, '); res.write('two'); res.end(); })],
    ['five middlewares', { path: '/' }, (e, app) => { for (let i = 0; i < 5; i++) app.use((req, res, next) => next()); app.get('/', json(() => 1)); }],
    ['a router in a router, mergeParams, app.param()', { path: '/api/v1/items/7' }, (e, app) => {
        const items = e.Router({ mergeParams: true });
        items.param('item', (req, res, next, id) => { req.item = Number(id); next(); });
        items.get('/items/:item', json((req) => ({ ...req.params, item: req.item })));
        app.use('/api', e.Router().use('/:version', items));
    }],
    ['a RegExp route', { path: '/re/abc' }, (e, app) => app.get(/^\/re\/(\w+)$/, json((req) => req.params))],
    ['a wildcard route', { path: '/files/a/b/c' }, (e, app) => app.get('/files/*rest', json((req) => req.params))],
    ['an optional segment', { path: '/opt' }, (e, app) => app.get('/opt{/:x}', json((req) => req.params))],
    /* as on-finished does it: listeners on the socket for as long as the request takes */
    ['morgan', { path: '/' }, (e, app) => app.use(require('morgan')('tiny', { stream: { write() {} } })).get('/', (req, res) => res.type('text').send('Hello, world'))],
    /* what middleware in front of a route does to a request and its response */
    ['thirteen fields set and one removed, as helmet() does it', { path: '/' },
        (e, app) => app.use((req, res, next) => { for (let i = 0; i < 13; i++) res.setHeader(FIELDS[i], 'the same on each response'); res.removeHeader('X-Powered-By'); next(); }).get('/', json(() => 1))],
    ['a field of another value on each response in front of them', { path: '/' }, (e, app) => {
        let n = 0;
        app.use((req, res, next) => { res.setHeader('X-Request-Id', `request-${n++}`); for (let i = 0; i < 13; i++) res.setHeader(FIELDS[i], 'the same on each response'); next(); }).get('/', json(() => 1));
    }],
    ['three cookies set', { path: '/' }, (e, app) => app.get('/', (req, res) => res.cookie('a', '1').cookie('b', '2').cookie('c', '3').json(1))],
    ['listeners of "finish" and "close" that read the headers', { path: '/', headers: browser }, (e, app) => {
        const seen = [];
        app.use((req, res, next) => {
            res.on('finish', () => { seen[0] = `${req.headers.accept} ${res.getHeader('content-length')}`; }).on('close', () => { seen[1] = res.getHeaderNames().length; });
            next();
        }).get('/', json(() => 1));
    }],
    ['res.end() and res.writeHead() replaced', { path: '/' }, (e, app) => app.use((req, res, next) => {
        const { end, writeHead } = res;
        const replacedEnd = function (...args) { return end.apply(this, args); };
        const replacedWriteHead = function (...args) { return writeHead.apply(this, args); };
        res.end = replacedEnd;
        res.writeHead = replacedWriteHead;
        next();
    }).get('/', json(() => 1))],
    ['one field of req.headers', { path: '/', headers: browser }, (e, app) => app.get('/', json((req) => req.headers.accept))],
    ['req.headers of a request with a field that comes twice', { path: '/', headers: { 'X-Forwarded-For': ['203.0.113.7', '198.51.100.2'], ...browser } }, (e, app) => app.get('/', json((req) => req.headers['x-forwarded-for']))],
    ['req.ip', { path: '/', headers: browser }, (e, app) => app.get('/', json((req) => req.ip))],
    ['express.json() and express.urlencoded() in front of a GET', { path: '/', headers: browser }, (e, app) => app.use(e.json()).use(e.urlencoded({ extended: false })).get('/', json((req) => req.body ?? null))],
    ['req.headers, and an answer once the handler has returned', { path: '/', headers: browser }, (e, app) => app.get('/', (req, res) => { const { accept } = req.headers; setImmediate(() => res.json(accept)); })],
    ['an answer once the handler has returned, to a body that nobody reads', { method: 'POST', path: '/', headers: form, body: 'name=Ada' }, (e, app) => app.post('/', (req, res) => { setImmediate(() => res.json(1)); })],
    ['res.addTrailers()', { path: '/' }, (e, app) => app.get('/', (req, res) => { res.setHeader('Trailer', 'X-Sum'); res.write('a body'); res.addTrailers({ 'X-Sum': '6' }); res.end(); })],
    /* a body that is sent from where it is */
    ['res.send() of a Buffer of 128 kB', { path: '/' }, (e, app) => { const body = Buffer.alloc(128 * 1024, 'a'); app.get('/', (req, res) => res.type('text').send(body)); }],
    /* what Express does not have: on Express these are the same requests without it */
    ['express.validate()', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Ada","age":36}' },
        (e, app) => app.use(e.json()).post('/', ...(e.validate ? [e.validate({ body: USER })] : []), json((req) => ({ name: req.body.name })))],
    ['express.validate(), a body that fails', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Ada","age":-1}', status: 400 },
        (e, app) => app.use(e.json()).post('/', e.validate ? e.validate({ body: USER }) : (req, res, next) => next(Object.assign(new Error('age'), { status: 400 })), json((req) => ({ name: req.body.name })))
            .use((err, req, res, next) => res.status(err.status).json({ error: err.message }))],
    ['express.compression(), a body in one piece', { path: '/', headers: { 'Accept-Encoding': 'gzip, deflate, br' } },
        (e, app) => app.use((e.compression ?? require('compression'))()).get('/', json(() => ({ id: 1, text: 'compressed '.repeat(150) })))],
    ['express.compression(), a longer body, on libuv\'s pool', { path: '/', headers: { 'Accept-Encoding': 'gzip' } },
        (e, app) => app.use((e.compression ?? require('compression'))()).get('/', json(() => ({ id: 1, text: 'compressed '.repeat(1000) })))],
    ['express.compression(), a body in parts', { path: '/', headers: { 'Accept-Encoding': 'gzip' } },
        (e, app) => app.use((e.compression ?? require('compression'))()).get('/', (req, res) => { res.type('text').write('one '.repeat(500)); res.end('two'); })],
    ['express.compression(), not asked for, behind morgan', { path: '/' },
        (e, app) => app.use(require('morgan')('tiny', { stream: { write() {} } }), (e.compression ?? require('compression'))()).get('/', json(() => ({ id: 1, text: 'as it is '.repeat(150) })))],
    /* the object is a new one at each request */
    ['res.sendFile() with cache', { path: '/' }, (e, app, dir) => app.get('/', (req, res) => res.sendFile(path.join(dir, 'file.txt'), { cache: { maxAge: '1h', staleWhileRevalidate: '1m' } }))],
    ['express.static() with cache, not modified', { path: '/file.txt', headers: { 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' }, status: 304 }, (e, app, dir) => app.use(e.static(dir, { cache: '1h' }))],
    ['express.static() with precompressed', { path: '/file.txt', headers: browser }, (e, app, dir) => app.use(e.static(dir, { precompressed: true }))],
    ['express.static() with precompressed, no such file', { path: '/', headers: browser }, (e, app, dir) => app.use(e.static(dir, { precompressed: true }))],
    ['express.fastETag', { path: '/' }, (e, app) => app.set('etag', e.fastETag ?? 'weak').get('/', json(() => ({ id: 1, name: 'Ada', tags: ['a', 'b'] })))],
    /* a key of one character is the same string to V8 wherever it comes from: the parser of node needs two to miss */
    ['one query key of several characters, simple parser', { path: '/?name=express' }, (e, app) => app.get('/', json((req) => req.query))],
    /* where the body stays behind, or is the least of the work */
    ['not modified, res.json()', { path: '/', headers: { 'If-None-Match': tagOf('{"id":1,"name":"Ada","tags":["a","b"]}'), ...browser }, status: 304 },
        (e, app) => app.get('/', json(() => ({ id: 1, name: 'Ada', tags: ['a', 'b'] })))],
    ['not modified, res.send()', { path: '/', headers: { 'If-None-Match': tagOf('Hello, world'), ...browser }, status: 304 }, (e, app) => app.get('/', (req, res) => res.type('text').send('Hello, world'))],
    ['a conditional GET of what has changed', { path: '/', headers: { 'If-None-Match': tagOf('something else'), ...browser } }, (e, app) => app.get('/', json(() => ({ id: 1, name: 'Ada', tags: ['a', 'b'] })))],
    ['HEAD, res.json()', { method: 'HEAD', path: '/' }, (e, app) => app.get('/', json(() => ({ id: 1, name: 'Ada', tags: ['a', 'b'] })))],
    ['res.sendStatus(200)', { path: '/' }, (e, app) => app.get('/', (req, res) => res.sendStatus(200))],
    ['res.sendStatus(404)', { path: '/', status: 404 }, (e, app) => app.get('/', (req, res) => res.sendStatus(404))],
    ['res.status(204).end()', { path: '/', status: 204 }, (e, app) => app.get('/', (req, res) => res.status(204).end())],
    ['res.status(204).send()', { path: '/', status: 204 }, (e, app) => app.get('/', (req, res) => res.status(204).send())],
    ['res.status(205).send()', { path: '/', status: 205 }, (e, app) => app.get('/', (req, res) => res.status(205).send('reset'))],
    ['res.redirect() of a browser, a relative target', { path: '/', headers: browser, status: 302 }, (e, app) => app.get('/', (req, res) => res.redirect('/login?next=%2Faccount'))],
    ['res.redirect() of a browser, an absolute target', { path: '/', headers: browser, status: 301 }, (e, app) => app.get('/', (req, res) => res.redirect(301, 'https://www.example.com/account'))],
    ['a signed cookie set', { path: '/' }, (e, app) => app.use(require('cookie-parser')(SECRET)).get('/', (req, res) => res.cookie('seen', '1', { signed: true }).send('a'))],
    ['a signed cookie read', { path: '/', headers: { Cookie: `session=${encodeURIComponent('s:' + require('cookie-signature').sign('4f2a9c1e7b3d', SECRET))}` } },
        (e, app) => app.use(require('cookie-parser')(SECRET)).get('/', json((req) => req.signedCookies))],
    ['res.format(), three types', { path: '/', headers: browser }, (e, app) => app.get('/', (req, res) => res.format({ text: () => res.send('hi'), html: () => res.send('<p>hi</p>'), json: () => res.json({ hi: true }) }))],
    ['req.accepts()', { path: '/', headers: browser }, (e, app) => app.get('/', json((req) => req.accepts('json')))],
    ['res.vary()', { path: '/' }, (e, app) => app.get('/', (req, res) => res.vary('Accept-Encoding').type('text').send('Hello, world'))],
    ['a route three routers deep', { path: '/api/v1/items' }, (e, app) => app.use('/api', e.Router().use('/v1', e.Router().use('/items', e.Router().get('/', json(() => 1)))))],
    ['app.param()', { path: '/items/7' }, (e, app) => app.param('item', (req, res, next, id) => { req.item = Number(id); next(); }).get('/items/:item', json((req) => req.item))],
    ['DELETE, res.sendStatus(204)', { method: 'DELETE', path: '/users/42', headers: browser, status: 204 }, (e, app) => app.delete('/users/:id', (req, res) => res.sendStatus(204))],
    ['mergeParams', { path: '/v1/items/7' }, (e, app) => app.use('/:version', e.Router({ mergeParams: true }).get('/items/:item', json((req) => req.params)))],
    /* 20 fields, more than an object of V8 has room for as it comes, and one of them taken off again */
    ['helmet, cors and a rate limiter', { path: '/', headers: { Origin: 'https://app.example.com' } }, (e, app) => app.use(require('helmet')(), require('cors')({ origin: ['https://app.example.com'], credentials: true }),
        require('express-rate-limit').rateLimit({ windowMs: 60000, limit: 1e9, standardHeaders: 'draft-7', legacyHeaders: true })).get('/', json(() => ({ id: 1, name: 'Ada' })))],
    /* as express-session does it: all of the body but a byte after the handler returned, that byte a turn of the loop later */
    ['a body in two parts, later', { path: '/' }, (e, app) => app.use((req, res, next) => {
        const { write, end } = res;
        /* (the session's own function is written straight into the property, see garbage.js) */
        const ends = function (chunk, encoding) {
            const body = Buffer.from(chunk, encoding);
            setImmediate(() => end.call(res, body.subarray(-1)));
            write.call(res, body.subarray(0, -1));
        };
        res.end = ends;
        setImmediate(next);
    }).get('/', json(() => ({ id: 1, name: 'Ada' })))],
    ['chunks after the handler returned', { path: '/' }, (e, app) => app.get('/', (req, res) => setImmediate(() => { res.write('one, '); res.write(Buffer.from('two, ')); res.end('three'); }))],
    ['pino-http', { path: '/' }, (e, app) => app.use(require('pino-http')({}, { write() {} })).get('/', json(() => ({ id: 1, name: 'Ada' })))],
    ["a listener of 'timeout' on the request", { path: '/' }, (e, app) => app.use((req, res, next) => { req.on('timeout', () => {}); next(); }).get('/', json(() => ({ id: 1, name: 'Ada' })))],
    ['express.json() behind a middleware that calls next() from setImmediate()', { method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Ada","age":36}' },
        (e, app) => app.use((req, res, next) => setImmediate(next), e.json()).post('/', json((req) => ({ name: req.body.name })))],
    ['express.urlencoded() behind a middleware that calls next() from fs.stat()', { method: 'POST', path: '/', headers: form, body: 'name=Ada' },
        (e, app) => app.use((req, res, next) => require('fs').stat(__filename, () => next()), e.urlencoded({ extended: false })).post('/', json((req) => req.body))],
    ['express.multipart(), a form of two fields', { method: 'POST', path: '/', headers: multipartForm, body: multipartBody },
        (e, app) => app.use(e.multipart().none()).post('/', json((req) => req.body))],
    ['express.multipart() behind a middleware that calls next() from setImmediate()', { method: 'POST', path: '/', headers: multipartForm, body: multipartBody },
        (e, app) => app.use((req, res, next) => setImmediate(next), e.multipart().none()).post('/', json((req) => req.body))],
];

/* the requests, for garbage.js */
if (require.main !== module) {
    module.exports = { CASES };
    return;
}

/* the server of one case */
if (process.argv[2] === '--serve') {
    const express = require(target);
    const app = express();
    CASES[Number(process.argv[3])][2](express, app, argument('--files'));
    const server = app.listen(0, '127.0.0.1', () => console.log(`listening ${server.address().port}`));
    /* exit() writes out what V8 printed last, a signal alone would lose it */
    process.on('SIGTERM', () => process.exit(0));
    return;
}

if (process.versions.bun) {
    console.log("tier-up: skipped, the flags are V8's");
    return;
}

/* the request, REQUESTS times over eight connections: rejects on an answer with another status than the first */
function load(port, { method = 'GET', path: url, headers = {}, body, status = 200 }) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    return new Promise((resolve, reject) => {
        let sent = 0, answered = 0;
        const next = () => {
            if (sent === REQUESTS) return;
            sent++;
            const req = http.request({ agent, port, host: '127.0.0.1', method, path: url, headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
                res.resume();
                res.on('end', () => {
                    if (res.statusCode !== status) return reject(new Error(`answered ${res.statusCode}, not ${status}`));
                    if (++answered === REQUESTS) resolve();
                    else next();
                });
            });
            req.on('error', reject);
            if (headers.Expect === undefined) req.end(body);
            else req.on('continue', () => req.end(body));
        };
        for (let i = 0; i < 8; i++) next();
    }).finally(() => agent.destroy());
}

async function one(index, files) {
    const [name, request] = CASES[index];
    const log = path.join(files, `ic-${index}.log`);
    const child = spawn(process.execPath, ['--trace-opt-verbose', '--trace-deopt', '--log-ic', `--logfile=${log}`, '--no-logfile-per-isolate',
        __filename, '--serve', String(index), '--target', target, '--files', files], { stdio: ['ignore', 'pipe', 'inherit'] });
    const delayed = new Map(), deoptimized = new Map();
    const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
    let rest = '';
    const listening = new Promise((resolve, reject) => {
        child.stdout.on('data', (chunk) => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop();
            for (const line of lines) {
                let m;
                if ((m = /^\[delaying optimization of (\S*), IC changed\]/.exec(line))) count(delayed, m[1] || '(anonymous)');
                else if ((m = /^\[bailout \(kind: [^,]*, reason: ([^)]*)\): begin\. deoptimizing \S+ <JSFunction (\S*)/.exec(line))) count(deoptimized, `${m[2] || '(anonymous)'} (${m[1]})`);
                else if ((m = /^listening (\d+)$/.exec(line))) resolve(Number(m[1]));
            }
        });
        child.on('exit', (code) => reject(new Error(`the server ended (${code})`)));
    });
    const worst = (map) => [...map].sort((a, b) => b[1] - a[1])[0] ?? ['none', 0];
    let error;
    try {
        await load(await listening, request);
    } catch (err) {
        error = err.message;
    }
    child.removeAllListeners('exit');
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
    await new Promise((resolve) => child.on('close', resolve));
    clearTimeout(kill);
    const [slow, times] = worst(delayed), [thrown, deopts] = worst(deoptimized);
    const [place, misses] = worst(missed(log));
    const problems = [];
    if (error) problems.push(error);
    if (times > REQUESTS / 2) problems.push(`${slow} was put off ${times} times in ${REQUESTS} requests`);
    if (deopts > DEOPTS) problems.push(`${thrown} was deoptimized ${deopts} times`);
    if (misses > REQUESTS / 4) problems.push(`${place} changed ${misses} times in ${REQUESTS} requests`);
    return { name, problems, note: `most put off: ${slow} ${times}, most deoptimized: ${thrown} ${deopts}, most changed: ${place} ${misses}` };
}

/* The changes of inline caches in a log of --log-ic, counted by place: "KeyedStoreIC in addKeyVal node:querystring:296:19
 * at 299:14 (key name)". A line of a cache is `type,pc,time,line,column,old state,new state,map,key,…`; the function
 * is the code that `pc` is in, of the `code-creation,kind,…,time,address,size,name,…` lines before it */
function missed(log) {
    const counts = new Map();
    let text;
    try {
        text = fs.readFileSync(log, 'latin1');
    } catch {
        return counts;
    }
    const codes = [], names = new Map();
    for (const line of text.split('\n')) {
        const fields = line.split(',');
        if (fields[0] === 'code-creation') {
            codes.push([Number(fields[4]), Number(fields[4]) + Number(fields[5]), fields[6]]);
            names.clear();
        } else if (/^(Keyed)?(Load|Store|Define)[A-Za-z]*IC$/.test(fields[0]) && fields.length > 8) {
            const pc = Number(fields[1]);
            let name = names.get(pc);
            if (name === undefined) {
                name = '(unknown code)';
                for (let i = codes.length - 1; i >= 0; i--) {
                    if (pc >= codes[i][0] && pc < codes[i][1]) {
                        name = codes[i][2];
                        break;
                    }
                }
                names.set(pc, name);
            }
            const place = `${fields[0]} in ${name} at ${fields[3]}:${fields[4]}${fields[8] ? ` (key ${fields[8]})` : ''}`;
            counts.set(place, (counts.get(place) ?? 0) + 1);
        }
    }
    return counts;
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-up-'));
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x'.repeat(1000));
    fs.writeFileSync(path.join(dir, 'file.txt.gz'), require('zlib').gzipSync('x'.repeat(1000)));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>index</p>');
    fs.writeFileSync(path.join(dir, 'view.tpl'), '');
    const only = argument('--only');
    const queue = CASES.map((entry, index) => index).filter((index) => !only || CASES[index][0].includes(only));
    const results = [];
    /* four servers at a time */
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (queue.length) {
            const index = queue.shift();
            results[index] = await one(index, dir);
        }
    }));
    fs.rmSync(dir, { recursive: true, force: true });
    let failed = 0;
    for (const result of results.filter(Boolean)) {
        if (result.problems.length) failed++;
        if (result.problems.length || process.argv.includes('--verbose')) console.log(`${result.problems.length ? 'FAIL' : 'ok  '} ${result.name}: ${result.problems.join('; ') || result.note}`);
    }
    console.log(`tier-up: ${failed ? 'FAIL' : 'PASS'}, ${results.filter(Boolean).length} requests ${REQUESTS} times each, ${failed} with a function that V8 does not get to optimize, node ${process.version}`);
    process.exit(failed ? 1 : 0);
})();
