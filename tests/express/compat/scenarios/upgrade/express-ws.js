/* express-ws on the server of app.listen(): app.ws() routes with parameters, middleware and routers, beside HTTP ones */
const express = require('express');
const expressWs = require('express-ws');
const { urlOf, connect } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    const server = await t.listen(app);
    const { getWss, applyTo } = expressWs(app, server);
    app.use((req, res, next) => {
        req.seen = [req.method, req.path, req.query.name ?? null];
        next();
    });
    app.ws('/echo/:id', (ws, req) => {
        ws.send(`${req.params.id} ${JSON.stringify(req.seen)} ${req.protocol} ${req.ip}`);
        ws.on('message', (data) => ws.send(`${req.params.id}: ${data}`));
    });
    app.get('/echo/:id', (req, res) => res.send(`page ${req.params.id}`));
    const router = express.Router();
    applyTo(router);
    router.ws('/inner', (ws) => ws.close(4000, 'from the router'));
    app.use('/router', router);
    app.ws('/fails', () => {
        throw new Error('in the handler');
    });
    app.use((err, req, res, next) => {
        t.record('error handler', err.message);
        req.ws.close(4001, err.message);
    });

    const url = urlOf(t);
    const ws = connect(`${url}/echo/7?name=ann`);
    t.record('opened', [await ws.opened, await ws.next()]);
    ws.send('hello');
    t.record('echo', await ws.next());
    t.record('clients', getWss().clients.size);
    await t.request({ path: '/echo/7' });
    ws.close();
    await ws.closed;
    t.record('router', await connect(`${url}/router/inner`).closed);
    t.record('fails', await connect(`${url}/fails`).closed);
    t.record('no route', await connect(`${url}/nowhere`).closed);
};
