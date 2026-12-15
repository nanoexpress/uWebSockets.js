/* Methods beyond GET and POST: routes for them, app.all, and how they arrive in req.method */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.patch('/r', (req, res) => res.send('patch'));
    app.purge('/r', (req, res) => res.send('purge'));
    app.propfind('/r', (req, res) => res.status(207).send('propfind'));
    app.search('/r', (req, res) => res.send('search'));
    app.query('/r', express.text({ type: '*/*' }), (req, res) => res.send(`query ${req.body}`));
    app.all('/any', (req, res) => res.send(`any ${req.method}`));
    await t.listen(app);
    for (const method of ['PATCH', 'PURGE', 'PROPFIND', 'SEARCH', 'MKCOL', 'LOCK', 'UNLINK', 'REPORT', 'M-SEARCH']) {
        await t.request({ method, path: '/r' });
    }
    await t.request({ method: 'QUERY', path: '/r', headers: { 'Content-Type': 'text/plain' }, body: 'q=1' });
    for (const method of ['DELETE', 'PUT', 'NOTIFY', 'SUBSCRIBE', 'MOVE', 'COPY']) await t.request({ method, path: '/any' });
};
