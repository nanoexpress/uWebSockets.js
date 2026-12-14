/* Middleware whose typings build on the types of express: cookie-parser, express-session, compression,
 * express-rate-limit, and what they add to requests. */
import express from 'express';
import type { Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import compression from 'compression';
import { rateLimit } from 'express-rate-limit';
import type { Equal, Expect } from '../assert.js';

declare module 'express-session' {
    interface SessionData {
        userId: string;
        views: number;
    }
}

const app = express();
app.use(cookieParser('secret'));
app.use(session({ secret: 'keyboard cat', resave: false, saveUninitialized: false, cookie: { secure: true, maxAge: 60_000 } }));
app.use(compression({ threshold: 1024, filter: (req, res) => (req.headers['x-no-compression'] ? false : compression.filter(req, res)) }));
app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => req.get('x-api-key') ?? 'anonymous',
    handler: (req, res, _next, options) => res.status(options.statusCode).send(options.message),
}));

app.get('/views', (req, res) => {
    type Views = Expect<Equal<typeof req.session.views, number | undefined>>;
    req.session.views = (req.session.views ?? 0) + 1;
    const theme: unknown = req.cookies.theme;
    const signed: unknown = req.signedCookies.user;
    res.json({ views: req.session.views, id: req.sessionID, theme, signed });
});

app.post('/logout', (req: Request, res: Response) => {
    req.session.destroy((err) => {
        if (err) return res.status(500).end();
        res.clearCookie('connect.sid').redirect('/');
    });
});

app.get('/stream', (_req, res) => {
    res.write('flushed');
    res.flush();
    res.end();
});

export default app;
