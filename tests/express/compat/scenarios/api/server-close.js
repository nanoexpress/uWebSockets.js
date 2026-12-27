/* server.close with a callback, closing twice, and the close event */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('up'));
    const server = await t.listen(app);
    await t.request({ path: '/' });
    server.on('close', () => t.record('close event'));
    await new Promise((resolve) => {
        const returned = server.close((err) => {
            t.record('close callback', err ? err.code : 'no error');
            resolve();
        });
        t.record('close returns the server', returned === server);
        t.record('listening after close()', server.listening);
    });
    await new Promise((resolve) => server.close((err) => {
        t.record('second close callback', err ? err.code : 'no error');
        resolve();
    }));
    t.record('address after close', server.address());
    const r = await t.request({ path: '/', timeout: 500 });
    t.record('request after close', r.error ? 'refused' : r.status);
};
