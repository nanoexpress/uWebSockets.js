/* import = require, as CommonJS code and the typings of middleware write it: the export is callable and is the
 * namespace of the types. */
import express = require('express');

const app = express();
const router = express.Router();

router.get('/', (_req: express.Request, res: express.Response) => {
    res.send('home');
});
app.use(express.text({ type: 'text/plain' }), router);

function onError(err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction): void {
    res.status(500).send(err.message);
}
app.use(onError);

export = app;
