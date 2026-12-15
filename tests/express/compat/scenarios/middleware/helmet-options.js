/* helmet with options: CSP directives and a nonce, HSTS, frameguard, referrer policy, disabled parts */
const crypto = require('crypto');
const helmet = require('helmet');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => { res.locals.nonce = crypto.randomBytes(8).toString('hex'); next(); });
    app.use(helmet({
        contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", (req, res) => `'nonce-${res.locals.nonce}'`], upgradeInsecureRequests: null } },
        strictTransportSecurity: { maxAge: 86400, preload: true },
        frameguard: { action: 'deny' },
        referrerPolicy: { policy: ['origin', 'unsafe-url'] },
        crossOriginEmbedderPolicy: true,
        xPoweredBy: false,
        xDnsPrefetchControl: { allow: true },
    }));
    app.get('/', (req, res) => res.send(`<script nonce="${res.locals.nonce}"></script>`));
    app.use('/report', helmet.contentSecurityPolicy({ reportOnly: true, directives: { defaultSrc: ["'none'"], reportUri: '/csp' } }), (req, res) => res.send('report only'));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/' });
    await t.request({ path: '/report' });
};
