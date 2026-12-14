/* The global Express namespace, as applications and the typings of middleware extend requests, responses, locals and
 * applications. */
import express from 'express';
import type { Request, Response } from 'express';
import type { Equal, Expect } from '../assert.js';

interface Tenant {
    id: string;
    plan: 'free' | 'pro';
}

declare global {
    namespace Express {
        interface Request {
            tenant?: Tenant;
            requestId: string;
        }
        interface Response {
            problem(status: number, title: string): void;
        }
        interface Locals {
            nonce: string;
        }
        interface Application {
            started: Date;
        }
    }
}

const app = express();
app.started = new Date();

app.use((req, res, next) => {
    req.requestId = Math.random().toString(36).slice(2);
    res.locals.nonce = req.requestId;
    res.problem = (status, title) => {
        res.status(status).json({ title, requestId: req.requestId });
    };
    next();
});

app.get('/tenant', (req, res) => {
    type Id = Expect<Equal<typeof req.requestId, string>>;
    type Nonce = Expect<Equal<typeof res.locals.nonce, string>>;
    if (!req.tenant) return res.problem(404, 'no tenant');
    res.json({ tenant: req.tenant.id, plan: req.tenant.plan, nonce: res.locals.nonce, since: app.started });
});

export function describe(req: Request, res: Response): string {
    return `${req.requestId} ${res.locals.nonce} ${app.locals.nonce}`;
}
