/* better-auth on Express with a database in memory: sign up, sign in, the session in cookies and read in a route, sign out, refusals */
const express = require('express');

module.exports = async (t) => {
    const { betterAuth } = await import('better-auth');
    const { memoryAdapter } = await import('better-auth/adapters/memory');
    const { fromNodeHeaders, toNodeHandler } = await import('better-auth/node');
    let ids = 0;
    const auth = betterAuth({
        baseURL: 'http://compat.test', secret: 'a secret of at least thirty-two characters', telemetry: { enabled: false }, logger: { disabled: true },
        database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
        emailAndPassword: { enabled: true, password: { hash: async (password) => `hash of ${password}`, verify: async ({ hash, password }) => hash === `hash of ${password}` } },
        trustedOrigins: ['http://client.test'], rateLimit: { enabled: false }, advanced: { database: { generateId: () => `id-${++ids}` } },
    });
    const app = express();
    app.all('/api/auth/*splat', toNodeHandler(auth));
    app.use(express.json());
    app.get('/me', async (req, res) => {
        const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
        if (session === null) return res.status(401).json({ error: 'sign in first' });
        res.json({ name: session.user.name, email: session.user.email });
    });
    app.post('/echo', (req, res) => res.json(req.body));
    await t.listen(app);

    const jar = new Map();
    const send = async (method, path, body, headers = {}) => {
        const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
        const response = await t.request({
            method, path, headers: { Origin: 'http://compat.test', ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
            body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        });
        for (const each of [].concat(response.headers['set-cookie'] ?? [])) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(each);
            if (/max-age=0/i.test(each)) jar.delete(name);
            else jar.set(name, value);
        }
    };
    const ann = { name: 'Ann', email: 'ann@client.test', password: 'long enough' };
    await send('GET', '/api/auth/ok');
    await send('GET', '/me');
    await send('POST', '/api/auth/sign-up/email', ann);
    await send('GET', '/me');
    await send('GET', '/api/auth/get-session');
    await send('POST', '/api/auth/sign-out', {});
    await send('GET', '/me');
    await send('POST', '/api/auth/sign-in/email', { ...ann, password: 'not this one' });
    await send('POST', '/api/auth/sign-in/email', { email: ann.email, password: ann.password, rememberMe: false });
    await send('GET', '/me');
    await send('POST', '/api/auth/sign-up/email', { ...ann, password: 'x' });
    await send('POST', '/api/auth/sign-in/email', ann, { Origin: 'http://evil.test' });
    await send('POST', '/api/auth/sign-in/email', '{not json');
    await send('GET', '/api/auth/none');
    await send('POST', '/echo', { a: 1 });
};
