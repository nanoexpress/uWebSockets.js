/* connect-busboy, express-formidable and connect-multiparty: fields and files parsed from the request as a stream or before the route, limits, a body that breaks off, a client that leaves */
const fs = require('fs');
const busboy = require('connect-busboy');
const formidable = require('express-formidable');
const multiparty = require('connect-multiparty');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/busboy', busboy({ limits: { fileSize: 100000 } }), (req, res) => {
        if (!req.busboy) return res.send('nothing to parse');
        const seen = [];
        req.busboy.on('field', (name, value) => seen.push({ name, value }));
        req.busboy.on('file', (name, file, { filename, mimeType }) => {
            let size = 0;
            file.on('data', (chunk) => (size += chunk.length));
            file.on('end', () => seen.push({ name, filename, mimeType, size, truncated: file.truncated }));
        });
        req.busboy.on('error', (err) => {
            req.unpipe(req.busboy);
            res.status(400).json({ message: err.message, seen });
        });
        req.busboy.on('close', () => res.headersSent || res.json(seen));
        req.pipe(req.busboy);
    });
    const events = ['aborted', 'error'].map((event) => ({ event, action: (req, res, next, ...rest) => t.record(`formidable ${event}`, rest[0]?.message) }));
    /* in the order of their names: formidable's is the one in which their files were closed */
    const files = (list) => Object.keys(list).sort().map((name) => ({ name, filename: list[name].name, type: list[name].type, size: list[name].size, stored: fs.readFileSync(list[name].path).length }));
    app.post('/formidable', formidable({ uploadDir: t.dir, maxFieldsSize: 1000 }), (req, res) => res.json({ fields: req.fields, files: files(req.files) }));
    app.post('/formidable-events', formidable({ uploadDir: t.dir }, events), (req, res) => res.json({ fields: req.fields }));
    app.post('/multiparty', multiparty({ uploadDir: t.dir, maxFilesSize: 100000 }), (req, res) => {
        res.json({ body: req.body, files: Object.values(req.files).flat().map((file) => ({ name: file.fieldName, filename: file.originalFilename, size: file.size, type: file.headers['content-type'] })) });
    });
    app.use((err, req, res, next) => {
        /* what is left of the body is read, so that the answer arrives */
        req.resume();
        res.status(err.status || 500).json({ message: err.message });
    });
    await t.listen(app);

    const form = t.multipart([
        { name: 'title', value: 'a title' }, { name: 'tags[]', value: 'one' }, { name: 'tags[]', value: 'two' },
        { name: 'small', filename: 'small.txt', type: 'text/plain', data: 'a small file' }, { name: 'large', filename: 'large.bin', data: Buffer.alloc(90000, 7) },
    ]);
    const large = t.multipart([{ name: 'file', filename: 'too-large.bin', data: Buffer.alloc(150000, 1) }]);
    const post = (path, { contentType, body }) => t.request({ method: 'POST', path, headers: { 'Content-Type': contentType }, body });
    for (const path of ['/busboy', '/formidable', '/multiparty']) {
        await post(path, form);
        await post(path, { ...form, body: [form.body.subarray(0, 300), { delay: 5 }, form.body.subarray(300, 50000), { delay: 5 }, form.body.subarray(50000)] });
        await post(path, { ...form, body: form.body.subarray(0, 400) });
        await post(path, { contentType: 'application/x-www-form-urlencoded', body: 'a=1&b=two%20words' });
    }
    await post('/busboy', large);
    await post('/multiparty', large);
    await post('/formidable', t.multipart([{ name: 'text', value: 'x'.repeat(2000) }]));
    await t.request({ path: '/busboy' });
    const leaving = t.connect();
    leaving.send({ method: 'POST', path: '/formidable-events', headers: { 'Content-Type': form.contentType, 'Content-Length': form.body.length }, body: form.body.subarray(0, 1000) });
    await t.sleep(30);
    leaving.abort();
    await t.waitFor('formidable aborted');
};
