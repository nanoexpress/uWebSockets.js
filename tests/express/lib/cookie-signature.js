'use strict';

/* src/express/lib/cookie-signature.js against cookie-signature@1.2.2: the cases of its suite, tampered and
 * foreign signatures, secrets of every accepted and refused type, and seeded random values. */

const crypto = require('crypto');
const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('cookie-signature');
const mine = inHouse('cookie-signature');
const check = new Check('cookie-signature');

const label = (fn, args) => fn + '(' + args.map((a) => (typeof a === 'string' ? JSON.stringify(a) : String(a))).join(', ') + ')';
const sign = (val, secret) => check.compare(label('sign', [val, secret]), () => ref.sign(val, secret), () => mine.sign(val, secret));
const unsign = (input, secret) => check.compare(label('unsign', [input, secret]), () => ref.unsign(input, secret), () => mine.unsign(input, secret));

/* the suite */
sign('hello', 'tobiiscool');
sign('hello', 'luna');
sign('hello', Buffer.from('A0ABBC0C', 'hex'));
sign('unsupported', new Date());
const signed = ref.sign('hello', 'tobiiscool');
unsign(signed, 'tobiiscool');
unsign(signed, 'luna');
const pwd = 'actual sekrit password';
const real = ref.sign('real data', pwd);
for (const input of ['fake unsigned data', 'garbage' + real, 'garbage.' + real, real + '.garbage', real + 'garbage', real]) unsign(input, pwd);
unsign('hello.hIvljrKw5oOZtHHSq5u+MlL27cgnPKX77y7F+x5r1to', Uint8Array.from([0xA0, 0xAB, 0xBC, 0x0C]));

/* arguments of the wrong type, secrets of every type */
for (const val of [undefined, null, 1, {}, ['a'], Buffer.from('a')]) {
    sign(val, 'secret');
    unsign(val, 'secret');
}
const secrets = ['', 's', 'é', Buffer.alloc(0), Buffer.from([1, 2, 3]), new Uint8Array([9]), new DataView(new ArrayBuffer(4)),
    crypto.createSecretKey(Buffer.from('key')), undefined, null, 0, 1, true, {}, [], new Date(0)];
for (const secret of secrets) {
    sign('value', secret);
    unsign(ref.sign('value', 'k'), secret);
    unsign('no dot', secret);
}

/* tampering: every single-character change of a signed value is refused */
for (const ch of ['a', 'A', '+', '/', '=', '.', 'é', '']) {
    for (let i = 0; i < real.length; i++) unsign(real.slice(0, i) + ch + real.slice(i + 1), pwd);
}
unsign(real + '=', pwd);
unsign(real.slice(0, -1), pwd);
unsign('', pwd);
unsign('.', pwd);
unsign('a.b.c', pwd);

/* the signature is compared in constant time: unsign reaches crypto.timingSafeEqual when the length matches */
{
    const original = crypto.timingSafeEqual;
    let calls = 0;
    crypto.timingSafeEqual = function (a, b) {
        calls++;
        return original.call(this, a, b);
    };
    try {
        const forged = real.slice(0, -1) + (real.endsWith('A') ? 'B' : 'A');
        check.ok('a forged signature of the right length is refused through timingSafeEqual', mine.unsign(forged, pwd) === false && calls === 1);
        check.ok('a valid signature is accepted through timingSafeEqual', mine.unsign(real, pwd) === 'real data' && calls === 2);
    } finally {
        crypto.timingSafeEqual = original;
    }
}

/* random values, signed with one secret and checked with it or another, intact or altered */
const next = random(0x51647);
const PIECES = ['a', 'b', '.', '..', 'x.y', ' ', '%', 'é', '😀', '\ud800', '\udc00', '=', '+', '/', 's:', 'j:{}'];
const SECRETS = ['k', 'other', 'é', Buffer.from([0, 1, 2])];
const rounds = 20000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    let value = '';
    for (let n = next.int(6); n > 0; n--) value += next.pick(PIECES);
    const secret = next.pick(SECRETS);
    sign(value, secret);
    let input = ref.sign(value, secret);
    if (next.chance(0.5)) {
        const at = next.int(input.length + 1);
        input = input.slice(0, at) + next.pick(['', 'a', '.', 'é', '\ud800']) + input.slice(at + next.int(2));
    }
    unsign(input, next.chance(0.8) ? secret : next.pick(SECRETS));
}

check.done();
