/* req.host, hostname, subdomains and protocol for Host values with ports, IPv6, no Host */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.json({ host: req.host, hostname: req.hostname, subdomains: req.subdomains, protocol: req.protocol, url: req.url }));
    await t.listen(app);
    for (const host of ['example.com', 'example.com:8080', 'a.b.example.com', '[::1]:3000', '[::1]', '127.0.0.1:80', 'UPPER.Example.COM', '']) {
        await t.request({ path: '/', host });
    }
    await t.request({ path: '/', host: null });
};
