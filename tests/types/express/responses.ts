/* What handlers do with a response, async handlers, next('route') and error handlers in their usual forms. */
import express from 'express';
import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import type { Equal, Expect } from '../assert.js';

const app = express();

class HttpError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

async function findUser(id: string): Promise<{ id: string } | undefined> {
    return id === '0' ? undefined : { id };
}

app.get('/users/:id', async (req, res, next) => {
    try {
        const user = await findUser(req.params.id);
        if (!user) throw new HttpError(404, 'no such user');
        res.json(user);
    } catch (err) {
        next(err);
    }
});
app.get('/async-throw', async () => {
    throw new HttpError(500, 'rejected promises go to the error handlers');
});
app.get('/skip/:id', (req, res, next) => {
    if (req.params.id === 'next') return next('route');
    res.end();
});

app.get('/responses', (req, res) => {
    res.status(200);
    res.set('Cache-Control', 'no-store');
    res.set({ 'X-One': '1', 'X-Two': '2' });
    res.header('X-Three', '3');
    res.append('Link', ['<http://localhost/>', '<http://localhost:3000/>']);
    res.append('Warning', '199 Miscellaneous warning');
    res.type('json').contentType('application/json');
    res.vary('Accept-Encoding');
    res.links({ next: 'http://api.example.com/users?page=2', last: 'http://api.example.com/users?page=5' });
    res.location('/elsewhere');
    res.cookie('name', 'tobi', { domain: '.example.com', path: '/admin', secure: true });
    res.cookie('cart', { items: [1, 2, 3] }, { maxAge: 900000, signed: false, sameSite: 'strict', priority: 'high' });
    res.clearCookie('name', { path: '/admin' });
    const type = res.get('Content-Type');
    type ContentType = Expect<Equal<typeof type, string | undefined>>;
    if (res.headersSent) return;
    res.statusCode = 201;
    res.statusMessage = 'Created';
    res.setHeader('ETag', '"abc"');
    res.removeHeader('X-Powered-By');
    const etag = res.getHeader('etag');
    const names: string[] = res.getHeaderNames();
    res.json({ etag, names, has: res.hasHeader('etag') });
});

app.get('/redirect', (req, res) => {
    if (req.query.permanent) return res.redirect(301, '/new');
    res.redirect('back' === req.query.to ? '/' : '/home');
});
app.get('/jsonp', (_req, res) => res.jsonp({ user: 'tobi' }));
app.get('/text', (_req, res) => res.status(418).send('teapot'));
app.get('/bytes', (_req, res) => res.send(new Uint8Array([1, 2, 3])));
app.get('/status', (_req, res) => res.sendStatus(202));
app.get('/file', (_req, res, next) => {
    res.sendFile('report.pdf', { root: '/var/reports', maxAge: '1h', headers: { 'X-Sent': 'true' }, dotfiles: 'deny' }, (err) => {
        if (err) next(err);
    });
});
app.get('/download', (_req, res) => {
    res.download('/var/reports/report.pdf', 'report.pdf', { maxAge: 0 }, (err) => {
        if (err && !res.headersSent) res.sendStatus(404);
    });
    res.download('/var/reports/summary.pdf');
});
app.get('/page', (_req, res) => {
    res.render('page', { title: 'Page' });
    res.render('page', (err: Error, html: string) => (err ? res.sendStatus(500) : res.send(html)));
});
app.get('/negotiate', (_req, res) => {
    res.format({
        'text/plain': () => res.send('hey'),
        'text/html': () => res.send('<p>hey</p>'),
        'application/json': () => res.send({ message: 'hey' }),
        default: () => res.status(406).send('Not Acceptable'),
    });
});
app.get('/end', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial ');
    res.end('done', () => console.log('sent'));
});

app.use((req: Request, res: Response) => {
    res.status(404).json({ error: `Cannot ${req.method} ${req.path}` });
});
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err instanceof HttpError ? err.status : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'unknown' });
});
const lastResort: ErrorRequestHandler = (err, _req, res, _next) => {
    res.status(err?.status ?? 500).send('error');
};
app.use(lastResort);

export default app;
