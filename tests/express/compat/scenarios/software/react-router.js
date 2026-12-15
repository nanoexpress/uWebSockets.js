/* @react-router/express with a small build: pages with loaders, data requests, an action that redirects with a cookie, resource routes, errors, a client that leaves */
const express = require('express');
const { PassThrough } = require('stream');

module.exports = async (t) => {
    t.captureConsole();
    const { createElement: h, Suspense } = await import('react');
    const { renderToPipeableStream } = await import('react-dom/server');
    const { Await, Links, Meta, Outlet, RouterContextProvider, Scripts, ServerRouter, createContext, data, redirect, useActionData, useLoaderData, useRouteError } = await import('react-router');
    const { createReadableStreamFromReadable } = await import('@react-router/node');
    const { createRequestHandler } = await import('@react-router/express');

    const userContext = createContext();

    /* what entry.server.node.tsx of the framework does */
    const handleRequest = (request, status, headers, routerContext) => new Promise((resolve, reject) => {
        const { pipe } = renderToPipeableStream(h(ServerRouter, { context: routerContext, url: request.url }), {
            onShellReady() {
                const body = new PassThrough();
                headers.set('Content-Type', 'text/html');
                resolve(new Response(createReadableStreamFromReadable(body), { headers, status }));
                pipe(body);
            },
            onShellError: reject,
            onError: (err) => t.record('render error', err.message),
        });
    });
    const routes = {
        root: {
            path: '',
            module: {
                default: () => h('html', null, h('head', null, h(Meta), h(Links)), h('body', null, h(Outlet), h(Scripts))),
                ErrorBoundary: () => {
                    const error = useRouteError();
                    return h('html', null, h('body', null, h('p', null, error.status ? `${error.status} ${error.data}` : error.message)));
                },
            },
        },
        index: { parentId: 'root', index: true, module: { default: () => h('h1', null, useLoaderData().title), loader: ({ request, context }) => ({ title: 'Home', url: request.url, user: context.get(userContext) }), meta: () => [{ title: 'Home' }], headers: () => ({ 'Cache-Control': 'max-age=60' }) } },
        item: {
            parentId: 'root',
            path: 'items/:id',
            module: {
                default: () => h('p', null, `Item ${useLoaderData().id}`),
                loader: ({ params }) => {
                    if (params.id === '0') throw data('no item', { status: 404, headers: { 'X-Missing': 'item' } });
                    if (params.id === 'x') throw new Error('loader failed');
                    return data({ id: params.id }, { headers: { 'X-Item': params.id } });
                },
            },
        },
        later: { parentId: 'root', path: 'later', module: { default: () => h(Suspense, { fallback: h('p', null, 'Loading') }, h(Await, { resolve: useLoaderData().value }, (value) => h('p', null, value))), loader: () => ({ value: t.sleep(20).then(() => 'came later') }) } },
        login: {
            parentId: 'root',
            path: 'login',
            module: {
                default: () => h('form', { method: 'post' }, useActionData()?.error),
                action: async ({ request }) => {
                    const form = await request.formData();
                    if (form.get('name') !== 'ann') return data({ error: 'who?' }, { status: 400 });
                    return redirect('/', { headers: [['Set-Cookie', 'a=1; HttpOnly'], ['Set-Cookie', 'b=2']] });
                },
            },
        },
        report: { path: 'report.csv', module: { loader: () => new Response(new Blob(['a;b\n', '1;2\n']).stream(), { headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="report.csv"' } }) } },
        echo: { path: 'echo', module: { action: async ({ request }) => Response.json({ method: request.method, type: request.headers.get('content-type'), text: await request.text() }, { status: 202, statusText: 'Taken' }) } },
        events: {
            path: 'events',
            module: {
                loader: ({ request }) => {
                    request.signal.addEventListener('abort', () => t.record('loader aborted'));
                    return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('data: first\n\n')) }), { headers: { 'Content-Type': 'text/event-stream' } });
                },
            },
        },
    };
    const manifest = {};
    for (const [id, route] of Object.entries(routes)) {
        route.id = id;
        manifest[id] = {
            id, parentId: route.parentId, path: route.path, index: route.index, module: `/assets/${id}.js`, imports: [], css: [],
            hasAction: !!route.module.action, hasLoader: !!route.module.loader, hasClientAction: false, hasClientLoader: false, hasClientMiddleware: false, hasErrorBoundary: !!route.module.ErrorBoundary, hasDefaultExport: !!route.module.default,
        };
    }
    const build = {
        entry: { module: { default: handleRequest, handleError: (err) => t.record('handleError', err.message ?? err) } }, routes,
        assets: { entry: { imports: [], module: '/assets/entry.js' }, routes: manifest, url: '/assets/manifest.js', version: '1' },
        publicPath: '/', assetsBuildDirectory: 'build/client', future: {}, ssr: true, isSpaMode: false, prerender: [], basename: '/', routeDiscovery: { mode: 'initial' },
    };
    const app = express();
    app.disable('x-powered-by');
    app.use('/assets', express.static(t.dir, { fallthrough: false }));
    app.use(createRequestHandler({ build, mode: 'production', getLoadContext: (req) => new RouterContextProvider(new Map([[userContext, req.get('X-User') ?? null]])) }));
    app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));
    await t.listen(app);

    await t.request({ path: '/', headers: { 'X-User': 'ann' } });
    for (const path of ['/items/1', '/items/0', '/items/x', '/later', '/none', '/report.csv', '/assets/none.js', '/_root.data', '/items/1.data', '/later.data']) await t.request({ path });
    await t.request({ method: 'HEAD', path: '/items/1' });
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
    await t.request({ method: 'POST', path: '/login', headers: form, body: 'name=ann' });
    await t.request({ method: 'POST', path: '/login', headers: form, body: 'name=bob' });
    await t.request({ method: 'POST', path: '/login.data', headers: form, body: ['name=', { delay: 10 }, 'ann'] });
    await t.request({ method: 'PUT', path: '/echo', headers: { 'Content-Type': 'text/plain' }, body: 'x'.repeat(100000) });
    const client = t.connect();
    client.send({ path: '/events' });
    await client.until('first');
    client.abort();
    await t.waitFor('loader aborted');
};
