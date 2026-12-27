/* webpack-dev-middleware and webpack-hot-middleware: a bundle from memory before and after a change, its conditions and ranges, the events of the hot client */
const fs = require('fs');
const path = require('path');
const webpack = require('webpack');
const hotMiddleware = require('webpack-hot-middleware');
const express = require('express');

module.exports = async (t) => {
    const { default: devMiddleware } = await import('webpack-dev-middleware');
    const entry = t.file('src/index.js', "import { word } from './word.js';\nconsole.log(word);\n");
    t.file('src/word.js', '');
    /* makes word.js, each time it is asked for */
    const loader = t.file('loader.js', "module.exports = function () {\n    this.cacheable(false);\n    return `export const word = '${globalThis.word}';\\n`;\n};\n");
    globalThis.word = 'first';
    t.file('src/page.html', '<script src="/assets/main.js"></script>\n');
    const compiler = webpack({
        mode: 'development', devtool: false, context: t.dir, entry, output: { path: path.join(t.dir, 'out'), filename: 'main.js', publicPath: '/assets/' },
        watchOptions: { ignored: /./ }, module: { rules: [{ test: /word\.js$/, loader }] }, infrastructureLogging: { level: 'none' }, stats: 'none', cache: false, experiments: { futureDefaults: false },
        plugins: [{
            apply: ({ webpack: { sources, Compilation }, hooks }) => hooks.thisCompilation.tap('page', (compilation) => compilation.hooks.processAssets.tap({ name: 'page', stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
                compilation.emitAsset('index.html', new sources.RawSource(fs.readFileSync(path.join(t.dir, 'src/page.html'), 'utf8')));
            })),
        }],
    });
    const dev = devMiddleware(compiler, { publicPath: '/assets/', headers: { 'X-Dev': 'yes' }, etag: 'strong', lastModified: false });
    const app = express();
    app.use(dev);
    app.use(hotMiddleware(compiler, { log: (message) => t.record('hot', message.replace(/\d+ms/, 'n ms')), heartbeat: 60000 }));
    app.get('/page', (req, res, next) => {
        const { outputFileSystem } = res.locals.webpack.devMiddleware;
        outputFileSystem.readFile(path.join(t.dir, 'out/index.html'), (err, html) => (err ? next(err) : res.type('html').send(html)));
    });
    app.use((req, res) => res.status(404).send('none'));
    const locals = express();
    locals.use((req, res, next) => {
        res.locals.webpack = { devMiddleware: dev.context };
        next();
    });
    locals.use(app);
    await t.listen(locals);

    const built = new Promise((resolve) => {
        dev.waitUntilValid(resolve);
    });
    const { text, headers } = await t.request({ path: '/assets/main.js' });
    await built;
    t.record('bundle', text.includes("const word = 'first';"));
    await t.request({ path: '/assets/main.js', headers: { 'If-None-Match': headers.etag } });
    await t.request({ path: '/assets/main.js', headers: { Range: 'bytes=0-19' } });
    await t.request({ path: '/assets/main.js', headers: { Range: 'bytes=999999-' } });
    await t.request({ method: 'HEAD', path: '/assets/main.js' });
    for (const url of ['/assets/', '/page', '/assets/none.js', '/none']) await t.request({ path: url });
    await t.request({ method: 'POST', path: '/assets/main.js' });

    const client = t.connect();
    client.send({ path: '/__webpack_hmr', headers: { Accept: 'text/event-stream' } });
    await client.until('"action":"sync"');
    globalThis.word = 'second';
    dev.invalidate();
    await client.until('"action":"building"');
    await client.until('"action":"built"');
    const second = await t.request({ path: '/assets/main.js' });
    t.record('second bundle', second.text.includes("const word = 'second';"));
    client.abort();
    await new Promise((resolve) => {
        dev.close(resolve);
    });
};
