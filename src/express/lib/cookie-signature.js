'use strict';

/* cookie-signature@1.2.2: "value.signature", the signature an HMAC-SHA256 of the value in base64 without padding */

/* node:crypto, loaded on first use */
let crypto;

/* uWS.hmac of the bindings, which takes a fraction of the time of createHmac(). Not there under Node when this file is
 * loaded from src/, where no addon is built next to index.js */
const nativeMac = (() => {
    try {
        return require('../../index.js').hmac;
    } catch {
        return undefined;
    }
})();

/* 32 bytes are 43 base64 characters and one '='. A secret may also be a KeyObject */
const mac = (value, secret) => (nativeMac !== undefined && (typeof secret === 'string' || ArrayBuffer.isView(secret)) ? nativeMac(value, secret)
    : (crypto ??= require('crypto')).createHmac('sha256', secret).update(value).digest('base64').slice(0, 43));

exports.sign = function (val, secret) {
    if (typeof val !== 'string') throw new TypeError('Cookie value must be provided as a string.');
    if (secret == null) throw new TypeError('Secret key must be provided.');
    return val + '.' + mac(val, secret);
};

/* The value before the last '.', or false. The signature is compared in constant time; the value is the
 * same on both sides, so only what follows it is compared. */
exports.unsign = function (input, secret) {
    if (typeof input !== 'string') throw new TypeError('Signed cookie string must be provided.');
    if (secret == null) throw new TypeError('Secret key must be provided.');
    const dot = input.lastIndexOf('.');
    const value = input.slice(0, dot);
    const expected = Buffer.from('.' + mac(value, secret));
    const actual = Buffer.from(input.slice(dot));
    return expected.length === actual.length && (crypto ??= require('crypto')).timingSafeEqual(expected, actual) ? value : false;
};
