/* The option precompressed of res.sendFile(), res.download() and express.static(), which Express does not have. */
import express from 'express';

const app = express();
const encodings = ['br', 'gzip'] as const;
app.use('/assets', express.static('assets', { cache: 'immutable', precompressed: true }));
app.use(express.static('public', { precompressed: ['zstd', 'gzip'] }));
app.use(express.static('public', { precompressed: encodings }));
app.use(express.static('public', { precompressed: undefined }));
app.get('/app.js', (_req, res) => res.sendFile('/srv/app.js', { precompressed: true }));
app.get('/data.csv', (_req, res) => res.download('/srv/data.csv', 'data.csv', { precompressed: false }));

// @ts-expect-error: deflate is none of them (a TypeError at run time)
express.static('public', { precompressed: ['deflate'] });
// @ts-expect-error: a list, not a name
express.static('public', { precompressed: 'br' });
