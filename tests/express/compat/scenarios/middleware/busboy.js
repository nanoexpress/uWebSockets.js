/* busboy reading req directly: fields and file streams in order */
const busboy = require('busboy');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        const events = [];
        const bb = busboy({ headers: req.headers, limits: { fileSize: 20 } });
        bb.on('field', (name, value, info) => events.push(['field', name, value, info.mimeType]));
        bb.on('file', (name, stream, info) => {
            let size = 0;
            stream.on('data', (d) => { size += d.length; });
            stream.on('limit', () => events.push(['limit', name]));
            stream.on('close', () => events.push(['file', name, info.filename, info.mimeType, size, stream.truncated]));
        });
        bb.on('close', () => res.json(events));
        bb.on('error', (err) => res.status(400).json({ error: err.message }));
        req.pipe(bb);
    });
    await t.listen(app);
    const form = t.multipart([{ name: 'a', value: '1' }, { name: 'up', filename: 'u.txt', type: 'text/plain', data: 'uploaded' }, { name: 'big', filename: 'b.bin', data: 'x'.repeat(50) }]);
    await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': form.contentType }, body: [form.body.subarray(0, 40), { delay: 10 }, form.body.subarray(40)] });
    await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': 'multipart/form-data' }, body: 'x' });
};
