/* Routers, routes, mounted applications, app.use with and without a path, handler arrays, app.param. */
import express, { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Equal, Expect } from '../assert.js';

const app = express();
const admin = express();
const users = Router({ mergeParams: true });
const posts = express.Router({ strict: true });

const auth: RequestHandler = (req, res, next) => (req.headers.authorization ? next() : res.sendStatus(401));
const audit: RequestHandler = (_req, _res, next) => next();
const chain: RequestHandler[] = [auth, audit];

users.param('userId', (req, res, next, value: string, name) => {
    if (!/^\d+$/.test(value)) return next('route');
    res.locals[name] = Number(value);
    next();
});
users
    .route('/:userId')
    .all(auth)
    .get((req, res) => {
        type Params = Expect<Equal<typeof req.params, { userId: string }>>;
        res.json({ id: req.params.userId });
    })
    .put(express.json(), (req, res) => {
        res.json(req.body);
    })
    .delete(chain, (_req: Request, res: Response) => {
        res.sendStatus(204);
    });

posts.get('/', audit, [auth, audit], (req: Request, res: Response) => res.json([]));
posts.post('/', ...chain, (req: Request, res: Response, next: NextFunction) => {
    if (!req.body) return next('router');
    res.status(201).end();
});
users.use('/:userId/posts', posts);

app.param(['id', 'slug'], (req, _res, next, value) => {
    req.params.normalized = String(value).toLowerCase();
    next();
});
app.use('/users', users);
app.use(['/admin', '/manage'], auth, admin);
app.use(audit, [auth], posts);
app.all('/health', (_req, res) => {
    res.send('ok');
});
app.route('/books').get((_req, res) => res.json([])).post(express.json(), (req, res) => res.status(201).json(req.body));
app.options('/books', (_req, res) => res.set('Allow', 'GET, POST').end());
app.head('/books', (_req, res) => res.end());
app.patch('/books/:id', (req, res) => res.json({ patched: req.params.id }));
app.delete('/books/:id', (req, res) => res.json({ deleted: req.params.id }));
app.put('/books/:id', (req, res) => res.json({ put: req.params.id }));
app.post('/books/:id/cover', (req, res) => res.json({ cover: req.params.id }));
app.search('/books', (_req, res) => res.json([]));

admin.on('mount', (parent) => {
    console.log('admin mounted under', admin.mountpath, parent.path());
});
admin.get('/', (_req, res) => res.send(admin.path()));

const stack = users.stack.map((layer) => layer.name);
export { stack };
