/* The body parsers and express.static with their options. */
import express from 'express';

const app = express();

app.use(express.json({
    limit: '2mb',
    strict: false,
    inflate: true,
    type: ['application/json', 'application/*+json'],
    reviver: (key, value) => (key === 'date' ? new Date(value) : value),
}));
app.use(express.urlencoded({ extended: true, limit: 10_000, parameterLimit: 50, depth: 5 }));
app.use(express.text({ type: 'text/*', defaultCharset: 'utf-8' }));
app.use(express.raw({ type: (req) => req.headers['content-type'] === 'application/octet-stream', limit: '5mb' }));
app.use(express.json({ type: () => true, inflate: false }));

app.use(express.static('public'));
app.use('/static', express.static('assets', {
    maxAge: '1d',
    immutable: true,
    etag: false,
    lastModified: true,
    index: ['index.html', 'index.htm'],
    extensions: ['html'],
    dotfiles: 'ignore',
    fallthrough: false,
    redirect: false,
    acceptRanges: true,
    cacheControl: true,
    setHeaders: (res, path, stat) => {
        if (path.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        res.set('X-Size', String(stat.size));
    },
}));
app.use('/docs', express.static('docs', { index: false, maxAge: 3600_000 }));

export default app;
