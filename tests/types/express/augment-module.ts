/* Augmenting the module 'express' itself, as @types/cookie-parser does: the added members are on express.Request,
 * which handlers name. (With @types/express a member added this way has to be optional, or one the request has,
 * for a handler that names express.Request to be taken by app.get.) */
import express from 'express';

declare module 'express' {
    interface Request {
        traceId?: string;
    }
}

function trace(req: express.Request, _res: express.Response, next: express.NextFunction): void {
    req.traceId = req.get('x-trace-id');
    next();
}

const app = express();
app.use(trace);
app.get('/', (req: express.Request, res: express.Response) => res.json({ traceId: req.traceId }));

export default app;
