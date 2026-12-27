/* express-fileupload: req.files, mv to disk, several files, limits and abortOnLimit */
const fs = require('fs');
const path = require('path');
const fileUpload = require('express-fileupload');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/up', fileUpload());
    app.use('/limited', fileUpload({ limits: { fileSize: 8 }, abortOnLimit: true }));
    app.use('/nested', fileUpload({ parseNested: true }));
    app.post('/up', async (req, res) => {
        const doc = req.files.doc;
        await doc.mv(path.join(t.dir, 'saved.txt'));
        res.json({ name: doc.name, size: doc.size, mimetype: doc.mimetype, md5: doc.md5, truncated: doc.truncated, saved: fs.readFileSync(path.join(t.dir, 'saved.txt'), 'utf8'), body: req.body, many: Array.isArray(req.files.many) ? req.files.many.map((f) => f.name) : null });
    });
    app.post('/limited', (req, res) => res.json({ size: req.files && req.files.f.size }));
    app.post('/nested', (req, res) => res.json(req.body));
    await t.listen(app);
    const send = (route, parts) => {
        const form = t.multipart(parts);
        return t.request({ method: 'POST', path: route, headers: { 'Content-Type': form.contentType }, body: form.body });
    };
    await send('/up', [{ name: 'doc', filename: 'doc.txt', type: 'text/plain', data: 'document body' }, { name: 'many', filename: 'm1.txt', data: '1' }, { name: 'many', filename: 'm2.txt', data: '2' }, { name: 'note', value: 'hi' }]);
    await send('/limited', [{ name: 'f', filename: 'f.txt', data: 'small' }]);
    await send('/limited', [{ name: 'f', filename: 'f.txt', data: 'far too large for the limit' }]);
    await send('/nested', [{ name: 'user[name]', value: 'ada' }, { name: 'user[langs][0]', value: 'js' }]);
};
