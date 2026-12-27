/* The etag setting in each mode, with If-None-Match, HEAD and a body large enough for hashing */
const express = require('express');

module.exports = async (t) => {
    const modes = { weak: 'weak', strong: 'strong', off: false, on: true, custom: (body, encoding) => `"custom-${body.length}-${encoding}"` };
    for (const [name, mode] of Object.entries(modes)) {
        const app = express();
        app.set('etag', mode);
        app.get('/', (req, res) => res.send('x'.repeat(2000)));
        app.get('/json', (req, res) => res.json({ mode: name }));
        await t.listen(app);
        const r = await t.request({ path: '/' });
        if (r.headers.etag) await t.request({ path: '/', headers: { 'If-None-Match': r.headers.etag } });
        await t.request({ path: '/json' });
        await t.request({ method: 'HEAD', path: '/json' });
    }
};
