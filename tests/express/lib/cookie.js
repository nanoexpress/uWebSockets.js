'use strict';

/* src/express/lib/cookie.js against cookie@0.7.2: the cases of its suite and README, injection attempts,
 * and seeded random headers and serialize calls. */

const { reference, inHouse, random, same, Check, VOLUME } = require('./differential');

const ref = reference('cookie');
const mine = inHouse('cookie');
const check = new Check('cookie');

const parse = (str, options) => check.compare('parse(' + JSON.stringify(str) + ')', () => ref.parse(str, options), () => mine.parse(str, options));
const serialize = (name, value, options) => check.compare('serialize(' + JSON.stringify([name, value]) + ', ' + JSON.stringify(options) + ')',
    () => ref.serialize(name, value, options), () => mine.serialize(name, value, options));

/* parse: the suite and the README */
for (const str of [
    'foo=bar', 'foo=123', 'FOO    = bar;   baz  =   raz', 'foo=; bar=', 'f=', 'f=;b=', 'foo="bar=123456789&name=Magic+Mouse"',
    'email=%20%22%2c%3b%2f', 'foo="bar"', 'foo=" a b c "', '  foo  =  "bar"  ', '  foo  =  bar  ;  fizz  =  buzz  ', ' foo = " a b c " ',
    ' = bar ', ' foo = ', '   =   ', '\tfoo\t=\tbar\t', 'foo=%1;bar=bar', 'foo=bar;fizz  ;  buzz', '  fizz; foo=  bar', 'foo=%1;bar=bar;foo=boo',
    'foo=false;bar=bar;foo=true', 'foo=;bar=bar;foo=boo', 'toString=foo;valueOf=bar', 'foo=bar; equation=E%3Dmc%5E2',
    '', '=', 'a', ';', ';;', '==', 'a=b=c', 'a="', 'a=""', 'a="b', 'a=b"', '"a"=b', 'a=%E4%BD%A0', 'a=%E4%BD', 'a=%', '__proto__=x',
    '__proto__=x; a=1', 'constructor=1; hasOwnProperty=2', 'a=1;;b=2', ';a=1', 'a=1;', 'a;b;c=1', 'a=1; a=2', ' a = 1 ;\tb\t=\t2\t',
]) parse(str);
parse('foo="YmFy"', { decode: (v) => Buffer.from(v, 'base64').toString() });
parse('a=1; b=2', { decode: () => { throw new Error('no'); } });
parse('a=1; b=2', { decode: 'not a function' });
parse('a=1; b=%zz', { decode: decodeURIComponent });
{
    /* a decoder that returns an object for "__proto__" replaces the prototype of the result alone, as in the reference */
    const decode = () => ({ polluted: true });
    const a = ref.parse('__proto__=x', { decode }), b = mine.parse('__proto__=x', { decode });
    check.ok('a decoded __proto__ object', same(Object.getPrototypeOf(a), Object.getPrototypeOf(b)) && Reflect.ownKeys(b).length === 0 && !('polluted' in {}));
}
for (const value of [undefined, null, 42, {}, ['a=1']]) parse(value);

/* serialize: the suite and the README */
serialize('foo', 'bar');
serialize('foo', 'bar +baz');
serialize('foo', '');
for (const name of ['foo', 'foo!bar', 'foo#bar', 'foo$bar', "foo'bar", 'foo*bar', 'foo+bar', 'foo-bar', 'foo.bar', 'foo^bar', 'foo_bar', 'foo`bar',
    'foo|bar', 'foo~bar', 'foo7bar', 'foo\n', 'foo⠊', 'foo/foo', 'foo,foo', 'foo;foo', 'foo@foo', 'foo[foo]', 'foo?foo', 'foo:foo',
    'foo{foo}', 'foo foo', 'foo\tfoo', 'foo"foo', 'foo<script>foo', '', 42, null, undefined, {}, ['a']]) serialize(name, 'baz');
for (const domain of ['example.com', 'sub.example.com', '.example.com', 'localhost', '.localhost', 'my-site.org', 'example.com\n',
    'sub.example.com\u0000', 'my site.org', 'domain..com', 'example.com; Path=/', 'example.com /* inject a comment */', '-a.com', 'a-.com',
    'a'.repeat(63) + '.com', 'a'.repeat(64) + '.com', 42, true]) serialize('foo', 'bar', { domain });
serialize('foo', 'bar', { encode: 42 });
serialize('foo', 'bar', { encode: (v) => Buffer.from(v, 'utf8').toString('base64') });
serialize('foo', '+ \n', { encode: (v) => v });
serialize('foo', 'foo bar', { encode: (v) => v });
for (const expires of [42, new Date(NaN), new Date(Date.UTC(2000, 11, 24, 10, 30, 59, 900)), 'Sun, 24 Dec 2000 10:30:59 GMT', 0, null])
    serialize('foo', 'bar', { expires });
for (const flag of ['httpOnly', 'secure', 'partitioned'])
    for (const value of [true, false, 1, 0, 'x', undefined]) serialize('foo', 'bar', { [flag]: value });
for (const maxAge of ['buzz', Infinity, -Infinity, NaN, 1000, '1000', 0, '0', 3.14, 3.99, -3.5, null, undefined, '', [], {}, true, -0])
    serialize('foo', 'bar', { maxAge });
