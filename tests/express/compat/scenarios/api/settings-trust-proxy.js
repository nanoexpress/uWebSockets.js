/* trust proxy in its forms: what req.ip, ips, protocol, secure, hostname, host and subdomains say */
const express = require('express');

module.exports = async (t) => {
    const settings = [false, true, 1, 2, 'loopback', '127.0.0.1', '10.0.0.0/8, 127.0.0.1', (ip, i) => i < 1, 'uniquelocal'];
    const headers = { 'X-Forwarded-For': '203.0.113.9, 10.0.0.2', 'X-Forwarded-Proto': 'https, http', 'X-Forwarded-Host': 'api.shop.example.com:8443', Host: 'compat.test:3000' };
    for (const setting of settings) {
        const app = express();
        app.set('trust proxy', setting);
        app.get('/', (req, res) => res.json({
            ip: req.ip, ips: req.ips, protocol: req.protocol, secure: req.secure,
            hostname: req.hostname, host: req.host, subdomains: req.subdomains,
        }));
        await t.listen(app);
        await t.request({ path: '/', headers });
        await t.request({ path: '/', headers: { Host: 'a.b.compat.test' } });
    }
};
