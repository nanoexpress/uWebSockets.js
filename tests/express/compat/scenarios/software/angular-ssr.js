/* Angular's server-side rendering as its CLI sets it up: an Express server with the files of the browser by express.static and the pages by
 * AngularNodeAppEngine. Angular's JIT compiler compiles the application, and its manifests stand here in place of the CLI's build */
const { once } = require('events');
const express = require('express');

module.exports = async (t) => {
    await import('@angular/compiler');
    const { Component, PendingTasks, REQUEST, REQUEST_CONTEXT, RESPONSE_INIT, inject, signal } = await import('@angular/core');
    const { HttpClient, provideHttpClient } = await import('@angular/common/http');
    const { bootstrapApplication } = await import('@angular/platform-browser');
    const { RouterOutlet, provideRouter } = await import('@angular/router');
    const ssr = await import('@angular/ssr');
    const { AngularNodeAppEngine, createNodeRequestHandler, writeResponseToNodeResponse } = await import('@angular/ssr/node');
    console.error = () => {}; /* Angular reports the failures below */

    const Home = Component({ selector: 'app-home', template: '<h1>Home</h1><p>{{ cookie }} {{ url }} {{ user }}</p>' })(class {
        cookie = inject(REQUEST).headers.get('cookie');
        url = inject(REQUEST).url;
        user = inject(REQUEST_CONTEXT).user;
    });
    const Items = Component({ selector: 'app-items', template: '<ul>@for (item of items(); track item) {<li>{{ item }}</li>}</ul>' })(class {
        items = signal([]);
        constructor() {
            inject(HttpClient).get(`http://127.0.0.1:${api.address().port}/api/items`).subscribe((items) => this.items.set(items));
        }
    });
    const Limited = Component({ selector: 'app-limited', template: '<p>Too many</p>' })(class {
        constructor() {
            const init = inject(RESPONSE_INIT);
            init.status = 429;
            init.headers.set('Retry-After', '30');
            init.headers.append('Set-Cookie', 'a=1; Path=/');
            init.headers.append('Set-Cookie', 'b=2; Path=/');
        }
    });
    const Slow = Component({ selector: 'app-slow', template: '<p>Slow</p>' })(class {
        constructor() {
            const { signal: left } = inject(REQUEST);
            inject(PendingTasks).run(() => new Promise((resolve) => left.addEventListener('abort', () => {
                t.record('the client left', left.aborted);
                resolve();
            })));
            t.record('rendering', true);
        }
    });
    const Fails = Component({ selector: 'app-fails', template: '' })(class {
        constructor() {
            throw new Error('not today');
        }
    });
    const App = Component({ selector: 'app-root', imports: [RouterOutlet], template: '<router-outlet />' })(class {});
    const routes = [
        { path: '', component: Home },
        { path: 'items', component: Items },
        { path: 'limited', component: Limited },
        { path: 'slow', component: Slow },
        { path: 'fails', component: Fails },
        { path: 'browser', component: Home },
        { path: 'old', redirectTo: 'items' },
    ];
    const { RenderMode } = ssr;
    const serverRoutes = [
        { path: 'browser', renderMode: RenderMode.Client },
        { path: 'items', renderMode: RenderMode.Server, headers: { 'Cache-Control': 'max-age=60' } },
        { path: '**', renderMode: RenderMode.Server },
    ];
    const page = '<!DOCTYPE html><html><head><title>App</title><base href="/"></head><body><app-root></app-root><script src="main.js" type="module"></script></body></html>';
    const asset = (text) => ({ size: text.length, hash: 'hash', text: async () => text });
    ssr.ɵsetAngularAppManifest({
        baseHref: '/', inlineCriticalCss: false, entryPointToBrowserMapping: {},
        assets: { 'index.server.html': asset(page), 'index.csr.html': asset(page) },
        bootstrap: async () => (context) => bootstrapApplication(App, {
            providers: [provideRouter(routes), provideHttpClient(), ssr.provideServerRendering(ssr.withRoutes(serverRoutes))],
        }, context),
    });
    ssr.ɵsetAngularAppEngineManifest({
        basePath: '/', allowedHosts: ['compat.test'], supportedLocales: { 'en-US': '' }, entryPoints: { '': async () => ssr },
    });

    t.file('browser/main.js', 'console.log("the browser\'s part");\n');
    const app = express();
    const angularApp = new AngularNodeAppEngine();
    app.get('/api/items', (req, res) => res.json(['one', 'two & three']));
    app.use(express.static(`${t.dir}/browser`, { maxAge: '1y', index: false, redirect: false }));
    app.use((req, res, next) => {
        angularApp.handle(req, { user: 'ada' })
            .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
            .catch(next);
    });
    /* the pages ask the application itself for their data */
    const api = app.listen(0, '127.0.0.1');
    await once(api, 'listening');
    await t.listen(createNodeRequestHandler(app));
    const html = { Accept: 'text/html' };
    await t.request({ path: '/', headers: { ...html, Cookie: 'theme=dark' } });
    await t.request({ path: '/?a=%20b', headers: html });
    await t.request({ path: '/items', headers: html });
    await t.request({ path: '/old', headers: html });
    await t.request({ path: '/limited', headers: html });
    await t.request({ path: '/browser', headers: html });
    await t.request({ path: '/fails', headers: html });
    await t.request({ path: '/nothing/here', headers: html });
    await t.request({ path: '/main.js' });
    await t.request({ path: '/main.js', headers: { Range: 'bytes=0-10' } });
    await t.request({ method: 'HEAD', path: '/', headers: html });
    await t.request({ method: 'POST', path: '/', headers: { ...html, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1&b=2' });
    await t.request({ path: '/', host: 'other.test', headers: html });
    const leaving = await t.connect();
    const rendering = t.waitFor('rendering');
    const left = t.waitFor('the client left');
    await leaving.send({ path: '/slow', headers: html });
    await rendering;
    leaving.abort();
    await left;
    api.close();
};
