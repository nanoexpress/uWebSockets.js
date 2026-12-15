/* The content types that express.static and res.type give for many extensions */
const express = require('express');

module.exports = async (t) => {
    const exts = ['html', 'htm', 'js', 'mjs', 'cjs', 'css', 'json', 'map', 'txt', 'md', 'csv', 'xml', 'svg', 'png', 'jpg', 'gif', 'webp', 'avif',
        'ico', 'wasm', 'woff2', 'ttf', 'otf', 'pdf', 'zip', 'gz', 'mp4', 'webm', 'mp3', 'wav', 'webmanifest', 'jsonld', 'ts', 'unknownext'];
    for (const ext of exts) t.file(`public/file.${ext}`, 'x');
    t.file('public/noext', 'x');
    const app = express();
    app.use('/static', express.static('public'));
    app.get('/type/:ext', (req, res) => res.type(req.params.ext).end());
    await t.listen(app);
    for (const ext of exts) {
        await t.request({ path: `/static/file.${ext}` });
        await t.request({ path: `/type/${ext}` });
    }
    await t.request({ path: '/static/noext' });
};
