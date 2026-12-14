/* The default import, as most applications write it: express() and its exports, and the types through the same name. */
import express from 'express';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use('/assets', express.static('public'));

const api = express.Router();
api.get('/users/:id', (req: express.Request<{ id: string }>, res: express.Response) => {
    res.json({ id: req.params.id });
});
app.use('/api', api);

const notFound: express.RequestHandler = (req, res) => {
    res.status(404).send(`${req.method} ${req.originalUrl} not found`);
};
const onError: express.ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(500).json({ message: err instanceof Error ? err.message : String(err) });
};
app.use(notFound, onError);

export function configure(target: express.Application): express.Application {
    return target.disable('x-powered-by');
}
export const configured: express.Express = app;
export const router: express.Router = api;
export const next: express.NextFunction = () => {};
