/* A Readable made from an iterable, and an object-mode-free generator stream, piped to res */
const { Readable } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/from', (req, res) => {
        res.type('text');
        Readable.from(['alpha ', 'beta ', 'gamma']).pipe(res);
    });
    app.get('/generator', (req, res) => {
        async function* gen() {
            for (let i = 0; i < 5; i++) {
                await new Promise((resolve) => setTimeout(resolve, 2));
                yield Buffer.from(`part ${i}\n`);
            }
        }
        res.set('Content-Type', 'text/plain');
        const stream = Readable.from(gen());
        stream.on('end', () => t.record('generator end'));
        stream.pipe(res);
    });
    await t.listen(app);
    await t.request({ path: '/from' });
    await t.request({ path: '/generator' });
};