for (const path of ['/', '/login', '/foo.bar/baz', '/foo-bar', '/foo=bar?baz', '/foo"bar"', '/../foo/bar', '../foo/', './', '/\n', '/foo\u0000',
    '/path/with\rnewline', '/; Path=/sensitive-data', '/login"><script>alert(1)</script>', '/é', '/~', 42, ''])
    serialize('foo', 'bar', { path });
for (const priority of ['foo', 42, 'Low', 'loW', 'Medium', 'medium', 'High', 'HIGH', true, '', null])
    serialize('foo', 'bar', { priority });
for (const sameSite of ['foo', 'Strict', 'strict', 'Lax', 'lax', 'None', 'none', true, false, 1, '', 'STRICT'])
    serialize('foo', 'bar', { sameSite });
/* what Express's res.cookie passes */
serialize('session', 's:abc.def', { path: '/', httpOnly: true, secure: true, sameSite: 'lax', expires: new Date(1e12), maxAge: 3600, signed: true });
serialize('a', '\ud800');

/* injection: a value, name, path or domain that would add an attribute or a header line is refused */
const injections = [
    ['name with ;', () => mine.serialize('a; Domain=evil.com', 'b')],
    ['name with CRLF', () => mine.serialize('a\r\nSet-Cookie: x', 'b')],
    ['raw value with ;', () => mine.serialize('a', 'b; Domain=evil.com', { encode: (v) => v })],
    ['raw value with CRLF', () => mine.serialize('a', 'b\r\nX: y', { encode: (v) => v })],
    ['path with ;', () => mine.serialize('a', 'b', { path: '/; Domain=evil.com' })],
    ['path with CR', () => mine.serialize('a', 'b', { path: '/\r\n' })],
    ['domain with ;', () => mine.serialize('a', 'b', { domain: 'a.com; Secure' })],
];
for (const [label, call] of injections) {
    let thrown = false;
    try {
        call();
    } catch (e) {
        thrown = e instanceof TypeError;
    }
    check.ok('refuses ' + label, thrown);
}
check.ok('encodes ; and CRLF in a value', mine.serialize('a', 'b; c\r\n') === 'a=b%3B%20c%0D%0A');

/* random headers and serialize calls */
const next = random(0xC00C1E);
const PIECES = ['a', 'b', 'foo', 'Bar', '__proto__', 'constructor', 'toString', '=', '=', ';', ';', '; ', ' ', '  ', '\t', '"', '%', '%20',
    '%3D', '%E4%BD%A0', '%E4', '%zz', '+', ',', 'é', '😀', '\ud800', '0', '9', '', '-', '.', '/'];
const randomString = (pieces, max) => {
    let s = '';
    for (let n = next.int(max); n > 0; n--) s += next.pick(pieces);
    return s;
};
const decoders = [undefined, undefined, undefined, (v) => v.toUpperCase(), (v) => { if (v.length > 2) throw new Error('x'); return v; }, decodeURIComponent];
const parses = 60000 * VOLUME;
for (let i = 0; i < parses; i++) {
    const decode = next.pick(decoders);
    parse(randomString(PIECES, 16), decode ? { decode } : undefined);
}

const NAME_PIECES = ['a', 'Z', '9', '!', '#', '$', '%', '&', "'", '*', '+', '-', '.', '^', '_', '`', '|', '~', ' ', ';', '=', '"', 'é', '\t', '/'];
const VALUE_PIECES = ['a', ' ', ';', '"', '\\', ',', '%', '=', 'é', '😀', '\r\n', '\u0000', 'x'];
const randomOptions = () => {
    if (next.chance(0.2)) return undefined;
    const options = {};
    if (next.chance(0.3)) options.maxAge = next.pick([0, 1, 3.7, -5, '60', 'x', null, Infinity, 1e21]);
    if (next.chance(0.3)) options.domain = next.pick(['example.com', '.a.b', 'a..b', 'a b', '', 'x-y.com', 'a.com;']);
    if (next.chance(0.5)) options.path = next.pick(['/', '/a/b', '', '/;', '/a b', '/é', '/<']);
    if (next.chance(0.2)) options.expires = next.pick([new Date(0), new Date(1e12), new Date(NaN), 5, 'x']);
    if (next.chance(0.3)) options.httpOnly = next.pick([true, false, 1]);
    if (next.chance(0.3)) options.secure = next.pick([true, false]);
    if (next.chance(0.2)) options.partitioned = next.pick([true, false]);
    if (next.chance(0.2)) options.priority = next.pick(['low', 'MEDIUM', 'High', 'x', 3]);
    if (next.chance(0.3)) options.sameSite = next.pick(['lax', 'Strict', 'none', true, false, 'x', 1]);
    if (next.chance(0.1)) options.encode = next.pick([(v) => v, (v) => String(v).replace(/ /g, '+'), 'x']);
    return options;
};
const serializations = 60000 * VOLUME;
for (let i = 0; i < serializations; i++) {
    const name = next.chance(0.9) ? randomString(NAME_PIECES, 6) : next.pick([1, null, undefined, true]);
    const value = next.chance(0.95) ? randomString(VALUE_PIECES, 6) : next.pick([1, null, undefined, {}]);
    serialize(name, value, randomOptions());
}

check.done();
