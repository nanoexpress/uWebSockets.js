/* Forms with files: express.multipart(), typed as multer is, and uWS.readForm(). */
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import * as uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const storage = express.multipart.diskStorage({
    destination: (req, file, callback) => callback(null, `uploads/${req.params['user']}`),
    filename: (req, file, callback) => callback(null, `${file.fieldname}-${Date.now()}`),
});
const upload: express.multipart.Multer = express.multipart({
    storage,
    limits: { fileSize: 1_000_000, files: 3 },
    fileFilter(req, file, callback) {
        if (file.mimetype === 'image/svg+xml') callback(new express.multipart.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
        else callback(null, file.mimetype.startsWith('image/'));
    },
});

const app = express();
app.post('/avatar/:user', upload.single('avatar'), (req, res) => {
    if (req.file) res.json({ name: req.file.originalname, size: req.file.size, path: req.file.path });
    else res.status(400).send('no file');
});
app.post('/photos', express.multipart({ dest: 'photos/' }).array('photos', 12), (req, res) => {
    const files = req.files as Express.Multer.File[];
    res.json(files.map((file) => file.originalname));
});
app.post('/fields', upload.fields([{ name: 'cover', maxCount: 1 }, { name: 'pages' }]), (req, res) => {
    const files = req.files as { [field: string]: Express.Multer.File[] };
    res.json(Object.keys(files));
});
app.post('/form', express.multipart().none(), (req, res) => res.json(req.body));
app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (error instanceof express.multipart.MulterError) res.status(413).json({ code: error.code, field: error.field });
    else next(error);
});

const engine: express.multipart.StorageEngine = {
    _handleFile(req, file, callback) {
        let size = 0;
        file.stream.on('data', (piece: Uint8Array) => { size += piece.length; });
        file.stream.on('end', () => callback(null, { size, path: 'elsewhere' }));
    },
    _removeFile: (req, file, callback) => callback(null),
};
express.multipart({ storage: engine });

uWS.App().post('/form', (res, req) => {
    const fields: Record<string, string> = {};
    uWS.readForm(res, req.getHeader('content-type'), {
        limits: { fileSize: Infinity, parts: 100 },
        field: (name, value) => { fields[name] = value; },
        file(file) {
            type _File = Expect<Equal<typeof file, uWS.FormFile>>;
            if (file.type === 'text/csv') return async (piece, isLast) => { if (!isLast) await Promise.resolve(piece.length); };
            if (file.filename.endsWith('.exe')) return undefined;
            return Promise.resolve(`uploads/${file.name}`);
        },
    }, (error, files) => {
        if (error === null) res.end(JSON.stringify({ fields, files: files?.map((file) => [file.path, file.size]) }));
        else if (error.code !== 'ABORTED') res.end(`${error.code} ${error.field}`);
        else if (error.cause instanceof Error) fields['cause'] = error.cause.message;
    });
});
