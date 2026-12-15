/* cors with an origin function and an options delegate, and preflightContinue */
const cors = require('cors');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const allow = new Set(['https://ok.example']);
    app.use('/fn', cors({ origin: (origin, callback) => setTimeout(() => (origin === 'https://error.example' ? callback(new Error('origin refused')) : callback(null, allow.has(origin))), 2) }));
    app.use('/fn', (req, res) => res.send('fn'));
    app.use('/delegate', cors((req, callback) => callback(null, { origin: req.get('X-Tenant') === 'pro', credentials: true })), (req, res) => res.send('delegate'));
    app.use('/continue', cors({ preflightContinue: true }), (req, res) => res.status(299).send(`reached ${req.method}`));
    app.use((err, req, res, next) => res.status(403).send(err.message));
    await t.listen(app);
    for (const origin of ['https://ok.example', 'https://nope.example', 'https://error.example']) await t.request({ path: '/fn', headers: { Origin: origin } });
    await t.request({ path: '/delegate', headers: { Origin: 'https://x.example', 'X-Tenant': 'pro' } });
    await t.request({ path: '/delegate', headers: { Origin: 'https://x.example' } });
    await t.request({ method: 'OPTIONS', path: '/continue', headers: { Origin: 'https://x.example', 'Access-Control-Request-Method': 'DELETE' } });
};
