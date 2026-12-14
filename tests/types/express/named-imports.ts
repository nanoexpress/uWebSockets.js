/* Named imports of values and types next to the default import, as many code bases write them. */
import express, { Router, json, raw, static as serveStatic, text, urlencoded } from 'express';
import type { Application, CookieOptions, ErrorRequestHandler, Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Equal, Expect } from '../assert.js';

const app: Express = express();
const router = Router();
router.use(json(), urlencoded({ extended: true }), text(), raw({ type: 'application/octet-stream' }));
app.use(router, serveStatic('static'));

const cookie: CookieOptions = { httpOnly: true, sameSite: 'lax', maxAge: 60_000, secure: true, path: '/' };

export function login(req: Request, res: Response, next: NextFunction): void {
    if (!req.body?.user) return next();
    res.cookie('session', 'token', cookie).redirect('/');
}

export const handler: RequestHandler = (req, res) => {
    type Body = Expect<Equal<typeof req.body, any>>;
    type Status = Expect<Equal<Parameters<typeof res.status>[0], number>>;
    res.sendStatus(204);
};

export const fail: ErrorRequestHandler = (err, req, res, next) => next(err);

export function mount(parent: Application): void {
    parent.use('/app', app);
}
