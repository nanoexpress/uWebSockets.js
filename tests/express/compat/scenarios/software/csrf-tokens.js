/* csrf-csrf (a signed cookie) and csrf-sync (the session) over express-session: tokens given, accepted from header and form, refused, renewed, revoked */
const cookieParser = require('cookie-parser');
const { doubleCsrf } = require('csrf-csrf');
const { csrfSync } = require('csrf-sync');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const double = doubleCsrf({
        getSecret: () => 'secret', getSessionIdentifier: (req) => req.session.id, cookieName: 'csrf', cookieOptions: { secure: false, sameSite: 'strict' },
        getCsrfTokenFromRequest: (req) => req.headers['x-csrf-token'] ?? req.body?._csrf,
    });
    const synchronised = csrfSync({ getTokenFromRequest: (req) => (req.is('application/x-www-form-urlencoded') ? req.body._csrf : req.headers['x-csrf-token']) });
    const app = express();
    app.use(session({ secret: 'secret', resave: false, saveUninitialized: true }));
    app.use(cookieParser());
    app.use(express.urlencoded({ extended: false }), express.json());
    app.get('/double/token', (req, res) => res.json({ token: double.generateCsrfToken(req, res) }));
    app.get('/double/renewed', (req, res) => res.json({ token: double.generateCsrfToken(req, res, { overwrite: true }) }));
    app.post('/double', double.doubleCsrfProtection, (req, res) => res.json({ done: true, next: typeof req.csrfToken, token: req.csrfToken() }));
    const guarded = express.Router();
    guarded.use(synchronised.csrfSynchronisedProtection);
    guarded.get('/token', (req, res) => res.json({ token: synchronised.generateToken(req) }));
    guarded.post('/', (req, res) => res.json({ done: true }));
    guarded.delete('/token', (req, res) => {
        synchronised.revokeToken(req);
        res.sendStatus(204);
    });
    app.use('/session', guarded);
    app.use((err, req, res, next) => {
        const refused = err === double.invalidCsrfTokenError ? 'double' : err === synchronised.invalidCsrfTokenError ? 'session' : undefined;
        res.status(err.statusCode || 500).json({ refused, code: err.code, message: err.message });
    });
    await t.listen(app);

    const jar = new Map();
    const send = async (method, path, { headers, body } = {}) => {
        const Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
        const response = await t.request({ method, path, headers: { ...(Cookie ? { Cookie } : {}), ...headers }, body });
        for (const each of [].concat(response.headers['set-cookie'] ?? [])) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(each);
            jar.set(name, value);
        }
        return response.text ? JSON.parse(response.text) : undefined;
    };
    const form = (token) => ({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: token }).toString() });
    const header = (token) => ({ headers: { 'X-CSRF-Token': token } });

    await send('GET', '/double/token');
    const { token } = await send('GET', '/double/token');
    await send('POST', '/double', header(token));
    await send('POST', '/double', form(token));
    await send('POST', '/double', header(token.replace(/.$/, (last) => (last === '0' ? '1' : '0'))));
    await send('POST', '/double');
    const { token: renewed } = await send('GET', '/double/renewed');
    await send('POST', '/double', header(token));
    await send('POST', '/double', header(renewed));

    const { token: synced } = await send('GET', '/session/token');
    await send('POST', '/session', header(synced));
    await send('POST', '/session', form(synced));
    await send('POST', '/session', header('wrong'));
    await send('DELETE', '/session/token', header(synced));
    await send('POST', '/session', header(synced));
};
