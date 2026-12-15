/* fs.createReadStream piped to the response, with and without Content-Length */
const fs = require('fs');
const express = require('express');

module.exports = async (t) => {
    const file = t.file('data.txt', 'line\n'.repeat(5000));
    const app = express();
    app.get('/plain', (req, res) => {
        res.type('text/plain');
        fs.createReadStream(file).pipe(res);
    });
    app.get('/sized', (req, res) => {
        res.set({ 'Content-Type': 'text/plain', 'Content-Length': fs.statSync(file).size });
        const stream = fs.createReadStream(file);
        stream.on('end', () => t.record('read stream end'));
        res.on('finish', () => t.record('finish'));
        stream.pipe(res);
    });
    await t.listen(app);
    await t.request({ path: '/plain' });
    const c = t.connect();
    c.send({ path: '/sized' });
    await c.response();
    await t.waitFor('finish');
};
