/* @tus/server on an Express route: an upload created, sent in parts, cut off and resumed, read back, ended; what the protocol refuses; its hooks */
const fs = require('fs');
const express = require('express');

module.exports = async (t) => {
    const { EVENTS, Server } = await import('@tus/server');
    const { FileStore } = await import('@tus/file-store');
    let uploads = 0;
    const tus = new Server({
        path: '/files',
        relativeLocation: true,
        maxSize: 1000000,
        datastore: new FileStore({ directory: `${t.dir}/uploads` }),
        namingFunction: () => `upload-${++uploads}`,
        onUploadCreate: async (req, upload) => {
            if (upload.metadata?.filename === 'virus.exe') throw { status_code: 403, body: 'no such files\n' };
            return { metadata: { ...upload.metadata, by: req.headers.get('x-user') } };
        },
        onUploadFinish: async (req, upload) => {
            t.record('finished', { id: upload.id, size: upload.size, offset: upload.offset, metadata: upload.metadata });
            return { headers: { 'X-Finished': upload.id } };
        },
    });
    tus.on(EVENTS.POST_CREATE, (req, upload) => t.record('created', upload.id));
    tus.on(EVENTS.POST_TERMINATE, (req, res, id) => t.record('terminated', id));
    const app = express();
    app.get('/', (req, res) => res.send('home'));
    const uploadApp = express();
    uploadApp.all('/*splat', tus.handle.bind(tus));
    app.use('/files', (req, res, next) => {
        /* the server reads the path of the request whole */
        req.url = req.originalUrl;
        next();
    }, uploadApp);
    await t.listen(app);

    const metadata = (fields) => Object.entries(fields).map(([name, value]) => `${name} ${Buffer.from(value).toString('base64')}`).join(',');
    const version = { 'Tus-Resumable': '1.0.0' };
    const create = (length, fields, more) => t.request({ method: 'POST', path: '/files', headers: { ...version, 'X-User': 'ann', 'Upload-Length': length, 'Upload-Metadata': metadata(fields), ...more?.headers }, body: more?.body });
    const patch = (path, offset, body) => ({ method: 'PATCH', path, headers: { ...version, 'Upload-Offset': offset, 'Content-Type': 'application/offset+octet-stream' }, body });
    const content = Buffer.alloc(300000, 'resumable ');

    await t.request({ method: 'OPTIONS', path: '/files' });
    const { headers } = await create(content.length, { filename: 'größe.txt' });
    const path = headers.location;
    await t.request({ method: 'HEAD', path, headers: version });
    await t.request(patch(path, 0, content.subarray(0, 100000)));
    const cut = t.connect();
    cut.write(`PATCH ${path} HTTP/1.1\r\nHost: compat.test\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: 100000\r\nContent-Type: application/offset+octet-stream\r\nContent-Length: 200000\r\n\r\n`);
    cut.write(content.subarray(100000, 180000));
    /* Bun hands over nothing of it */
    for (let waited = 0; waited < 1000 && fs.statSync(`${t.dir}/uploads/upload-1`).size < 180000; waited += 10) await t.sleep(10);
    cut.abort();
    await t.sleep(150);
    const { headers: state } = await t.request({ method: 'HEAD', path, headers: version });
    const offset = Number(state['upload-offset']);
    await t.request(patch(path, 1, 'at the wrong offset'));
    await t.request(patch(path, offset, [content.subarray(offset, 250000), { delay: 10 }, content.subarray(250000)]));
    await t.request({ method: 'HEAD', path, headers: version });
    await create(5, { filename: 'small.txt' }, { headers: { 'Content-Type': 'application/offset+octet-stream' }, body: 'small' });
    /* the connection stays open: Node 22 and 24 throw, in undici, if a client leaves between the last byte of a file and its end */
    const reader = t.connect();
    reader.send({ path: '/files/upload-2' });
    await reader.response();
    await t.request({ method: 'DELETE', path: '/files/upload-2', headers: version });
    await t.request({ path: '/files/upload-2' });
    await create(10, { filename: 'virus.exe' });
    await create(5000000, { filename: 'huge.bin' });
    await t.request({ method: 'POST', path: '/files', headers: { 'Upload-Length': '5' } });
    await t.request({ method: 'POST', path: '/files', headers: { ...version, 'Upload-Length': 'five' } });
    await t.request({ method: 'PATCH', path: '/files/none', headers: { ...version, 'Upload-Offset': 0, 'Content-Type': 'application/offset+octet-stream' }, body: 'x' });
    await t.request({ path: '/' });
};
