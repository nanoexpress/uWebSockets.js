/* The type parameters of Request, Response, RequestHandler and ErrorRequestHandler, with and without their
 * defaults, as typed APIs use them. */
import express from 'express';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Equal, Expect } from '../assert.js';

interface User {
    id: string;
    name: string;
}
interface CreateUser {
    name: string;
}
interface Paging {
    page?: string;
    size?: string;
}
interface Locals {
    user: User;
}

const app = express();

const getUser: RequestHandler<{ id: string }, User | { error: string }> = (req, res) => {
    type Id = Expect<Equal<typeof req.params.id, string>>;
    if (req.params.id === '0') {
        res.status(404).json({ error: 'not found' });
        return;
    }
    res.json({ id: req.params.id, name: 'Ada' });
};
app.get('/users/:id', getUser);

app.post('/users', (req: Request<{}, User, CreateUser>, res: Response<User>) => {
    type Body = Expect<Equal<typeof req.body, CreateUser>>;
    res.status(201).send({ id: '1', name: req.body.name });
});

app.get<{}, User[], never, Paging>('/users', (req, res) => {
    type Page = Expect<Equal<typeof req.query.page, string | undefined>>;
    res.json([]);
});

const withLocals: RequestHandler<{}, any, any, {}, Locals> = (req, res, next) => {
    type LocalUser = Expect<Equal<typeof res.locals.user, User>>;
    res.locals.user = { id: '1', name: 'Ada' };
    next();
};
app.use(withLocals);

export function typed<P, ResBody, ReqBody>(handler: (req: Request<P, ResBody, ReqBody>, res: Response<ResBody>) => Promise<ResBody>): RequestHandler<P, ResBody, ReqBody> {
    return (req, res, next) => {
        handler(req, res).then((body) => res.json(body), next);
    };
}

export const onError: ErrorRequestHandler<{ id: string }, { message: string }> = (err, req, res, next) => {
    type Params = Expect<Equal<typeof req.params, { id: string }>>;
    res.status(500).json({ message: String(err) });
};

/* the parsed query string as qs types it */
interface ParsedQs {
    [key: string]: undefined | string | ParsedQs | (string | ParsedQs)[];
}

export function defaults(req: Request, res: Response, next: NextFunction): void {
    type Param = Expect<Equal<typeof req.params.anything, string | string[]>>;
    type Query = Expect<Equal<typeof req.query, ParsedQs>>;
    type Body = Expect<Equal<typeof req.body, any>>;
    type Json = Expect<Equal<Parameters<typeof res.json>, [body?: any]>>;
    const page = req.query.page;
    if (typeof page === 'string') res.locals.page = Number(page);
    next();
}

type ResponseBody = Response<{ ok: boolean }>;
export function ok(res: ResponseBody): void {
    res.json({ ok: true });
}
