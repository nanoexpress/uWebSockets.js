'use strict';

/* src/express/lib/fresh.js against fresh@2.0.0: the cases of its suite, and seeded random conditional
 * requests (ETag lists with weak and strong tags, spaces and empty entries, dates, Cache-Control). */

const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('fresh');
const mine = inHouse('fresh');
const check = new Check('fresh');

const fresh = (req, res) => check.compare('fresh(' + JSON.stringify(req) + ', ' + JSON.stringify(res) + ')', () => ref(req, res), () => mine(req, res));

const A = 'Sat, 01 Jan 2000 00:00:00 GMT', B = 'Sat, 01 Jan 2000 01:00:00 GMT';

/* the suite */
fresh({}, {});
fresh({ 'if-none-match': '"foo"' }, { etag: '"foo"' });
fresh({ 'if-none-match': '"foo"' }, { etag: '"bar"' });
fresh({ 'if-none-match': ' "bar" , "foo"' }, { etag: '"foo"' });
fresh({ 'if-none-match': '"foo"' }, {});
fresh({ 'if-none-match': 'W/"foo"' }, { etag: 'W/"foo"' });
fresh({ 'if-none-match': 'W/"foo"' }, { etag: '"foo"' });
fresh({ 'if-none-match': '"foo"' }, { etag: 'W/"foo"' });
fresh({ 'if-none-match': '*' }, { etag: '"foo"' });
fresh({ 'if-none-match': '*, "bar"' }, { etag: '"foo"' });
fresh({ 'if-modified-since': A }, { 'last-modified': B });
fresh({ 'if-modified-since': B }, { 'last-modified': A });
fresh({ 'if-modified-since': A }, {});
fresh({ 'if-modified-since': 'foo' }, { 'last-modified': A });
fresh({ 'if-modified-since': A }, { 'last-modified': 'foo' });
fresh({ 'if-none-match': '"foo"', 'if-modified-since': B }, { etag: '"foo"', 'last-modified': A });
fresh({ 'if-none-match': '"foo"', 'if-modified-since': A }, { etag: '"foo"', 'last-modified': B });
fresh({ 'if-none-match': '"foo"', 'if-modified-since': B }, { etag: '"bar"', 'last-modified': A });
fresh({ 'if-none-match': '"foo"', 'if-modified-since': A }, { etag: '"bar"', 'last-modified': B });
fresh({ 'cache-control': ' no-cache' }, {});
fresh({ 'cache-control': ' no-cache', 'if-none-match': '"foo"' }, { etag: '"foo"' });
fresh({ 'cache-control': ' no-cache', 'if-modified-since': B }, { 'last-modified': A });

/* edges: header values that are not strings, Cache-Control look-alikes, the 'W/' forms */
for (const noneMatch of [['"a"'], 5, true, { length: 1 }, '"a"', 'W/"a"', '', ' ', ',', ',,"a"', '"a",', 'W/', 'W/W/"a"', '"a" "a"']) {
    for (const etag of ['"a"', 'W/"a"', 'W/W/"a"', 'W/', '', 5, ['"a"'], null, 'a']) fresh({ 'if-none-match': noneMatch }, { etag });
}
/* an If-None-Match that is the tag itself, a tag with commas or spaces among them */
for (const tag of ['"a"', 'W/"a"', '"a,b"', 'a, b', ',', ' "a"', '"a" ', ' ', '"a" "b"', 'W/', '\t"a"', ',"a"', '"a",', 'W/"a" ,', '  "a"  ']) {
    fresh({ 'if-none-match': tag }, { etag: tag });
    fresh({ 'if-none-match': tag }, { etag: ('.' + tag).slice(1) });
}
for (const cacheControl of ['no-cache', 'NO-CACHE', 'no-cache,max-age=0', 'max-age=0, no-cache', 'max-age=0,no-cache ', 'no-cache=x', 'xno-cache',
    'no-cachex', '\tno-cache\t', ' no-cache', 'a,\nno-cache', 'no-cache\n', 'private, no-cache, no-store', 5, ['no-cache'], {}]) {
    fresh({ 'cache-control': cacheControl, 'if-none-match': '"a"' }, { etag: '"a"' });
}
fresh({ 'if-modified-since': 5 }, { 'last-modified': 4 });
fresh({ 'if-modified-since': A }, { 'last-modified': new Date(0) });

/* random conditional requests */
const next = random(0xF4E5);
const TAGS = ['"a"', 'W/"a"', '"b"', 'W/"b"', '*', '', 'W/', '"a', 'a"', '"1b-abcdef"', 'W/"1b-abcdef"'];
const SEPARATORS = [',', ', ', ' ,', ' , ', ',,', '  '];
const DATES = [A, B, 'Sat, 01 Jan 2000 00:30:00 GMT', 'garbage', '', '2000-01-01T00:00:00Z', 'Thu, 01 Jan 1970 00:00:00 GMT'];
const rounds = 50000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    const req = {}, res = {};
    if (next.chance(0.7)) {
        let list = next.chance(0.2) ? ' ' : '';
        for (let n = 1 + next.int(4); n > 0; n--) list += next.pick(TAGS) + (n > 1 ? next.pick(SEPARATORS) : '');
        if (next.chance(0.2)) list += ' ';
        req['if-none-match'] = list;
    }
    if (next.chance(0.4)) req['if-modified-since'] = next.pick(DATES);
    if (next.chance(0.2)) req['cache-control'] = next.pick(['no-cache', 'max-age=0', ' no-cache ,x', 'no-store']);
    if (next.chance(0.8)) res.etag = next.pick(TAGS);
    if (next.chance(0.5)) res['last-modified'] = next.pick(DATES);
    fresh(req, res);
}

check.done();
