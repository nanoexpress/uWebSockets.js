/* What a handler still does after res.sendFile() or next() returned: the file is looked up meanwhile, however small it is
 * and whether it is in memory or not, so what is set then is in the response */
const express = require('express');

const LATER = {
    now: (fn) => fn(),
    tick: (fn) => process.nextTick(fn),
    promise: (fn) => Promise.resolve().then(fn),
};

module.exports = async (t) => {
    t.file('public/small.txt', 'small');
    t.file('public/large.txt', 'x'.repeat(100000));
    const app = express();
    app.get('/:later/send/:file', (req, res) => {
        res.sendFile(req.params.file, { root: `${t.dir}/public` }, (err) => {
            t.record(req.url, err ? err.code : 'sent');
            if (err) res.send('no such file');
        });
        t.record('headers sent within the call', res.headersSent);
        LATER[req.params.later](() => res.status(203).set('X-After', req.params.later));
    });
    app.use('/:later/static', (req, res, next) => {
        next();
        LATER[req.params.later](() => res.set('X-After', req.params.later));
    }, express.static('public'), (req, res) => res.send('no such file'));
    await t.listen(app);
    for (const later of Object.keys(LATER)) {
        for (const file of ['small.txt', 'large.txt', 'missing.txt']) {
            /* twice: the second time what the file system was asked is in memory */
            for (const path of [`/${later}/send/${file}`, `/${later}/static/${file}`]) {
                await t.request({ path });
                await t.request({ path });
            }
        }
        await t.request({ method: 'HEAD', path: `/${later}/send/small.txt` });
        await t.request({ path: `/${later}/send/small.txt`, headers: { 'If-None-Match': '*' } });
    }
};
