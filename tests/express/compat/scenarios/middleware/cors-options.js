/* cors with origin lists and patterns, credentials, exposed and allowed headers, maxAge, methods */
const cors = require('cors');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const options = {
        origin: ['https://a.example', /\.b\.example$/],
        credentials: true,
        exposedHeaders: ['X-Total', 'X-Page'],
        allowedHeaders: 'Content-Type,Authorization',
        methods: ['GET', 'POST'],
        maxAge: 600,
    };
    app.options('/api', cors(options));
    app.use('/api', cors(options), (req, res) => res.set('X-Total', '9').send('api'));
    app.use('/single', cors({ origin: 'https://only.example', optionsSuccessStatus: 200 }), (req, res) => res.send('single'));
    await t.listen(app);
    for (const origin of ['https://a.example', 'https://x.b.example', 'https://evil.example']) {
        await t.request({ path: '/api', headers: { Origin: origin } });
        await t.request({ method: 'OPTIONS', path: '/api', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
    }
    await t.request({ path: '/single', headers: { Origin: 'https://other.example' } });
    await t.request({ method: 'OPTIONS', path: '/single', headers: { Origin: 'https://only.example', 'Access-Control-Request-Method': 'GET' } });
};
