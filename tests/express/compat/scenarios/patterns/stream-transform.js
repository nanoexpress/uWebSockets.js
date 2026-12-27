/* readable -> Transform -> res, the transform upper-casing and counting */
const { Readable, Transform } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        let count = 0;
        const upper = new Transform({
            transform(chunk, encoding, callback) {
                count++;
                callback(null, chunk.toString().toUpperCase());
            },
            flush(callback) {
                this.push(`\n${count} chunks`);
                callback();
            },
        });
        res.type('text/plain');
        res.on('finish', () => t.record('finish', count));
        Readable.from(['one ', 'two ', 'three']).pipe(upper).pipe(res);
    });
    await t.listen(app);
    await t.request({ path: '/' });
    await t.waitFor('finish');
};
