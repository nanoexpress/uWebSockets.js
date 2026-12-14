/* Augmenting express-serve-static-core, the module of @types/express that has the types of requests and
 * responses: without @types/express there is no such module, and this package's types are not in it. Augment
 * the module 'express' or the global namespace Express instead (as in express/augment-*.ts). Each line marked
 * "differs" compiles with @types/express and is an error with this package's declarations, and no other line is. */
import express from 'express';

declare module 'express-serve-static-core' { // differs: a module that only @types/express brings
    interface Request {
        region?: string;
    }
}

const app = express();
app.get('/', (req, res) => {
    res.send(req.region); // differs: express-serve-static-core is not where this package's types are
});

export default app;
