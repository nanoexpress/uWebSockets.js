/* formidable parsing req: fields, files written to an upload folder, and a size limit error */
const fs = require('fs');
const path = require('path');
const express = require('express');

module.exports = async (t) => {
    const { formidable } = await import('formidable');
    const uploadDir = path.join(t.dir, 'up');
    fs.mkdirSync(uploadDir);
    const app = express();
    app.post('/', async (req, res) => {
        const form = formidable({ uploadDir, keepExtensions: true, maxFileSize: Number(req.query.max || 1000) });
        try {
            const [fields, files] = await form.parse(req);
            const file = files.doc[0];
            res.json({ fields, name: file.originalFilename, size: file.size, type: file.mimetype, content: fs.readFileSync(file.filepath, 'utf8') });
        } catch (err) {
            res.status(err.httpCode || 500).json({ code: err.code, message: err.message });
        }
    });
    await t.listen(app);
    const form = t.multipart([{ name: 'title', value: 'T' }, { name: 'doc', filename: 'doc.md', type: 'text/markdown', data: '# heading' }]);
    await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': form.contentType }, body: form.body });
    await t.request({ method: 'POST', path: '/?max=3', headers: { 'Content-Type': form.contentType }, body: form.body });
};
