/* The headers of a request read for the first time when its response is out: by a listener of 'finish', as a
 * logger reads them, and by a timer. The handlers set a type and end with res.end(), which read none of them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const read = (req) => ({
        agent: req.headers['user-agent'],
        get: req.get('X-Late'),
        names: Object.keys(req.headers).sort(),
        raw: req.rawHeaders.length,
        distinct: req.headersDistinct['x-late'],
        version: req.httpVersion,
        host: req.hostname,
    });
    app.get('/finish', (req, res) => {
        res.on('finish', () => t.record('at finish', read(req)));
        res.setHeader('Content-Type', 'text/plain');
        res.end('ended');
    });
    app.get('/timer', (req, res) => {
        setTimeout(() => t.record('by a timer', read(req)), 20);
        res.setHeader('Content-Type', 'text/plain');
        res.end('ended');
    });
    app.post('/body', (req, res) => {
        res.on('finish', () => t.record('at finish, with a body', read(req)));
        res.setHeader('Content-Type', 'text/plain');
        res.end('ended');
    });
    await t.listen(app);
    const headers = { 'User-Agent': 'late/1.0', 'X-Late': 'value' };
    await t.request({ path: '/finish', headers });
    await t.waitFor('at finish');
    await t.request({ path: '/timer', headers });
    await t.waitFor('by a timer');
    await t.request({ method: 'POST', path: '/body', headers, body: 'abc' });
    await t.waitFor('at finish, with a body');
};
