/* morgan logging what compression sends: the status and the length and encoding fields, sized and streamed */
const morgan = require('morgan');
const compression = require('compression');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(morgan(':method :url :status :res[content-length] :res[content-encoding] :res[transfer-encoding]', { stream: { write: (line) => t.record('log', line) } }));
    app.use(compression({ threshold: 100 }));
    app.get('/big', (req, res) => res.send('x'.repeat(5000)));
    app.get('/small', (req, res) => res.send('tiny'));
    app.get('/stream', (req, res) => {
        res.type('text');
        res.write('y'.repeat(3000));
        setTimeout(() => res.end('z'.repeat(3000)), 5);
    });
    await t.listen(app);
    const paths = ['/big', '/small', '/stream'];
    for (const [i, path] of paths.entries()) {
        await t.request({ path, headers: { 'Accept-Encoding': 'gzip' } });
        await t.waitFor('log', { count: i + 1 });
    }
};
