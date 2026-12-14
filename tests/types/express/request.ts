/* What handlers read from a request: route parameters (as the path declares them), the query, the body, headers,
 * cookies, and the request properties of Express. */
import express from 'express';
import type { Equal, Expect } from '../assert.js';

const app = express();

app.get('/users/:id', (req, res) => {
    type Id = Expect<Equal<typeof req.params, { id: string }>>;
    res.send(req.params.id.toUpperCase());
});
app.get('/files/*path', (req, res) => {
    type Path = Expect<Equal<typeof req.params.path, string[]>>;
    res.send(req.params.path.join('/'));
});
app.get('/archive{/:year}', (req, res) => {
    type Year = Expect<Equal<typeof req.params.year, string | undefined>>;
    res.send(req.params.year ?? 'all');
});
app.get('/flights/:from-:to', (req, res) => {
    res.json({ from: req.params.from, to: req.params.to });
});
app.get('/download/:name.:ext', (req, res) => {
    res.attachment(`${req.params.name}.${req.params.ext}`).end();
});
app.get(/^\/legacy\/(\d+)$/, (req, res) => {
    type Indexed = Expect<Equal<typeof req.params[0], string>>;
    res.send(req.params[0]);
});
app.get(['/a/:x', '/b/:x'], (req, res) => {
    res.send(req.params.x);
});

app.get('/search', (req, res) => {
    const { q, page } = req.query;
    if (typeof q !== 'string') {
        res.status(400).json({ error: 'q is required' });
        return;
    }
    const tags = req.query.tag;
    const list = Array.isArray(tags) ? tags.map(String) : tags === undefined ? [] : [String(tags)];
    res.json({ q, page: Number(page ?? 1), list });
});

app.post('/echo', express.json(), (req, res) => {
    const name: string = req.body.name;
    res.json({ name, length: req.get('content-length'), type: req.is('application/json') });
});

app.use((req, res, next) => {
    const contentType = req.headers['content-type'];
    const agent: string | undefined = req.headers['user-agent'];
    const custom = req.header('X-Request-Id');
    const cookies = req.get('set-cookie');
    type Custom = Expect<Equal<typeof custom, string | undefined>>;
    type SetCookie = Expect<Equal<typeof cookies, string[] | undefined>>;
    type Hostname = Expect<Equal<typeof req.hostname, string>>;
    type Ip = Expect<Equal<typeof req.ip, string | undefined>>;
    res.locals.started = Date.now();
    res.locals.agent = agent ?? contentType;
    next();
});

app.get('/session', (req, res) => {
    const token: unknown = req.cookies?.token;
    const signed = req.signedCookies.user;
    res.json({ token, signed });
});

app.get('/info', (req, res) => {
    const accepts = req.accepts(['json', 'html']);
    type Accepts = Expect<Equal<typeof accepts, string | false>>;
    const languages: string[] = req.acceptsLanguages();
    const ranges = req.range(1000);
    if (Array.isArray(ranges)) {
        res.status(206).json(ranges.map((range) => [range.start, range.end]));
        return;
    }
    res.format({
        json: () => res.json({
            protocol: req.protocol,
            secure: req.secure,
            ips: req.ips,
            subdomains: req.subdomains,
            path: req.path,
            baseUrl: req.baseUrl,
            originalUrl: req.originalUrl,
            fresh: req.fresh,
            stale: req.stale,
            xhr: req.xhr,
            accepts,
            languages,
            encodings: req.acceptsEncodings('gzip', 'br'),
            charsets: req.acceptsCharsets('utf-8'),
            host: req.host,
        }),
        default: () => res.sendStatus(406),
    });
});

export default app;
