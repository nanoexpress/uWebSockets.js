/* express as an ES module: the default export and the named exports an application imports */
module.exports = async (t) => {
    const namespace = await import('express');
    const express = namespace.default;
    t.record('named exports', ['json', 'urlencoded', 'text', 'raw', 'static', 'Router', 'Route', 'application', 'request', 'response'].map((name) => [name, typeof namespace[name]]));
    t.record('default is callable', typeof express);
    const app = express();
    const router = namespace.Router();
    router.post('/', namespace.json(), (req, res) => res.json(req.body));
    app.use('/r', router);
    await t.listen(app);
    await t.request({ method: 'POST', path: '/r', headers: { 'Content-Type': 'application/json' }, body: '{"esm":true}' });
};
