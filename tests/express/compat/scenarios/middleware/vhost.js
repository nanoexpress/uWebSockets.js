/* vhost: applications chosen by the Host, with wildcards and req.vhost */
const vhost = require('vhost');
const express = require('express');

module.exports = async (t) => {
    const main = express();
    main.get('/', (req, res) => res.send('main site'));
    const api = express();
    api.get('/', (req, res) => res.json({ host: req.vhost.host, hostname: req.vhost.hostname, length: req.vhost.length }));
    const users = express();
    users.get('/', (req, res) => res.send(`user site ${req.vhost[0]}`));
    const app = express();
    app.use(vhost('api.example.com', api));
    app.use(vhost('*.users.example.com', users));
    app.use(vhost('example.com', main));
    app.use((req, res) => res.status(404).send(`no vhost for ${req.hostname}`));
    await t.listen(app);
    for (const host of ['example.com', 'api.example.com:8080', 'ada.users.example.com', 'API.EXAMPLE.COM', 'other.test']) await t.request({ path: '/', host });
};
