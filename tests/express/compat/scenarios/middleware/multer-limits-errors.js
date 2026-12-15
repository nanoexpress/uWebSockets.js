/* multer's limits and errors: file size, file count, unexpected field, field size, file filter */
const multer = require('multer');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const limited = multer({ limits: { fileSize: 10, files: 1, fields: 2, fieldSize: 5 } });
    const filtered = multer({ fileFilter: (req, file, cb) => (file.mimetype === 'image/png' ? cb(null, true) : file.originalname === 'throw.txt' ? cb(new Error('filter refused')) : cb(null, false)) });
    app.post('/limited', limited.single('f'), (req, res) => res.json({ ok: true, body: req.body }));
    app.post('/filtered', filtered.single('f'), (req, res) => res.json({ file: req.file ? req.file.originalname : null }));
    app.use((err, req, res, next) => res.status(err instanceof multer.MulterError ? 400 : 500).json({ name: err.name, code: err.code, field: err.field, message: err.message }));
    await t.listen(app);
    const send = (path, parts) => {
        const form = t.multipart(parts);
        return t.request({ method: 'POST', path, headers: { 'Content-Type': form.contentType }, body: form.body });
    };
    await send('/limited', [{ name: 'f', filename: 'small.txt', data: 'small' }]);
    await send('/limited', [{ name: 'f', filename: 'big.txt', data: 'x'.repeat(100) }]);
    await send('/limited', [{ name: 'f', filename: '1.txt', data: '1' }, { name: 'f', filename: '2.txt', data: '2' }]);
    await send('/limited', [{ name: 'other', filename: 'o.txt', data: 'o' }]);
    await send('/limited', [{ name: 'a', value: 'too long value' }]);
    await send('/limited', [{ name: 'a', value: '1' }, { name: 'b', value: '2' }, { name: 'c', value: '3' }]);
    await send('/filtered', [{ name: 'f', filename: 'ok.png', type: 'image/png', data: 'png' }]);
    await send('/filtered', [{ name: 'f', filename: 'skip.txt', type: 'text/plain', data: 'txt' }]);
    await send('/filtered', [{ name: 'f', filename: 'throw.txt', type: 'text/plain', data: 'txt' }]);
    await t.request({ method: 'POST', path: '/limited', headers: { 'Content-Type': 'multipart/form-data; boundary=x' }, body: '--x\r\nbroken' });
};
