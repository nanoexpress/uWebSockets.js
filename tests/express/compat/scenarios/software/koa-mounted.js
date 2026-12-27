/* A Koa application mounted in Express: each kind of body, streams, errors, cookies, redirects, a 404 of its own, the response handled by hand */
const { Readable } = require('stream');
const Koa = require('koa');
const express = require('express');

module.exports = async (t) => {
    const koa = new Koa({ keys: ['key'], proxy: true });
    koa.on('error', (err, ctx) => t.record('koa error', { message: err.message, path: ctx?.path }));
    koa.use(async (ctx, next) => {
        await next();
        ctx.set('X-Response-Time', '1ms');
    });
    koa.use(async (ctx) => {
        switch (ctx.path) {
            case '/text': ctx.body = 'text'; break;
            case '/html': ctx.body = '<p>html</p>'; break;
            case '/json': ctx.body = { url: ctx.url, originalUrl: ctx.originalUrl, query: ctx.query, ip: ctx.ip, host: ctx.host, secure: ctx.secure, type: ctx.request.type }; break;
            case '/buffer': ctx.body = Buffer.from([1, 2, 3]); break;
            case '/stream': ctx.body = Readable.from(['one ', 'two ', 'three']); ctx.type = 'text/plain'; break;
            case '/stream-error': ctx.body = new Readable({ read() { this.destroy(new Error('stream failed')); } }); break;
            case '/web': ctx.body = new Response('web response', { status: 202, headers: { 'X-Web': '1' } }); break;
            case '/null': ctx.body = null; break;
            case '/created': ctx.status = 201; break;
            case '/cookies': ctx.cookies.set('a', 'b', { signed: true }); ctx.body = ctx.cookies.get('c', { signed: false }) ?? 'none'; break;
            case '/redirect': ctx.redirect('/koa/text'); break;
            case '/etag': ctx.body = 'fresh'; ctx.etag = 'v1'; ctx.status = ctx.fresh ? 304 : 200; break;
            case '/throw': ctx.throw(418, 'teapot', { headers: { 'X-Tea': 'green' } }); break;
            case '/error': throw new Error('unexpected');
            case '/by-hand': ctx.respond = false; ctx.res.statusCode = 203; ctx.res.end('by hand'); break;
            case '/echo': {
                const pieces = [];
                for await (const piece of ctx.req) pieces.push(piece);
                ctx.body = { length: ctx.request.length, text: Buffer.concat(pieces).toString() };
                break;
            }
        }
    });
    const app = express();
    app.use((req, res, next) => {
        res.set('X-Outer', 'express');
        next();
    });
    app.use('/koa', koa.callback());
    app.get('/', (req, res) => res.send('express'));
    await t.listen(app);
    for (const path of ['/text', '/html', '/json?a=1&a=2', '/buffer', '/stream', '/stream-error', '/web', '/null', '/created', '/redirect', '/throw', '/error', '/by-hand', '/none']) await t.request({ path: `/koa${path}` });
    await t.request({ path: '/koa/cookies', headers: { Cookie: 'c=d' } });
    await t.request({ path: '/koa/etag', headers: { 'If-None-Match': '"v1"' } });
    await t.request({ method: 'HEAD', path: '/koa/text' });
    await t.request({ path: '/koa/json', headers: { 'X-Forwarded-For': '10.0.0.1', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'proxy.test' } });
    await t.request({ method: 'POST', path: '/koa/echo', headers: { 'Content-Type': 'text/plain' }, body: ['first ', { delay: 10 }, 'second'] });
    await t.request({ path: '/' });
};
