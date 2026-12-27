/* Vite in middleware mode, as its SSR guide has it: the page rendered from modules of the project, the modules transformed for the browser,
 * styles, static files and their ranges, errors in the template and in a module */
const express = require('express');

module.exports = async (t) => {
    const { createServer } = await import('vite');
    t.file('project/index.html', '<!DOCTYPE html>\n<html>\n  <head><title>App</title></head>\n  <body><div id="app"><!--ssr-outlet--></div><script type="module" src="/src/main.js"></script></body>\n</html>\n');
    t.file('project/src/main.js', "import './style.css';\nimport { title } from './shared.js';\nimport data from './data.json';\ndocument.title = title + data.n + import.meta.env.MODE;\n");
    t.file('project/src/shared.js', "export const title = 'Shared';\n");
    t.file('project/src/data.json', '{ "n": 1 }');
    t.file('project/src/style.css', 'body { color: red; }\n');
    t.file('project/src/broken.js', "import { title } from './shared.js';\nexport const = title;\n");
    t.file('project/src/entry-server.js', [
        "import { title } from './shared.js';",
        'export async function render(url) {',
        "    if (url === '/fails') throw new Error('render failed');",
        '    return `<h1>${title} ${url}</h1>`;',
        '}',
    ].join('\n'));
    t.file('project/public/robots.txt', 'User-agent: *\n');
    const root = `${t.dir}/project`;
    const vite = await createServer({
        root, configFile: false, envDir: false, cacheDir: `${t.dir}/cache`, appType: 'custom', logLevel: 'silent', clearScreen: false,
        server: { middlewareMode: true, allowedHosts: ['compat.test'], hmr: false, ws: false, watch: null, preTransformRequests: false },
        optimizeDeps: { noDiscovery: true, include: [] },
        plugins: [{ name: 'title', transformIndexHtml: (html, { originalUrl }) => html.replace('<title>App', `<title>App ${originalUrl}`) }],
    });
    const fs = require('fs');
    const app = express();
    app.get('/api', (req, res) => res.json({ api: true }));
    app.use(vite.middlewares);
    app.use('*all', async (req, res, next) => {
        const url = req.originalUrl;
        try {
            const template = await vite.transformIndexHtml(url, fs.readFileSync(`${root}/index.html`, 'utf8'), url);
            const { render } = await vite.ssrLoadModule('/src/entry-server.js');
            const html = template.replace('<!--ssr-outlet-->', await render(url));
            res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
        } catch (err) {
            vite.ssrFixStacktrace(err);
            next(err);
        }
    });
    app.use((err, req, res, next) => res.status(500).send(err.message));
    await t.listen(app);
    const module = { Accept: '*/*', 'Sec-Fetch-Dest': 'script' };
    await t.request({ path: '/', headers: { Accept: 'text/html' } });
    await t.request({ path: '/page?a=1', headers: { Accept: 'text/html' } });
    await t.request({ path: '/fails', headers: { Accept: 'text/html' } });
    await t.request({ path: '/api' });
    await t.request({ path: '/', host: 'other.test' });
    const shared = await t.request({ path: '/src/shared.js', headers: module });
    await t.request({ path: '/src/shared.js', headers: { ...module, 'If-None-Match': shared.headers.etag } });
    await t.request({ path: '/src/data.json?import', headers: module });
    await t.request({ path: '/src/style.css', headers: { Accept: 'text/css,*/*', 'Sec-Fetch-Dest': 'style' } });
    await t.request({ path: '/robots.txt' });
    await t.request({ path: '/robots.txt', headers: { Range: 'bytes=0-9' } });
    await t.request({ path: '/src/none.js', headers: module });
    await t.request({ path: '/src/broken.js', headers: module });
    await t.request({ path: '/src/shared.js', headers: { ...module, Origin: 'http://localhost:3000' } });
    const main = await t.request({ path: '/src/main.js', headers: module });
    t.record('imports of main.js', [...main.text.matchAll(/(?:from|import) "([^"]+)"/g)].map((match) => match[1]));
    await vite.close();
};
