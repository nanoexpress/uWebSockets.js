/* serve-index: directory listings as HTML, JSON and text, hidden files, a filter, with express.static */
const serveIndex = require('serve-index');
const express = require('express');

module.exports = async (t) => {
    t.file('public/a.txt', 'a');
    t.file('public/b.json', '{}');
    t.file('public/.secret', 's');
    t.file('public/sub/c.html', '<p>c</p>');
    const app = express();
    app.use('/files', express.static('public'), serveIndex('public', { icons: false }));
    app.use('/all', serveIndex('public', { hidden: true, view: 'details', filter: (name) => !name.endsWith('.json') }));
    await t.listen(app);
    for (const accept of ['text/html', 'application/json', 'text/plain']) await t.request({ path: '/files/', headers: { Accept: accept } });
    await t.request({ path: '/files/sub/', headers: { Accept: 'application/json' } });
    await t.request({ path: '/files/a.txt' });
    await t.request({ path: '/files/sub', headers: { Accept: 'text/plain' } });
    await t.request({ path: '/all/', headers: { Accept: 'text/plain' } });
    await t.request({ method: 'POST', path: '/files/' });
};
