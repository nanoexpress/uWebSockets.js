/* res.end twice, write after end, end with a callback, and their events */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/end-twice', (req, res) => {
        res.on('error', (err) => t.record('error event', err.code));
        res.end('once', () => t.record('end callback'));
        const second = res.end('twice');
        t.record('second end returns res', second === res);
        res.end(() => t.record('third end callback (no data)'));
    });
    app.get('/write-after-end', (req, res) => {
        res.on('error', (err) => t.record('error event', err.code));
        res.end('done');
        const result = res.write('more', (err) => t.record('write callback', err ? err.code : null));
        t.record('write after end returns', result);
    });
    app.get('/end-empty', (req, res) => {
        res.on('finish', () => t.record('finish', { writableFinished: res.writableFinished, finished: res.finished }));
        t.record('before end', { writableEnded: res.writableEnded, finished: res.finished });
        res.end();
        t.record('after end', { writableEnded: res.writableEnded, finished: res.finished });
    });
    await t.listen(app);
    for (const path of ['/end-twice', '/write-after-end', '/end-empty']) {
        const c = t.connect();
        c.send({ path });
        await c.response();
        await t.sleep(20);
        c.abort();
    }
};
