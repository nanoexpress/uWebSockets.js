/* Applications written for the Request and Response of fetch, or on their own event, mounted in an Express application by the adapters they have
 * for Node: h3 2 (by srvx) and h3 1, which Nitro and Nuxt run on, and Hono */
const express = require('express');
const h3v1 = require('h3-1');

const pieces = (t) => {
    let n = 0;
    return new ReadableStream({
        async pull(controller) {
            await t.sleep(5);
            if (n === 3) controller.close();
            else controller.enqueue(new TextEncoder().encode(`piece ${n++}\n`));
        },
    });
};
/* a body that does not end before the client leaves */
const endless = (cancel) => new ReadableStream({
    start(controller) {
        controller.enqueue(new TextEncoder().encode('first\n'));
    },
    cancel,
});

module.exports = async (t) => {
    const h3 = await import('h3/node');
    const { Hono } = await import('hono');
    const { getCookie, setCookie } = await import('hono/cookie');
    const { streamSSE } = await import('hono/streaming');
    const { getRequestListener } = await import('@hono/node-server');
    const left = (name) => () => t.record(`the client of ${name} left`, true);
    const app = express();

    const two = new h3.H3();
    two.get('/hello/:name', (event) => ({
        name: h3.getRouterParam(event, 'name'), query: h3.getQuery(event), host: event.url.host, theme: h3.getCookie(event, 'theme'),
    }));
    two.post('/json', async (event) => {
        h3.setCookie(event, 'a', '1');
        h3.setCookie(event, 'b', '2');
        event.res.status = 201;
        return h3.readBody(event);
    });
    two.post('/length', async (event) => `read ${(await event.req.arrayBuffer()).byteLength}`);
    two.get('/pieces', () => pieces(t));
    two.get('/endless', () => endless(left('h3')));
    two.get('/events', (event) => {
        const events = h3.createEventStream(event);
        events.push('one').then(() => events.push({ event: 'named', data: 'two' })).then(() => events.close());
        return events.send();
    });
    two.get('/old', () => h3.redirect('/h3/hello/ada'));
    two.get('/teapot', () => {
        throw new h3.HTTPError({ status: 418, statusText: 'A Teapot', data: { tea: true } });
    });
    app.use('/h3', h3.toNodeHandler(two));

    const one = h3v1.createRouter();
    one.get('/hello/:name', h3v1.eventHandler((event) => ({
        name: h3v1.getRouterParam(event, 'name'), query: h3v1.getQuery(event), host: h3v1.getRequestURL(event).host,
        theme: h3v1.getCookie(event, 'theme'), ip: h3v1.getRequestIP(event),
    })));
    one.post('/json', h3v1.eventHandler(async (event) => {
        h3v1.setCookie(event, 'a', '1');
        h3v1.setCookie(event, 'b', '2');
        h3v1.setResponseStatus(event, 201);
        return h3v1.readBody(event);
    }));
    one.post('/length', h3v1.eventHandler(async (event) => `read ${(await h3v1.readRawBody(event, false)).length}`));
    one.get('/pieces', h3v1.eventHandler(() => pieces(t)));
    one.get('/endless', h3v1.eventHandler((event) => {
        event.node.res.once('close', left('h3-1'));
        return endless();
    }));
    one.get('/events', h3v1.eventHandler((event) => {
        const events = h3v1.createEventStream(event);
        events.push('one').then(() => events.push({ event: 'named', data: 'two' })).then(() => events.close());
        return events.send();
    }));
    one.get('/old', h3v1.eventHandler((event) => h3v1.sendRedirect(event, '/h3-1/hello/ada')));
    one.get('/teapot', h3v1.eventHandler(() => {
        throw h3v1.createError({ statusCode: 418, statusMessage: 'A Teapot', data: { tea: true } });
    }));
    app.use('/h3-1', h3v1.toNodeListener(h3v1.createApp().use(one)));

    const hono = new Hono().basePath('/hono');
    hono.get('/hello/:name', (c) => c.json({ name: c.req.param('name'), query: c.req.query(), host: new URL(c.req.url).host, theme: getCookie(c, 'theme') }));
    hono.post('/json', async (c) => {
        setCookie(c, 'a', '1');
        setCookie(c, 'b', '2');
        return c.json(await c.req.json(), 201);
    });
    hono.post('/length', async (c) => c.text(`read ${(await c.req.arrayBuffer()).byteLength}`));
    hono.get('/pieces', (c) => c.body(pieces(t)));
    hono.get('/endless', (c) => c.body(endless(left('hono'))));
    hono.get('/events', (c) => streamSSE(c, async (events) => {
        await events.writeSSE({ data: 'one' });
        await events.writeSSE({ event: 'named', data: 'two' });
    }));
    hono.get('/old', (c) => c.redirect('/hono/hello/ada'));
    hono.get('/teapot', (c) => c.json({ tea: true }, 418));
    app.all('/hono/*rest', getRequestListener(hono.fetch, { overrideGlobalObjects: false }));
    app.use((req, res) => res.status(404).send('of Express'));
    await t.listen(app);

    for (const mount of ['h3', 'h3-1', 'hono']) {
        await t.request({ path: `/${mount}/hello/ada?a=1&a=2&b=%20`, headers: { Cookie: 'theme=dark' } });
        await t.request({ method: 'POST', path: `/${mount}/json`, headers: { 'Content-Type': 'application/json' }, body: '{"n":[1,2]}' });
        await t.request({ method: 'POST', path: `/${mount}/length`, headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(200000, 'x') });
        await t.request({ method: 'POST', path: `/${mount}/length`, headers: { 'Content-Type': 'text/plain' }, chunked: true, body: ['in ', 'three ', 'parts'] });
        await t.request({ path: `/${mount}/pieces` });
        await t.request({ path: `/${mount}/events` });
        await t.request({ path: `/${mount}/old` });
        await t.request({ path: `/${mount}/teapot` });
        await t.request({ path: `/${mount}/nothing` });
        await t.request({ method: 'HEAD', path: `/${mount}/hello/ada` });
        const leaving = await t.connect();
        const noticed = t.waitFor(`the client of ${mount} left`);
        await leaving.send({ path: `/${mount}/endless` });
        await leaving.until('first');
        leaving.abort();
        await noticed;
    }
};
