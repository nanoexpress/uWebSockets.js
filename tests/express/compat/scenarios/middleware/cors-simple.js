/* cors with its defaults: simple requests with and without Origin, and the preflight */
const cors = require('cors');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(cors());
    app.get('/', (req, res) => res.json({ ok: true }));
    app.put('/', (req, res) => res.json({ put: true }));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/', headers: { Origin: 'https://site.example' } });
    await t.request({ method: 'OPTIONS', path: '/', headers: { Origin: 'https://site.example', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'X-Custom, Content-Type' } });
    await t.request({ method: 'PUT', path: '/', headers: { Origin: 'https://site.example' } });
};
