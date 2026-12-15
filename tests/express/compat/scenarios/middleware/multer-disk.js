/* multer with disk storage: the default file names, a destination function, and the files on disk */
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const plain = multer({ dest: path.join(t.dir, 'uploads') });
    const custom = multer({
        storage: multer.diskStorage({
            destination: (req, file, cb) => cb(null, t.dir),
            filename: (req, file, cb) => cb(null, `${file.fieldname}-${file.originalname.toUpperCase()}`),
        }),
    });
    const describe = (f) => ({ filename: f.filename, path: path.relative(t.dir, f.path), destination: path.relative(t.dir, f.destination), size: f.size, onDisk: fs.readFileSync(f.path, 'utf8') });
    app.post('/plain', plain.single('doc'), (req, res) => res.json(describe(req.file)));
    app.post('/custom', custom.array('docs'), (req, res) => res.json(req.files.map(describe)));
    await t.listen(app);
    for (const [route, parts] of [['/plain', [{ name: 'doc', filename: 'report.txt', data: 'report body' }]], ['/custom', [{ name: 'docs', filename: 'a.txt', data: 'AAA' }, { name: 'docs', filename: 'b.txt', data: 'BBB' }]]]) {
        const form = t.multipart(parts);
        await t.request({ method: 'POST', path: route, headers: { 'Content-Type': form.contentType }, body: form.body });
    }
};
