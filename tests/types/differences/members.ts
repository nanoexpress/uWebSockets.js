/* What @types/express declares and this package does not have: each line marked "differs" compiles
 * with @types/express and is an error with this package's declarations, and no other line is. */
import express from 'express';

const app = express();

app.get('/', (req, res) => {
    res.json(req.accepted.map((type) => type.value)); // differs: Express 5 has no req.accepted (a leftover of Express 3 in @types)
    res.charset = 'utf-8'; // differs: Express 5 has no res.charset (a leftover of Express 3 in @types)
    res.end();
});

console.log(app._router); // differs: Express 5 has no app._router; app.router is the router
app.listen({ fd: 3 }); // differs: listen() takes a port, a host, a path or { port, host, path }, not a handle or a file descriptor

app.use((req, res, next) => {
    console.log(req.path, res.statusCode);
    next();
});

export default app;
