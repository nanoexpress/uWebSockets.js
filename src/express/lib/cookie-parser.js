'use strict';

/* cookie-parser@1.4.7: express.cookieParser(secret, options), in place of the npm package: req.cookies, req.signedCookies
 * and req.secret. It parses with ./cookie.js and verifies with ./cookie-signature.js */

const { parse, mayHavePrefixed } = require('./cookie');
const { unsign } = require('./cookie-signature');

const secretsOf = (secret) => (!secret || Array.isArray(secret) ? secret || [] : [secret]);

/* The value of "j:" and a JSON text, else undefined */
function JSONCookie(str) {
    if (typeof str !== 'string' || !str.startsWith('j:')) return undefined;
    try {
        return JSON.parse(str.slice(2));
    } catch {
        return undefined;
    }
}

/* Puts the values of the JSON cookies in the place of their texts; one that reads as a falsy value stays a text */
function JSONCookies(cookies) {
    for (const name of Object.keys(cookies)) {
        const value = JSONCookie(cookies[name]);
        if (value) cookies[name] = value;
    }
    return cookies;
}

/* The value of a signed cookie ("s:", value, signature) by the first secret that fits, false where none does; a text that
 * is not signed as it is */
function signedCookie(str, secret) {
    if (typeof str !== 'string') return undefined;
    if (!str.startsWith('s:')) return str;
    const signed = str.slice(2);
    for (const one of secretsOf(secret)) {
        /* unsign() takes a Buffer or a KeyObject too, which the package refuses */
        if (typeof one !== 'string') throw new TypeError('Secret string must be provided.');
        const value = unsign(signed, one);
        if (value !== false) return value;
    }
    return false;
}

/* Moves the signed cookies out of the object into one without prototype, verified */
function signedCookies(cookies, secret) {
    const signed = Object.create(null);
    for (const name of Object.keys(cookies)) {
        const value = cookies[name];
        const verified = signedCookie(value, secret);
        if (value !== verified) {
            signed[name] = verified;
            delete cookies[name];
        }
    }
    return signed;
}

function cookieParser(secret, options) {
    const secrets = secretsOf(secret);
    return function cookieParser(req, res, next) {
        if (req.cookies) return next();
        const header = req.headers.cookie;
        req.secret = secrets[0];
        req.cookies = Object.create(null);
        req.signedCookies = Object.create(null);
        if (!header) return next();
        req.cookies = parse(header, options);
        /* without a value that begins as they do, there is no signed cookie to move and no JSON cookie to read */
        if (mayHavePrefixed()) {
            if (secrets.length !== 0) req.signedCookies = JSONCookies(signedCookies(req.cookies, secrets));
            req.cookies = JSONCookies(req.cookies);
        }
        next();
    };
}

module.exports = Object.assign(cookieParser, { JSONCookie, JSONCookies, signedCookie, signedCookies });
