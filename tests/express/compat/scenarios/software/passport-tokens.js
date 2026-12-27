/* passport-jwt, passport-http (Basic and Digest), passport-http-bearer and express-bearer-token: who is let in, the challenges, several strategies on one route */
const crypto = require('crypto');
const bearerToken = require('express-bearer-token');
const jwt = require('jsonwebtoken');
const passport = require('passport');
const { BasicStrategy, DigestStrategy } = require('passport-http');
const { Strategy: BearerStrategy } = require('passport-http-bearer');
const { ExtractJwt, Strategy: JwtStrategy } = require('passport-jwt');
const express = require('express');

module.exports = async (t) => {
    const users = { ann: { id: 1, name: 'ann', password: 'secret' } };
    passport.use(new JwtStrategy({
        jwtFromRequest: ExtractJwt.fromExtractors([ExtractJwt.fromAuthHeaderAsBearerToken(), ExtractJwt.fromUrlQueryParameter('jwt'), (req) => req.cookies?.jwt]),
        secretOrKey: 'key', issuer: 'compat', audience: 'app', passReqToCallback: true,
    }, (req, payload, done) => {
        t.record('jwt', { path: req.path, payload });
        done(null, users[payload.sub] ?? false, { message: 'no such user' });
    }));
    passport.use(new BasicStrategy((name, password, done) => {
        if (name === 'broken') return done(new Error('database down'));
        done(null, users[name]?.password === password ? users[name] : false);
    }));
    passport.use(new DigestStrategy({ qop: 'auth', realm: 'compat' }, (name, done) => (users[name] ? done(null, users[name], users[name].password) : done(null, false)), (params, done) => {
        t.record('digest', { uri: params.nonce.length > 0, nc: params.nc });
        done(null, true);
    }));
    passport.use(new BearerStrategy((token, done) => (token === 'opaque' ? done(null, users.ann, { scope: 'read' }) : done(null, false, { message: 'expired' }))));
    const app = express();
    app.use(passport.initialize());
    app.use(require('cookie-parser')());
    const show = (req, res) => res.json({ user: req.user?.name, info: req.authInfo, authenticated: req.isAuthenticated?.() });
    app.get('/jwt', passport.authenticate('jwt', { session: false }), show);
    app.get('/basic', passport.authenticate('basic', { session: false }), show);
    app.get('/digest', passport.authenticate('digest', { session: false }), show);
    app.all('/bearer', express.urlencoded({ extended: false }), passport.authenticate('bearer', { session: false }), show);
    app.get('/any', passport.authenticate(['bearer', 'basic', 'jwt'], { session: false }), show);
    app.get('/message', (req, res, next) => passport.authenticate('jwt', { session: false }, (err, user, info) => (user ? res.send(user.name) : res.status(401).json({ info: info?.message })))(req, res, next));
    app.all('/token', express.urlencoded({ extended: false }), bearerToken({ cookie: { signed: false, key: 'token' } }), (req, res) => res.json({ token: req.token }));
    app.use((err, req, res, next) => res.status(500).send(err.message));
    await t.listen(app);

    const token = (claims, key = 'key', options = {}) => jwt.sign(claims, key, { issuer: 'compat', audience: 'app', ...options });
    const bearer = (value) => ({ Authorization: `Bearer ${value}` });
    const basic = (name, password) => ({ Authorization: 'Basic ' + Buffer.from(`${name}:${password}`).toString('base64') });
    const good = token({ sub: 'ann' });
    await t.request({ path: '/jwt', headers: bearer(good) });
    await t.request({ path: `/jwt?jwt=${good}` });
    await t.request({ path: '/jwt', headers: { Cookie: `jwt=${good}` } });
    for (const each of [token({ sub: 'bob' }), token({ sub: 'ann' }, 'other key'), token({ sub: 'ann' }, 'key', { audience: 'other' }), token({ sub: 'ann' }, 'key', { expiresIn: -1 }), 'garbage']) await t.request({ path: '/message', headers: bearer(each) });
    await t.request({ path: '/jwt' });
    for (const each of [['ann', 'secret'], ['ann', 'wrong'], ['broken', 'x']]) await t.request({ path: '/basic', headers: basic(...each) });
    await t.request({ path: '/basic' });
    await t.request({ path: '/basic', headers: { Authorization: 'Basic' } });

    const challenge = await t.request({ path: '/digest' });
    const nonce = /nonce="([^"]+)"/.exec(challenge.headers['www-authenticate'])?.[1];
    const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');
    const digest = (password) => {
        const response = md5([md5(`ann:compat:${password}`), nonce, '00000001', 'cnonce', 'auth', md5('GET:/digest')].join(':'));
        return { Authorization: `Digest username="ann", realm="compat", nonce="${nonce}", uri="/digest", algorithm=MD5, qop=auth, nc=00000001, cnonce="cnonce", response="${response}"` };
    };
    await t.request({ path: '/digest', headers: digest('secret') });
    await t.request({ path: '/digest', headers: digest('wrong') });

    await t.request({ path: '/bearer', headers: bearer('opaque') });
    await t.request({ path: '/bearer', headers: bearer('old') });
    await t.request({ path: '/bearer?access_token=opaque' });
    await t.request({ method: 'POST', path: '/bearer', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'access_token=opaque' });
    await t.request({ path: '/bearer?access_token=opaque', headers: bearer('opaque') });
    await t.request({ path: '/any' });
    await t.request({ path: '/any', headers: basic('ann', 'secret') });
    await t.request({ path: '/token?access_token=query' });
    await t.request({ path: '/token', headers: bearer('header') });
    await t.request({ path: '/token', headers: { Cookie: 'token=cookie' } });
    await t.request({ method: 'POST', path: '/token', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...bearer('twice') }, body: 'access_token=body' });
};
