/* req.pipe to a file stream, the file read back when it is finished */
const fs = require('fs');
const path = require('path');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/upload/:name', (req, res) => {
        const target = path.join(t.dir, req.params.name);
        const out = fs.createWriteStream(target);
        req.pipe(out);
        out.on('finish', () => {
            const content = fs.readFileSync(target, 'utf8');
            res.status(201).json({ length: content.length, start: content.slice(0, 10), end: content.slice(-10) });
        });
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/upload/a.txt', body: ['0123456789'.repeat(3000), { delay: 10 }, 'abcdefghij'.repeat(3000)] });
    await t.request({ method: 'POST', path: '/upload/b.txt', chunked: true, body: ['chunked-one;', { delay: 10 }, 'chunked-two'] });
};
