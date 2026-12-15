/* res.sendFile and res.download with their options, callbacks and errors */
const express = require('express');

module.exports = async (t) => {
    t.file('files/report.pdf', '%PDF-1.4 not really');
    t.file('files/notes.txt', 'some notes');
    t.file('files/.env', 'SECRET=1');
    const app = express();
    const root = `${t.dir}/files`;
    app.get('/send', (req, res) => res.sendFile('notes.txt', { root, headers: { 'X-Sent': 'yes' }, maxAge: 60000 }, (err) => t.record('send callback', err ? err.message : 'ok')));
    app.get('/relative', (req, res, next) => {
        try {
            res.sendFile('files/notes.txt');
        } catch (err) {
            t.record('relative path', err.message);
            next();
        }
    });
    app.get('/missing', (req, res) => res.sendFile('nope.txt', { root }, (err) => {
        t.record('missing callback', { code: err.code, status: err.status, statusCode: err.statusCode });
        res.status(err.status).send('custom 404');
    }));
    app.get('/dotfile', (req, res, next) => res.sendFile('.env', { root }, (err) => next(err)));
    app.get('/download', (req, res) => res.download(`${root}/report.pdf`));
    app.get('/download-name', (req, res) => res.download(`${root}/report.pdf`, 'Résumé 2026.pdf', { headers: { 'X-Dl': '1' } }, (err) => t.record('download callback', err ? err.message : 'ok')));
    app.get('/attachment', (req, res) => res.attachment('data.csv').send('a,b'));
    app.use((err, req, res, next) => res.status(err.status || 500).send(`error ${err.status} ${err.code}`));
    await t.listen(app);
    for (const path of ['/send', '/relative', '/missing', '/dotfile', '/download', '/download-name', '/attachment']) await t.request({ path });
    await t.waitFor('download callback');
};
