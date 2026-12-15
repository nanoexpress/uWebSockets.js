/* Router options: mergeParams, caseSensitive, strict; router.route and router.all; a router as a handler */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const merged = express.Router({ mergeParams: true });
    merged.get('/:child', (req, res) => res.json(req.params));
    const unmerged = express.Router();
    unmerged.get('/:child', (req, res) => res.json(req.params));
    const strict = express.Router({ strict: true, caseSensitive: true });
    strict.get('/Exact/', (req, res) => res.send('exact with slash'));
    strict.all('/any', (req, res) => res.send(`all ${req.method}`));
    strict.route('/chain').get((req, res) => res.send('chain get')).delete((req, res) => res.send('chain delete'));
    app.use('/m/:parent', merged);
    app.use('/u/:parent', unmerged);
    app.use('/s', strict);
    app.get('/direct', express.Router().use((req, res) => res.send('router as handler')));
    await t.listen(app);
    for (const path of ['/m/p/c', '/u/p/c', '/s/Exact/', '/s/exact/', '/s/Exact', '/s/any', '/s/chain', '/direct']) await t.request({ path });
    await t.request({ method: 'DELETE', path: '/s/chain' });
    await t.request({ method: 'PATCH', path: '/s/any' });
};
