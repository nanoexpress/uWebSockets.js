/* oidc-provider mounted on Express: discovery and keys, a code flow through the application's own login and consent, tokens, refresh, user info, introspection, client credentials, refusals */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

module.exports = async (t) => {
    const { Provider } = await import('oidc-provider');
    const key = crypto.createPrivateKey(fs.readFileSync(path.join(__dirname, '../../../../../misc/key.pem'))).export({ format: 'jwk' });
    const provider = new Provider('http://compat.test/oidc', {
        clients: [{ client_id: 'app', client_secret: 'secret', grant_types: ['authorization_code', 'refresh_token', 'client_credentials'], redirect_uris: ['http://client.test/cb'], response_types: ['code'] }],
        jwks: { keys: [{ ...key, use: 'sig', alg: 'RS256', kid: 'test' }] }, cookies: { keys: ['key'] }, claims: { openid: ['sub'], profile: ['name'] }, scopes: ['openid', 'offline_access', 'api'],
        features: { devInteractions: { enabled: false }, clientCredentials: { enabled: true }, introspection: { enabled: true }, revocation: { enabled: true } },
        interactions: { url: (ctx, interaction) => `/login/${interaction.uid}` }, ttl: { AccessToken: 60, AuthorizationCode: 60, ClientCredentials: 60, Grant: 600, IdToken: 60, Interaction: 60, RefreshToken: 600, Session: 600 },
        findAccount: (ctx, id) => ({ accountId: id, claims: () => ({ sub: id, name: `name of ${id}` }) }),
    });
    provider.on('grant.success', (ctx) => t.record('grant', ctx.oidc.params.grant_type));
    provider.on('authorization.error', (ctx, err) => t.record('refused', err.message));
    const app = express();
    app.get('/login/:uid', async (req, res) => {
        const { prompt, params } = await provider.interactionDetails(req, res);
        res.json({ prompt: prompt.name, reasons: prompt.reasons, client: params.client_id });
    });
    app.post('/login/:uid', express.urlencoded({ extended: false }), async (req, res) => {
        const { prompt, params, session } = await provider.interactionDetails(req, res);
        if (prompt.name === 'login') return provider.interactionFinished(req, res, { login: { accountId: req.body.user } }, { mergeWithLastSubmission: false });
        const grant = new provider.Grant({ accountId: session.accountId, clientId: params.client_id });
        grant.addOIDCScope('openid profile offline_access');
        await provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
    });
    app.use('/oidc', provider.callback());
    app.use((err, req, res, next) => res.status(err.status || 500).json({ name: err.name, message: err.message }));
    await t.listen(app);

    const jar = new Map();
    const send = async (method, target, { form, headers } = {}) => {
        const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
        const response = await t.request({
            method, path: target.replace('http://compat.test', ''), headers: { ...(cookie ? { Cookie: cookie } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...headers },
            body: form && new URLSearchParams(form).toString(),
        });
        for (const each of [].concat(response.headers['set-cookie'] ?? [])) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(each);
            if (value === '') jar.delete(name);
            else jar.set(name, value);
        }
        return response;
    };
    const basic = { Authorization: `Basic ${Buffer.from('app:secret').toString('base64')}` };
    await send('GET', '/oidc/.well-known/openid-configuration');
    await send('GET', '/oidc/jwks');

    const verifier = 'a-verifier-that-is-long-enough-to-be-accepted-1234567890';
    const query = new URLSearchParams({ client_id: 'app', response_type: 'code', redirect_uri: 'http://client.test/cb', scope: 'openid profile offline_access', prompt: 'consent', state: 'state', nonce: 'nonce', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    let response = await send('GET', `/oidc/auth?${query}`);
    for (const form of [{ user: 'ann' }, { consent: 'yes' }]) {
        const { location } = response.headers;
        await send('GET', location);
        response = await send('POST', location, { form });
        response = await send('GET', response.headers.location);
    }
    const code = new URL(response.headers.location).searchParams.get('code');
    const exchange = { grant_type: 'authorization_code', code, redirect_uri: 'http://client.test/cb', code_verifier: verifier };
    const tokens = (await send('POST', '/oidc/token', { form: exchange, headers: basic })).json();
    await send('GET', '/oidc/me', { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    await send('POST', '/oidc/token/introspection', { form: { token: tokens.access_token }, headers: basic });
    const renewed = (await send('POST', '/oidc/token', { form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, headers: basic })).json();
    await send('POST', '/oidc/token/revocation', { form: { token: renewed.access_token }, headers: basic });
    await send('GET', '/oidc/me', { headers: { Authorization: `Bearer ${renewed.access_token}` } });
    await send('POST', '/oidc/token', { form: exchange, headers: basic });
    await send('POST', '/oidc/token', { form: { grant_type: 'client_credentials', scope: 'api' }, headers: basic });
    await send('POST', '/oidc/token', { form: { grant_type: 'client_credentials' }, headers: { Authorization: 'Basic bm9uZTpub25l' } });
    await send('GET', '/oidc/auth?client_id=none&response_type=code', { headers: { Accept: 'text/html' } });
    await send('GET', '/oidc/nowhere');
    await send('GET', '/login/none');
};
