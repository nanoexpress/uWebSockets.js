/* The option cache of res.sendFile(), res.download() and express.static(), which Express does not have. */
import express, { type FileCache, type FileCacheDirectives } from 'express';

const app = express();
app.use('/assets', express.static('assets', { cache: 'immutable' }));
app.use(express.static('public', { cache: true, setHeaders: (res) => res.set('X-Static', '1') }));
app.use(express.static('public', { cache: { maxAge: '10m', sMaxAge: '1d', staleWhileRevalidate: 60_000, staleIfError: '1d', private: false } }));
app.use(express.static('public', { cache: undefined }));

const policy: FileCacheDirectives = {
    public: false, noTransform: true, maxAge: 1000, mustRevalidate: true, proxyRevalidate: true, immutable: undefined, noCache: false, noStore: false,
};
const policies: FileCache[] = ['1h', 'immutable', 3_600_000, true, false, policy];

app.get('/report', (_req, res) => {
    res.sendFile('/var/reports/report.pdf', { cache: { private: true, maxAge: '1h' } }, (err) => {
        if (err) console.error(err.message);
    });
});
app.get('/download', (_req, res) => res.download('/var/reports/report.pdf', 'report.pdf', { cache: false }));
app.get('/any', (_req, res) => res.sendFile('/var/reports/report.pdf', { cache: policies[0] }));

// @ts-expect-error: the directives have the names of the option, not those of the field (a TypeError at run time)
express.static('public', { cache: { 'max-age': 1000 } });
// @ts-expect-error: a directive without a time is true or false
express.static('public', { cache: { immutable: '1y' } });
// @ts-expect-error: no Date
express.static('public', { cache: new Date() });
// @ts-expect-error: not null
express.static('public', { cache: null });
