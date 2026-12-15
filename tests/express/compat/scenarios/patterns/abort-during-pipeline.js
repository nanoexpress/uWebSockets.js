/* The client leaves while stream.pipeline feeds the response: the source is destroyed, the callback has the error */
const { Readable, pipeline } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        let pushed = false;
        const source = new Readable({
            read() {
                if (pushed) return;
                pushed = true;
                this.push('first piece\n');
            },
        });
        source.on('close', () => t.record('source closed', { destroyed: source.destroyed }));
        pipeline(source, res, (err) => t.record('pipeline callback', err ? err.code : null));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/' });
    await c.until('first piece');
    c.abort();
    await t.waitFor('pipeline callback');
    await t.waitFor('source closed');
};
