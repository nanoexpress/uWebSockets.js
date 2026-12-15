/* archiver and express-zip: a zip and a tar of files, buffers and streams into the response, an archive that fails, a client that leaves */
const fs = require('fs');
const { Readable } = require('stream');
const { options } = require('express-zip');
const express = require('express');

module.exports = async (t) => {
    const { TarArchive, ZipArchive } = await import('archiver');
    options.store = true;
    const a = t.file('files/a.txt', 'first file\n');
    const b = t.file('files/nested/b.txt', 'second file\n'.repeat(5000));
    const date = new Date(Date.UTC(2025, 0, 1));
    const app = express();
    app.get('/zip', async (req, res, next) => {
        res.attachment('files.zip');
        /* stored: the bytes of a deflated one depend on the zlib of the engine */
        const archive = new ZipArchive({ store: true });
        archive.on('error', next);
        archive.on('warning', (err) => t.record('warning', err.code));
        archive.on('end', () => t.record('zip ended', archive.pointer()));
        archive.pipe(res);
        archive.append('from a string', { name: 'string.txt', date });
        archive.append(Buffer.from([1, 2, 3]), { name: 'buffer.bin', date });
        archive.append(Readable.from(['from ', 'a stream']), { name: 'stream.txt', date });
        archive.append(fs.createReadStream(b), { name: 'b.txt', date });
        archive.file(`${t.dir}/files/none.txt`, { name: 'none.txt' });
        archive.directory(`${t.dir}/files/nested/`, 'files', (entry) => ({ ...entry, date, mode: 0o644 }));
        await archive.finalize();
    });
    app.get('/tar', (req, res) => {
        const archive = new TarArchive({ gzip: false });
        res.type('application/x-tar');
        archive.pipe(res);
        archive.append('in a tar', { name: 'a.txt', date, mode: 0o644 });
        archive.finalize();
    });
    app.get('/aborted', (req, res) => {
        const archive = new ZipArchive({ store: true });
        res.attachment('aborted.zip');
        archive.pipe(res);
        archive.append('never complete', { name: 'a.txt', date });
        setTimeout(() => {
            archive.abort();
            res.destroy();
        }, 20);
    });
    app.get('/express-zip', (req, res) => res.zip([{ path: a, name: 'a.txt' }, { path: b, name: 'in/b.txt' }], 'all.zip', (err, bytes) => t.record('zipped', { err, bytes })));
    app.get('/large', (req, res) => {
        const archive = new ZipArchive({ store: true });
        archive.pipe(res);
        res.on('close', () => {
            t.record('client left', { finished: res.writableFinished });
            archive.abort();
        });
        for (let i = 0; i < 50; i++) archive.append(Buffer.alloc(1000000, i), { name: `${i}.bin`, date });
        archive.finalize();
    });
    await t.listen(app);
    for (const path of ['/zip', '/tar', '/aborted', '/express-zip']) await t.request({ path });
    const client = t.connect();
    client.send({ path: '/large' });
    await client.until('0.bin');
    client.abort();
    await t.waitFor('client left');
};
