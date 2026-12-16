/* express.compression(), which Express does not have: the middleware of the npm package compression, with its options. */
import express, { compression } from 'express';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
app.use(express.compression());
app.use('/api', compression({ threshold: '2kb', level: 4, memLevel: 9, enforceEncoding: 'gzip' }), uWS.compression({ threshold: 0 }));
app.use(
    express.compression({
        filter(req, res) {
            return req.headers['x-no-compression'] === undefined && express.compression.filter(req, res);
        },
        brotli: { params: { 1: 5 } },
        zstd: true,
    })
);
app.use(compression({ zstd: { params: { 100: 6 } }, filter: compression.filter }));
app.get('/events', (req, res) => {
    res.type('text/event-stream').write('data: 1\n\n');
    res.flush();
});
type Middleware = Expect<Equal<ReturnType<typeof express.compression>, express.RequestHandler>>;
type Options = Expect<Equal<NonNullable<Parameters<typeof express.compression>[0]>, express.CompressionOptions>>;
type Filter = Expect<Equal<ReturnType<typeof compression.filter>, boolean>>;

// @ts-expect-error: the level is a number
compression({ level: 'best' });
// @ts-expect-error: and an option that there is not is a mistake
compression({ treshold: 0 });

export default app;
