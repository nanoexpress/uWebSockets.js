/* passport and multer: their typings add Express.User, req.user, req.login, req.file and req.files through the global
 * Express namespace. */
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import passport from 'passport';

declare global {
    namespace Express {
        interface User {
            id: string;
            email: string;
        }
    }
}

const app = express();
app.use(passport.initialize());
app.use(passport.session());

function ensureAuthenticated(req: Request, res: Response, next: NextFunction): void {
    if (req.isAuthenticated()) return next();
    res.redirect('/login');
}

app.post('/login', passport.authenticate('local', { failureRedirect: '/login' }), (req, res) => {
    res.json({ id: req.user?.id });
});
app.get('/me', ensureAuthenticated, (req, res) => {
    res.json({ email: req.user?.email });
});
app.post('/logout', (req, res, next) => {
    req.logout((err) => (err ? next(err) : res.redirect('/')));
});
app.post('/login/direct', (req, res, next) => {
    req.login({ id: '1', email: 'a@b.c' }, (err) => (err ? next(err) : res.sendStatus(204)));
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1_000_000 } });
app.post('/avatar', upload.single('avatar'), (req, res) => {
    if (!req.file) return res.status(400).send('no file');
    res.json({ name: req.file.originalname, size: req.file.size, type: req.file.mimetype, bytes: req.file.buffer.length });
});
app.post('/photos', upload.array('photos', 12), (req, res) => {
    const files = req.files as Express.Multer.File[];
    res.json(files.map((file) => file.originalname));
});
app.post('/fields', upload.fields([{ name: 'cover', maxCount: 1 }]), (req, res) => {
    const files = req.files as { [field: string]: Express.Multer.File[] };
    res.json(Object.keys(files));
});

export default app;
