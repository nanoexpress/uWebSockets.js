/* passport-oauth2 with sessions and connect-ensure-login: sent to the provider with a state and PKCE, back with a code, then where the user wanted to go; refusals */
const ensureLogin = require('connect-ensure-login');
const passport = require('passport');
const OAuth2Strategy = require('passport-oauth2');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const provider = await t.upstream(({ url, body }) => {
        const form = new URLSearchParams(body);
        t.record('token request', { url, grant: form.get('grant_type'), code: form.get('code'), redirect: form.get('redirect_uri'), verifier: form.get('code_verifier')?.length });
        if (form.get('code') !== 'good') return { status: 400, reason: 'Bad Request', headers: { 'Content-Type': 'application/json' }, body: '{"error":"invalid_grant","error_description":"code is used"}' };
        return { headers: { 'Content-Type': 'application/json' }, body: '{"access_token":"at","refresh_token":"rt","token_type":"bearer","name":"ann"}' };
    });
    passport.serializeUser((user, done) => done(null, user.name));
    passport.deserializeUser((name, done) => done(null, { name }));
    passport.use('provider', new OAuth2Strategy({
        authorizationURL: 'http://provider.test/authorize', tokenURL: `http://127.0.0.1:${provider}/token`, clientID: 'id', clientSecret: 'secret', callbackURL: 'http://compat.test/callback', scopeSeparator: ',', state: true, pkce: true, passReqToCallback: true,
    }, (req, accessToken, refreshToken, params, profile, done) => {
        t.record('verified', { accessToken, refreshToken, name: params.name, path: req.path });
        done(null, { name: params.name });
    }));
    const app = express();
    app.use(session({ secret: 'secret', resave: false, saveUninitialized: false }));
    app.use(passport.session());
    app.get('/login', passport.authenticate('provider', { scope: ['profile', 'email'] }));
    app.get('/callback', passport.authenticate('provider', { failWithError: true, successReturnToOrRedirect: '/', keepSessionInfo: true }));
    app.get('/private', ensureLogin.ensureLoggedIn('/login'), (req, res) => res.send(`private of ${req.user.name}`));
    app.get('/welcome', ensureLogin.ensureLoggedOut('/private'), (req, res) => res.send('log in first'));
    app.post('/logout', (req, res, next) => req.logout((err) => (err ? next(err) : res.redirect('/welcome'))));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ name: err.name, message: err.message, code: err.code }));
    await t.listen(app);

    let cookie;
    const visit = async (path, method = 'GET') => {
        const response = await t.request({ method, path, headers: cookie === undefined ? {} : { Cookie: cookie } });
        const set = [].concat(response.headers['set-cookie'] ?? [])[0];
        if (set !== undefined) cookie = set.split(';')[0];
        return response;
    };
    await visit('/welcome');
    await visit('/private?from=start');
    const { headers } = await visit('/login');
    const authorize = new URL(headers.location);
    t.record('authorize', { origin: authorize.origin, names: [...authorize.searchParams.keys()] });
    const state = authorize.searchParams.get('state');
    await visit(`/callback?code=good&state=${state}x`);
    const again = await visit('/login');
    const second = new URL(again.headers.location).searchParams.get('state');
    await visit(`/callback?code=good&state=${second}`);
    await visit('/private?from=start');
    await visit('/welcome');
    await visit('/logout', 'POST');
    await visit('/private');
    await visit('/callback?error=access_denied&error_description=The+user+said+no');
    const third = new URL((await visit('/login')).headers.location).searchParams.get('state');
    await visit(`/callback?code=used&state=${third}`);
};
