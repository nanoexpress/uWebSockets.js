/* stream.pipeline to the response: its callback, on success and when the source fails midway */
const { pipeline, Readable } = require('stream');
const zlib = require('zlib');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/ok', (req, res) => {
        res.set({ 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
        pipeline(Readable.from(['a'.repeat(1000), 'b'.repeat(1000)]), zlib.createGzip(), res, (err) => t.record('pipeline ok callback', err === undefined ? 'no error' : err));
    });
    app.get('/fails', (req, res) => {
        const source = new Readable({ read() {} });
        res.type('text/plain');
        pipeline(source, res, (err) => {
            t.record('pipeline fails callback', { message: err && err.message, destroyed: res.destroyed, writableEnded: res.writableEnded });
        });
        source.push('first part;');
        setTimeout(() => source.destroy(new Error('source broke')), 30);
    });
    await t.listen(app);
    await t.request({ path: '/ok' });
    await t.waitFor('pipeline ok callback');
    await t.request({ path: '/fails' });
    await t.waitFor('pipeline fails callback');
};
