/* A middleware as a library publishes it: an exported factory typed with RequestHandler, its options, typed
 * generics for what it adds, and an error handler factory. */
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';

export interface TimingOptions {
    /** The response header to write the duration to. */
    header?: string;
    /** Called with the duration of every request. */
    report?(req: Request, res: Response, milliseconds: number): void;
}

export default function timing(options: TimingOptions = {}): RequestHandler {
    const header = options.header ?? 'Server-Timing';
    return function timingMiddleware(req, res, next) {
        const started = Date.now();
        res.on('finish', () => options.report?.(req, res, Date.now() - started));
        if (!res.headersSent) res.setHeader(header, `app;dur=${Date.now() - started}`);
        next();
    };
}

export type Validator<T> = (value: unknown) => value is T;

export function validateBody<T>(isValid: Validator<T>): RequestHandler<Record<string, string>, { error: string }, T> {
    return (req, res, next) => {
        if (isValid(req.body)) return next();
        res.status(400).json({ error: 'invalid body' });
    };
}

export function requireQuery<K extends string>(...names: K[]): RequestHandler<{}, any, any, Record<K, string>> {
    return (req, res, next) => {
        const missing = names.filter((name) => typeof req.query[name] !== 'string');
        if (missing.length) return res.status(400).json({ missing });
        next();
    };
}

export function errorHandler(log: (err: unknown) => void = console.error): ErrorRequestHandler {
    return (err, req, res, next) => {
        log(err);
        if (res.headersSent) return next(err);
        res.status(500).json({ error: 'internal', path: req.originalUrl });
    };
}

export function wrap(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
    return (req, res, next) => {
        fn(req, res, next).catch(next);
    };
}
