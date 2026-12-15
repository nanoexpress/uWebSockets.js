/* express-session on memorystore, session-file-store and connect-redis (a client in memory): counted visits, a login that regenerates, expiry, a session destroyed elsewhere, a store that fails */
const session = require('express-session');
const makeMemoryStore = require('memorystore');
const makeFileStore = require('session-file-store');
const express = require('express');

module.exports = async (t) => {
    const { RedisStore } = await import('connect-redis');
    const entries = new Map();
    const redis = {
        down: false,
        async get(key) {
            if (this.down) throw new Error('redis is down');
            return entries.get(key) ?? null;
        },
        async set(key, value, options) {
            t.record('redis set', options);
            entries.set(key, value);
        },
        async expire(key, seconds) {
            t.record('redis expire', seconds);
        },
        async del(keys) {
            t.record('redis del', [].concat(keys).length);
            for (const key of [].concat(keys)) entries.delete(key);
        },
    };
    const MemoryStore = makeMemoryStore(session);
    const FileStore = makeFileStore(session);
    const stores = {
        memory: new MemoryStore({ ttl: 60000, max: 2, stale: false, noDisposeOnSet: true }),
        file: new FileStore({ path: `${t.dir}/sessions`, ttl: 60, retries: 0, reapInterval: -1, logFn: () => {} }),
        redis: new RedisStore({ client: redis, prefix: 'app:', ttl: 60 }),
    };
    const app = express();
    for (const [name, store] of Object.entries(stores)) {
        const site = express.Router();
        site.use(session({ store, name: `${name}.sid`, secret: ['new secret', 'old secret'], resave: false, saveUninitialized: false, rolling: name === 'redis', cookie: { maxAge: name === 'redis' ? 30000 : undefined } }));
        site.get('/', (req, res) => {
            req.session.visits = (req.session.visits ?? 0) + 1;
            res.json({ visits: req.session.visits, user: req.session.user ?? null });
        });
        site.post('/login', express.json(), (req, res, next) => {
            const { visits } = req.session;
            req.session.regenerate((err) => {
                if (err) return next(err);
                Object.assign(req.session, { user: req.body.user, visits });
                req.session.save((err) => (err ? next(err) : res.redirect(303, `/${name}`)));
            });
        });
        site.post('/logout', (req, res, next) => req.session.destroy((err) => (err ? next(err) : res.clearCookie(`${name}.sid`).end('bye'))));
        app.use(`/${name}`, site);
    }
    app.use((err, req, res, next) => res.status(500).json({ message: err.message }));
    await t.listen(app);

    let cookie;
    for (const name of Object.keys(stores)) {
        cookie = undefined;
        const send = async (method, path, body) => {
            const response = await t.request({ method, path: `/${name}${path}`, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
            if (response.cookies !== '') cookie = response.cookies;
        };
        await send('GET', '');
        await send('GET', '');
        const before = cookie;
        await send('POST', '/login', { user: 'ann' });
        await send('GET', '');
        /* the session before the login is gone */
        await t.request({ path: `/${name}`, headers: { Cookie: before } });
        await send('POST', '/logout');
        await send('GET', '');
        t.clock.advance(120000);
        await send('GET', '');
    }
    redis.down = true;
    await t.request({ path: '/redis', headers: { Cookie: cookie } });
};
