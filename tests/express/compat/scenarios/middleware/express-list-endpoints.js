/* express-list-endpoints: reads the routes of an app with routers and sub-apps */
const listEndpoints = require('express-list-endpoints');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/a', (req, res) => res.end());
    app.route('/b').post((req, res) => res.end()).put((req, res) => res.end());
    const router = express.Router();
    router.get('/c/:id', (req, res) => res.end());
    router.delete('/c/:id', (req, res) => res.end());
    app.use('/r', router);
    const sub = express();
    sub.patch('/d', (req, res) => res.end());
    app.use('/sub', sub);
    t.record('endpoints', listEndpoints(app));
};
