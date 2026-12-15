/* morgan's predefined formats written to a stream, for a page, a 404, an error and a streamed answer */
const morgan = require('morgan');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'production');
    for (const format of ['combined', 'common', 'dev', 'short', 'tiny']) {
        app.use(morgan(format, { stream: { write: (line) => t.record(format, line) } }));
    }
    app.get('/', (req, res) => res.send('hello'));
    app.get('/error', () => { throw new Error('x'); });
    app.get('/stream', (req, res) => { res.write('a'); setTimeout(() => res.end('b'), 5); });
    await t.listen(app);
    for (const path of ['/', '/missing', '/error', '/stream']) {
        const c = t.connect();
        c.send({ path, headers: { 'User-Agent': 'compat-client/1.0', Referer: 'http://ref.example/' } });
        await c.response();
        await t.waitFor('tiny', { count: ['/', '/missing', '/error', '/stream'].indexOf(path) + 1 });
        c.abort();
    }
};
