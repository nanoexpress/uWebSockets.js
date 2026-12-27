/* multer with memory storage: single, array, fields, any and none, with the fields of req.file */
const multer = require('multer');
const express = require('express');

module.exports = async (t) => {
    const upload = multer({ storage: multer.memoryStorage() });
    const app = express();
    const describe = (f) => f && { fieldname: f.fieldname, originalname: f.originalname, encoding: f.encoding, mimetype: f.mimetype, size: f.size, content: f.buffer.toString() };
    app.post('/single', upload.single('avatar'), (req, res) => res.json({ file: describe(req.file), body: req.body }));
    app.post('/array', upload.array('photos', 3), (req, res) => res.json({ files: req.files.map(describe), body: req.body }));
    app.post('/fields', upload.fields([{ name: 'a', maxCount: 1 }, { name: 'b' }]), (req, res) => res.json({ a: req.files.a.map(describe), b: (req.files.b || []).map(describe) }));
    app.post('/any', upload.any(), (req, res) => res.json(req.files.map(describe)));
    app.post('/none', upload.none(), (req, res) => res.json({ body: req.body, proto: Object.getPrototypeOf(req.body) === null }));
    app.use((err, req, res, next) => res.status(500).json({ code: err.code, field: err.field, message: err.message, name: err.name }));
    await t.listen(app);
    const send = (path, parts) => {
        const form = t.multipart(parts);
        return t.request({ method: 'POST', path, headers: { 'Content-Type': form.contentType }, body: form.body });
    };
    await send('/single', [{ name: 'title', value: 'Hello' }, { name: 'avatar', filename: 'me.png', type: 'image/png', data: 'PNGDATA' }]);
    await send('/array', [{ name: 'photos', filename: '1.jpg', type: 'image/jpeg', data: 'one' }, { name: 'photos', filename: '2.jpg', type: 'image/jpeg', data: 'two' }, { name: 'caption', value: 'c' }]);
    await send('/fields', [{ name: 'a', filename: 'a.txt', data: 'A' }, { name: 'b', filename: 'b1.txt', data: 'B1' }, { name: 'b', filename: 'b2.txt', data: 'B2' }]);
    await send('/any', [{ name: 'x', filename: 'ünï cödé.txt', type: 'text/plain', data: 'unicode name' }]);
    await send('/none', [{ name: 'k', value: 'v' }, { name: 'list[]', value: '1' }]);
    await send('/none', [{ name: 'k', filename: 'f.txt', data: 'file where none allowed' }]);
};
