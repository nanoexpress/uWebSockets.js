/* The automatic OPTIONS answer (Allow) for routes with several methods, and an explicit one */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/a', (req, res) => res.send('a'));
    app.post('/a', (req, res) => res.send('a'));
    app.route('/b').put((req, res) => res.end()).delete((req, res) => res.end());
    app.all('/all', (req, res) => res.send(req.method));
    app.options('/explicit', (req, res) => res.set('Allow', 'NOTHING').sendStatus(204));
    app.get('/explicit', (req, res) => res.send('x'));
    const router = express.Router();
    router.patch('/c', (req, res) => res.end());
    app.use('/r', router);
    await t.listen(app);
    for (const path of ['/a', '/b', '/all', '/explicit', '/r/c', '/none']) await t.request({ method: 'OPTIONS', path });
};
