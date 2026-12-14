/* The namespace import: the exports of express and its types, the application coming from elsewhere (with
 * esModuleInterop a namespace cannot be called). */
import * as express from 'express';

export function routes(app: express.Express): express.Router {
    const router = express.Router({ mergeParams: true, caseSensitive: false, strict: false });
    router.use(express.json({ limit: '1mb' }));
    router.post('/items', (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (!req.body) return next(new Error('no body'));
        res.status(201).json(req.body);
    });
    app.use('/v1', router);
    return router;
}

export const logger: express.RequestHandler = (req, res, next) => {
    const started = Date.now();
    res.on('finish', () => console.log(req.method, req.url, res.statusCode, Date.now() - started));
    next();
};

export const errors: express.ErrorRequestHandler = (err, _req, res, _next) => {
    res.status(typeof err.status === 'number' ? err.status : 500).end();
};

export function settings(app: express.Application): void {
    app.set('trust proxy', 1);
    app.use(logger);
    app.use(errors);
}
