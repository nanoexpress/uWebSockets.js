'use strict';

/* src/express/lib/proxy-addr.js against proxy-addr@2.0.8 (with forwarded@0.2.0 and ipaddr.js@1.9.1):
 * - the exports, and the cases of the three suites (every request of the proxy-addr and forwarded suites
 *   with every trust setting of them);
 * - how an address is read, on seeded random address-like strings: compile(s) must fail alike, and match
 *   alike the textual forms of what ipaddr.js reads (normalized, zero-padded, compressed, IPv4 and mapped),
 *   s itself and its neighbour;
 * - prefix lengths and netmasks: compile(s/r), probed with every single-bit change of the address;
 * - candidates: random strings against fixed trust lists (named ranges, mapped subnets, both halves of
 *   each family);
 * - proxyaddr() and .all() on random requests (X-Forwarded-For with odd spacing and empty entries, socket
 *   or connection, missing addresses) and trust settings (lists, strings, named ranges, Express's functions
 *   and functions that log their calls: the calls must be the same);
 * - security: X-Forwarded-For from an untrusted peer, IPv4-mapped subnets (GHSA-jqcg-44mw-7w3h), names of
 *   Object.prototype as range names, a header of 100000 entries. */

const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('proxy-addr');
const mine = inHouse('proxy-addr');
const ipaddr = reference('ipaddr.js');
const check = new Check('proxy-addr');

const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(show).join(', ') + ']' : typeof v === 'function' ? 'function' : String(v));

/* the exports */
check.compare('exported keys', () => Reflect.ownKeys(ref), () => Reflect.ownKeys(mine));
for (const key of ['all', 'compile']) {
    check.ok(key + ': same name and length', ref[key].name === mine[key].name && ref[key].length === mine[key].length);
}
check.ok('proxyaddr: same name and length', ref.name === mine.name && ref.length === mine.length);

/* what compile(val) makes: the function's kind, name and length, and its answers for the probes */
const compiled = (module, makeVal, probes) => {
    const trust = module.compile(makeVal());
    return [typeof trust, trust.name, trust.length, probes.map((probe) => trust(probe))];
};
const compileCase = (label, makeVal, probes) => check.compare(label, () => compiled(ref, makeVal, probes), () => compiled(mine, makeVal, probes));

/* textual forms of an address, from its parts */
const hex = (n) => n.toString(16);
const pad = (n) => n.toString(16).padStart(4, '0');
const dottedOf = (v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
const compressed = (parts) => {
    let best = -1, length = 1;
    for (let i = 0; i < 8; i++) {
        let j = i;
        while (j < 8 && parts[j] === 0) j++;
        if (j - i > length) {
            best = i;
            length = j - i;
        }
    }
    if (best === -1) return parts.map(hex).join(':');
    return parts.slice(0, best).map(hex).join(':') + '::' + parts.slice(best + length).map(hex).join(':');
};
const isMapped = (parts) => parts[0] === 0 && parts[1] === 0 && parts[2] === 0 && parts[3] === 0 && parts[4] === 0 && parts[5] === 0xffff;
const formsOf4 = (v) => [dottedOf(v), '::ffff:' + dottedOf(v), '0:0:0:0:0:ffff:' + hex(v >>> 16) + ':' + hex(v & 0xffff),
    '0000:0000:0000:0000:0000:ffff:' + pad(v >>> 16) + ':' + pad(v & 0xffff)];
const formsOf6 = (parts) => (isMapped(parts) ? formsOf4(((parts[6] << 16) | parts[7]) >>> 0)
    : [parts.map(hex).join(':'), parts.map(pad).join(':'), compressed(parts)]);

/* what ipaddr.js reads: { v4 } or { parts } (a mapped address as IPv6), or null */
const readByReference = (s) => {
    if (!ipaddr.isValid(s)) return null;
    const ip = ipaddr.parse(s);
    return ip.kind() === 'ipv4' ? { v4: ((ip.octets[0] << 24) | (ip.octets[1] << 16) | (ip.octets[2] << 8) | ip.octets[3]) >>> 0 } : { parts: ip.parts.slice() };
};

/* the forms of the address, of its neighbour, and fixed addresses */
const FIXED = ['127.0.0.1', '::1', '10.0.0.1', '::ffff:10.0.0.1', 'fe80::1', '0.0.0.0', '::'];
const probesOf = (s) => {
    const probes = [s, ...FIXED];
    const read = readByReference(s);
    if (read && read.v4 !== undefined) probes.push(...formsOf4(read.v4), ...formsOf4((read.v4 ^ 1) >>> 0));
    else if (read) probes.push(...formsOf6(read.parts), ...formsOf6(read.parts.map((p, i) => (i === 7 ? p ^ 1 : p))));
    return probes;
};

/* every single-bit change of the address */
const bitProbesOf = (s) => {
    const read = readByReference(s);
    const probes = [s];
    if (!read) return probes;
    if (read.v4 !== undefined) {
        for (let bit = 0; bit < 32; bit++) probes.push(...formsOf4((read.v4 ^ (1 << bit)) >>> 0).slice(0, 2));
        return probes;
    }
    for (let bit = 0; bit < 128; bit++) {
        const parts = read.parts.slice();
        parts[7 - (bit >> 4)] ^= 1 << (bit & 15);
        probes.push(...formsOf6(parts).slice(0, 2));
    }
    return probes;
};

/* random address-like strings */
const HEX = ['0', '1', '7', 'a', 'f', 'F', 'ff', 'fe80', 'ffff', 'FFFF', 'abcd', '1234', 'db8', '2001', '0000', '00000', '0ffff', '10000', '00001', 'g', '', 'ffff0', 'c0a8', '7f00'];
const DEC = ['0', '1', '7', '8', '9', '10', '127', '255', '256', '300', '999', '00', '01', '010', '08', '09', '0377', '0400', '0x7f', '0X7F', '0xff', '0x100',
    '0x', '0xg', '4294967295', '4294967296', '000000192', '1e2', '', ' 1', '-1', '+1', '١', '0xFFFFFFFF', '0x0', '019', '0000000000377'];
const ZONES = ['%eth0', '%1', '%', '%a-b', '%Z9', '%%1', '%é', '%utun0', '% '];
const MUTATIONS = [' ', ':', '.', '%', 'x', '/', '0', 'g', '::', ',', '\t', 'f'];

const ipv4ish = (g) => {
    const parts = [];
    for (let n = g.pick([1, 2, 3, 4, 4, 4, 4, 5]); n > 0; n--) parts.push(g.chance(0.6) ? String(g.int(g.pick([256, 256, 300, 1000]))) : g.pick(DEC));
    return parts.join('.');
};
const group = (g) => (g.chance(0.5) ? hex(g.int(0x10000)) : g.chance(0.5) ? pad(g.int(0x10000)) : g.pick(HEX));
const ipv6ish = (g) => {
    let s = g.chance(0.25) ? '::' : g.chance(0.03) ? ':' : '';
    const groups = g.int(10);
    let gaps = 0;
    for (let i = 0; i < groups; i++) {
        s += group(g);
        if (i < groups - 1) {
            const gap = g.chance(0.12) && gaps < 2;
            if (gap) gaps++;
            s += gap ? '::' : g.chance(0.01) ? ':::' : ':';
        }
    }
    if (g.chance(0.3)) s += (s && !s.endsWith(':') ? g.pick([':', ':', '::']) : '') + ipv4ish(g);
    else if (g.chance(0.15)) s += g.pick([':', '::']);
    if (g.chance(0.1)) s += g.pick(ZONES);
    return s;
};
const mutate = (g, s) => {
    const at = g.int(s.length + 1);
    return g.chance(0.5) ? s.slice(0, at) + g.pick(MUTATIONS) + s.slice(at) : s.slice(0, at) + s.slice(at + 1);
};
const addressish = (g) => {
    const kind = g.int(10);
    let s = kind < 3 ? ipv4ish(g)
        : kind < 7 ? ipv6ish(g)
            : kind === 7 ? dottedOf(g.int(2 ** 32))
                : kind === 8 ? '::ffff:' + dottedOf(g.int(2 ** 32))
                    : formsOf6([0, 0, 0, 0, 0, 0, 0, 0].map(() => (g.chance(0.4) ? 0 : g.int(0x10000))))[g.int(3)];
    if (g.chance(0.1)) s = mutate(g, s);
    if (g.chance(0.05)) s = s.toUpperCase();
    return s;
};

/* the suites */
const suiteRequests = [
    [undefined, undefined], ['127.0.0.1', undefined], ['127.0.0.1', '10.0.0.1'], ['127.0.0.1', '10.0.0.1, 10.0.0.2'], ['127.0.0.1', '192.168.0.1, 10.0.0.1'],
    ['127.0.0.1', '10.0.0.3, 192.168.0.1, 10.0.0.2'], ['127.0.0.1', '192.168.0.1, 10.0.0.2'], ['127.0.0.1', '192.168.0.1, 10.0.0.200'],
    ['127.0.0.1', '192.168.0.1, 10.0.0.2, localhost'], ['127.0.0.1', '2002:c000:203::1'], ['::1', '2002:c000:203::1, fe80::2'], ['fe80::1', '2002:c000:203::1, fe80::ff00'],
    ['127.0.0.1', '9.9.9.9'], ['127.0.0.1', 'myrouter, 127.0.0.1, ::8:8:8:8:8:8:8:8:8'], ['127.0.0.1', 'myrouter, 127.0.0.1, proxy'], ['::ffff:8.8.8.8', '9.9.9.9'],
    ['10.0.0.1', '127.0.0.1, 10.0.0.1'], ['::ffff:a00:1', '192.168.0.1, 10.0.0.2'], ['::ffff:7f00:1', '192.168.0.1'], ['127.0.0.1', '10.0.0.2, 10.0.0.1'],
    ['127.0.0.1', '10.0.0.2,, 10.0.0.1'], ['127.0.0.1', ' 10.0.0.2 ,  , 10.0.0.1 '], [undefined, '10.0.0.1'], ['fe80::1', '10.0.0.1, ::ffff:10.0.0.2'],
];
const suiteTrusts = [
    () => () => true, () => () => false, () => (addr) => /^10\./.test(addr), () => [], () => '127.0.0.1', () => '::1', () => '::ffff:127.0.0.1', () => 'loopback',
    () => ['loopback', '10.0.0.1'], () => 'linklocal', () => ['loopback', 'linklocal'], () => ['10.0.0.1', '10.0.0.2'], () => ['10.0.0.1/16'],
    () => '10.0.0.2/26', () => '10.0.0.2/255.255.255.192', () => ['127.0.0.1', '192.168.0.100'], () => 'fe80::/125', () => ['fe80::1', 'fe80::2'],
    () => ['127.0.0.1', '::1'], () => ['::ffff:a00:1', '::ffff:a00:2'], () => '::ffff:a00:2/122', () => ['::ffff:a00:2/122', '127.0.0.1'],
    () => ['::ffff:a00:2/122', 'fe80::/125'], () => ['::ffff:10.0.0.0/8'], () => ['::ffff:10.0.0.0/104'], () => ['::ffff:10.0.0.0/8', '10.0.0.0/8'],
    () => 42, () => 'blargh', () => '10.0.300.1', () => '::ffff:30.168.1.9000', () => '-1', () => '10.0.0.1/internet', () => '10.0.0.1/6000',
    () => '::1/6000', () => '::ffff:a00:2/136', () => '::ffff:a00:2/-1', () => '10.0.0.1/255.0.255.0', () => '10.0.0.1/ffc0::', () => 'fe80::/ffc0::',
    () => 'fe80::/255.255.255.0', () => '::ffff:a00:2/255.255.255.0', () => '::ffff:a00:2/-46', () => undefined, () => 'uniquelocal',
    () => ['::ffff:0.0.0.0/95'], () => ['::ffff:0.0.0.0/96'], () => ['::ffff:0.0.0.0/97'], () => ['::/1'], () => ['fc00::/7'], () => ['2001:db8::/32'],
];
const request = (socket, xff, viaConnection) => {
    const req = { headers: xff === undefined ? {} : { 'x-forwarded-for': xff } };
    if (viaConnection) req.connection = { remoteAddress: socket };
    else req.socket = { remoteAddress: socket };
    return req;
};

/* a trust setting made anew for each side; a function logs its calls */
const outcome = (module, fn, makeReq, makeTrust) => {
    const calls = [];
    let trust = makeTrust();
    if (typeof trust === 'function') {
        const decide = trust;
        trust = (addr, i) => {
            calls.push([addr, i]);
            return decide(addr, i);
        };
    }
    const value = fn === 'all' ? module.all(makeReq(), trust) : module(makeReq(), trust);
    return [value, calls];
};
const requestCase = (label, makeReq, makeTrust) => {
    for (const fn of ['proxyaddr', 'all']) {
        check.compare(fn + ': ' + label, () => outcome(ref, fn, makeReq, makeTrust), () => outcome(mine, fn, makeReq, makeTrust));
    }
};

for (const [socket, xff] of suiteRequests) {
    for (const viaConnection of [false, true]) {
        for (const makeTrust of suiteTrusts) {
            requestCase('socket ' + show(socket) + ', x-forwarded-for ' + show(xff) + (viaConnection ? ' (connection)' : '') + ', trust ' + show(makeTrust()),
                () => request(socket, xff, viaConnection), makeTrust);
        }
    }
}
const SUITE_PROBES = [...FIXED, '10.0.0.2', '10.0.0.200', '192.168.0.1', 'fe80::ff00', '8.8.8.8', '203.0.113.9', '120.0.0.1', '200.0.0.1', '::fffe:0:0', '::abcd',
    '::ffff:8.8.8.8', '::ffff:1.2.3.4', '2001:db8::1', 'fc00::1', '2002:c000:203::1', '9.9.9.9'];
for (const makeTrust of suiteTrusts) compileCase('compile(' + show(makeTrust()) + ')', makeTrust, SUITE_PROBES);
check.compare('proxyaddr()', () => ref(), () => mine());
check.compare('proxyaddr(req)', () => ref(request('127.0.0.1')), () => mine(request('127.0.0.1')));
check.compare('proxyaddr.all()', () => ref.all(), () => mine.all());
check.compare('compile()', () => ref.compile(), () => mine.compile());
for (const module of [ref, mine]) {
    const input = ['loopback', '10.0.0.1'];
    module.compile(input);
    check.ok('compile does not change its argument', input.length === 2 && input[0] === 'loopback' && input[1] === '10.0.0.1');
}
check.ok('compile([]) is one function', mine.compile([]) === mine.compile([]) && ref.compile([]) === ref.compile([]));

/* the suite of ipaddr.js, through compile: validity and value */
const IPADDR_SUITE = ['::', '0.0.0.0', '000000192.168.100.2', '0:0:0:0:0:ffff:c0a8:101%eth0', '0:0:ff::', '0.1.0.0', '030052000401',
    '0:db8:ff:abc:78d:123b:456c:2001', '0:ff::', '0xc0.168.1.1', '0xc0a80101', '-1', '::1', '1', '10.0.0.wtf', '1024.0.0.1', '1.2.3.4',
    '192.0000168.100.2', '192.0250.1.1', '192.168.007.0xa', '192.168.100.00000002', '192.168.100.20000000', '200001::1',
    '2001:0db8:f53a:0000:0000:0000:0000:0001', '2001:470:8:66::1%z', '2001:db8::F53A::1', '2001:db8:f53a::1%2', '2001:db8:f53a::1%sUp',
    '2001:db8:f53a::1%WAT', '2001:db8:ff:abc::123b:456c:78d', '2002::2:', '3232235777', '4999999999', '64:ff9b::1234', '8.0xa.wtf.6',
    '::8:8:8:8:8:8:8:8:8', '::8:8:8:8:8:8:8:8:8%z', 'fe80::%', 'fe80::0::1', 'fe80::wtf', '::ff:0:0:0:0:0:0', 'ffff:0:0:ffff::%z',
    '::ffff:0:192.168.1.10', '::ffff:192.168.1.1%eth0', '::ffff:192.168.1.1%sUp', '::ffff:222.1.41.9000', '::ffff:300.168.1.1',
    '::ffff:300.168.1.1:0', '::ffff:c0a8:101%2', '::some.nonsense', '::%z', '1:2:3:4:5:6:7::8', '::1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:8:',
    '1:2:3:4:5:6:7:8::', '::1.2.3.4', '1::1.2.3.4', '1:2:3:4:5:6::1.2.3.4', '::1:2:3:4:5:6:1.2.3.4', '1::2:3:4:5:6:1.2.3.4', '0X1F.0.0.1',
    '09.0.0.1', '0x1f.0.0.1', '::ffff:0x1F.0X1f.010.08', '::1::', '1:::2', ':1::2', '', ':', '::%', '0000000000001::1', '00010000::1'];
for (const s of IPADDR_SUITE) compileCase('compile(' + show(s) + ')', () => s, probesOf(s));

/* every shape of an IPv6 address: 0 to 9 groups, '::' at each place or none, ending in a group, ':' or '::',
 * the last 32 bits as groups or dotted IPv4, a leading ':' */
for (let count = 0; count <= 9; count++) {
    for (let gap = -1; gap <= count; gap++) {
        for (const end of ['', ':', '::']) {
            for (const tail of ['', '1.2.3.4']) {
                for (const lead of ['', ':']) {
                    let s = lead + (gap === 0 ? '::' : '');
                    for (let i = 1; i <= count; i++) s += i.toString(16) + (i === count ? '' : i === gap ? '::' : ':');
                    if (count > 0 && gap === count) s += '::';
                    else s += end;
                    s += tail && !s.endsWith(':') ? ':' + tail : tail;
                    compileCase('compile(' + show(s) + ')', () => s, probesOf(s));
                }
            }
        }
    }
}

/* every prefix length on an IPv4, an IPv4-mapped and an IPv6 address */
for (const base of ['10.20.30.40', '::ffff:10.20.30.40', '0:0:0:0:0:ffff:a14:1e28', '2001:db8:1234:5678:9abc:def0:1357:2468', '::1', '255.255.255.255']) {
    for (let range = 0; range <= 130; range++) compileCase('compile(' + show(base + '/' + range) + ')', () => base + '/' + range, bitProbesOf(base));
}

/* random addresses: validity and value, prefix lengths and netmasks */
const next = random(0xADD7);
const RANGES = ['0', '1', '7', '8', '16', '24', '31', '32', '33', '48', '64', '95', '96', '97', '104', '120', '127', '128', '129', '-1', '', '08', '032',
    '1e1', ' 8', '255.255.255.0', '255.0.255.0', '0.0.0.0', '255.255.255.255', '128.0.0.0', '0xffffff00', '0377.0377.0377.0', '4294967040', '::',
    'ffff::', '::ffff:255.255.255.0', '255.255.255.0%x', '/8', 'loopback', '255.255.254.0', '254.255.255.0'];
const rounds = 3000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    const s = addressish(next);
    compileCase('compile(' + show(s) + ')', () => s, probesOf(s));
    if (i % 5 === 0) {
        const note = s + '/' + next.pick(RANGES);
        compileCase('compile(' + show(note) + ')', () => note, bitProbesOf(s));
    }
}

/* candidates against fixed trust lists */
const LISTS = ['loopback', 'linklocal', 'uniquelocal', ['0.0.0.0/1', '128.0.0.0/1'], ['::/1', '8000::/1'], ['::ffff:0.0.0.0/96'],
    ['::ffff:10.0.0.0/104', '10.0.0.0/8'], ['::ffff:10.0.0.0/8'], ['2001:db8::/32', '127.0.0.1'], ['fe80::1/128'], '0.0.0.0/255.255.255.0',
    ['::ffff:0.0.0.0/97', 'fc00::/7', '192.168.0.0/16'], '::ffff:127.0.0.1', '::/1'];
const refLists = LISTS.map((list) => ref.compile(list)), myLists = LISTS.map((list) => mine.compile(list));
const CANDIDATES = [undefined, null, 5, 2130706433, true, {}, [], ['127.0.0.1'], new String('127.0.0.1'), new String('::1'), new String('10.0.0.1/8'),
    new String(''), Symbol('s'), 7n, '127.0.0.1 ', ' 127.0.0.1', '127.0.0.1\n', 'localhost', '0177.0.0.1', '0x7f000001', '2130706433', '0x7f.1'];
for (const candidate of CANDIDATES) {
    check.compare('trust(' + show(candidate) + ')', () => refLists.map((trust) => trust(candidate)), () => myLists.map((trust) => trust(candidate)));
}
for (let i = 0; i < rounds; i++) {
    const s = addressish(next);
    check.compare('trust(' + show(s) + ')', () => refLists.map((trust) => trust(s)), () => myLists.map((trust) => trust(s)));
}

/* random requests and trust settings */
const ENTRIES = ['10.0.0.1', '10.0.0.2', '127.0.0.1', '::1', '::ffff:10.0.0.3', '192.168.1.1', '8.8.8.8', 'fe80::1%eth0', '2001:db8::1', 'unknown', '', ' ',
    '\t10.0.0.1', '10.0.0.1:80', '[::1]', '0177.0.0.1', '0x0a000001', '10.0.0.256', '::ffff:7f00:1', '0000:0000:0000:0000:0000:ffff:7f00:0001'];
const SEPARATORS = [',', ', ', ' , ', ',,', ' ,', ',  ', ', , '];
const xffOf = (g) => {
    if (g.chance(0.1)) return g.pick([undefined, '', ' ', ',', ', ,']);
    let xff = g.chance(0.1) ? g.pick([' ', ',', ' , ']) : '';
    for (let n = 1 + g.int(5); n > 0; n--) {
        xff += g.chance(0.7) ? g.pick(ENTRIES) : addressish(g);
        if (n > 1) xff += g.pick(SEPARATORS);
    }
    return g.chance(0.1) ? xff + g.pick([' ', ',', ' ,']) : xff;
};
const TRUSTS = [
    () => () => true,
    () => (addr, i) => i < 1,
    () => (addr, i) => i < 2,
    () => (addr) => typeof addr === 'string' && addr.startsWith('10.'),
    () => (addr) => { throw new Error('trust threw for ' + addr); },
    () => [], () => 'loopback', () => ['loopback', 'linklocal', 'uniquelocal'], () => ['10.0.0.0/8', '::1'], () => '127.0.0.1, 10.0.0.1',
    () => ['::ffff:10.0.0.0/8'], () => ['::ffff:0.0.0.0/96'], () => 0, () => false, () => true, () => 7, () => ['loopback', 'nonsense'],
];
for (let i = 0; i < rounds * 1.5; i++) {
    const seed = next.int(2 ** 30);
    const make = () => {
        const g = random(seed);
        const socket = g.chance(0.9) ? g.pick(ENTRIES.slice(0, 9).concat(['0000:0000:0000:0000:0000:ffff:7f00:0001', '::ffff:127.0.0.1'])) : g.pick([undefined, '', 'x']);
        return request(socket, xffOf(g), g.chance(0.1));
    };
    const t = next.int(TRUSTS.length + 4);
    let makeTrust;
    if (t < TRUSTS.length) {
        makeTrust = TRUSTS[t];
    } else {
        /* compiled by each side, or a list given as is */
        const list = [];
        for (let n = 1 + next.int(3); n > 0; n--) list.push(next.chance(0.3) ? next.pick(['loopback', 'linklocal', 'uniquelocal']) : next.pick(ENTRIES.slice(0, 9)) + (next.chance(0.5) ? '/' + next.pick(['8', '16', '24', '32', '104', '128']) : ''));
        makeTrust = t === TRUSTS.length ? () => list.slice() : null;
        if (!makeTrust) {
            let refTrust, myTrust;
            try {
                refTrust = ref.compile(list);
                myTrust = mine.compile(list);
            } catch (error) {
                continue;
            }
            const label = 'random #' + i + ', compiled ' + show(list);
            check.compare('proxyaddr: ' + label, () => ref(make(), refTrust), () => mine(make(), myTrust));
            check.compare('all: ' + label, () => ref.all(make(), refTrust), () => mine.all(make(), myTrust));
            continue;
        }
    }
    requestCase('random #' + i + ' ' + show(make().headers['x-forwarded-for']) + ', trust ' + show(makeTrust()), make, makeTrust);
}

/* errors from the request, and headers that are not strings */
const ODD = [
    ['no headers', () => ({ socket: { remoteAddress: '1.2.3.4' } })],
    ['no socket nor connection', () => ({ headers: { 'x-forwarded-for': '10.0.0.1' } })],
    ['socket without address', () => ({ headers: {}, socket: {} })],
    ['header 5', () => ({ headers: { 'x-forwarded-for': 5 }, socket: { remoteAddress: '1.2.3.4' } })],
    ['header array', () => ({ headers: { 'x-forwarded-for': ['10.0.0.1', '10.0.0.2'] }, socket: { remoteAddress: '1.2.3.4' } })],
    ['header String object', () => ({ headers: { 'x-forwarded-for': new String(' 10.0.0.2 ,, 10.0.0.1') }, socket: { remoteAddress: '127.0.0.1' } })],
    ['header object with length', () => ({ headers: { 'x-forwarded-for': { length: 3 } }, socket: { remoteAddress: '127.0.0.1' } })],
    ['header true', () => ({ headers: { 'x-forwarded-for': true }, socket: { remoteAddress: '127.0.0.1' } })],
    ['socket address a number', () => ({ headers: { 'x-forwarded-for': '10.0.0.1' }, socket: { remoteAddress: 2130706433 } })],
    ['socket address a String object', () => ({ headers: { 'x-forwarded-for': '10.0.0.1' }, socket: { remoteAddress: new String('127.0.0.1') } })],
    ['req a string', () => 'request'],
    ['req 0', () => 0],
];
for (const [label, makeReq] of ODD) {
    for (const makeTrust of [() => () => true, () => 'loopback', () => [], () => (addr, i) => i < 1, () => undefined, () => 42]) {
        requestCase(label + ', trust ' + show(makeTrust()), makeReq, makeTrust);
    }
}
for (const [label, makeVal] of [['true', () => true], ['{}', () => ({})], ['String object', () => new String('loopback')], ['[1]', () => [1]],
    ['[null]', () => [null]], ['[undefined]', () => [undefined]], ['[String object]', () => [new String('127.0.0.1')]],
    ['[String object loopback]', () => [new String('loopback')]], ['[array]', () => [['127.0.0.1']]], ['[["1.2.3.4", "/"]]', () => [['1.2.3.4', '/']]],
    ['sparse', () => [, '127.0.0.1']], ['["/"]', () => ['/']], ['["127.0.0.1/"]', () => ['127.0.0.1/']], ['["127.0.0.1//8"]', () => ['127.0.0.1//8']]]) {
    compileCase('compile(' + label + ')', makeVal, FIXED);
}

/* security */
for (const name of ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf', 'prototype', 'Loopback', 'loopback ', ' loopback']) {
    compileCase('compile(' + show(name) + '), a name of Object.prototype or a near name', () => name, FIXED);
    compileCase('compile([' + show(name) + '])', () => [name], FIXED);
}
for (const [socket, trust] of [['8.8.8.8', 'loopback'], ['::ffff:8.8.8.8', ['::ffff:10.0.0.0/8']], ['10.0.0.1', ['::ffff:10.0.0.0/8']],
    ['::ffff:10.0.0.1', '10.0.0.0/8'], ['::ffff:a00:1', ['::ffff:0:0/95']], ['fe80::1', 'loopback'], ['2001:db8::1', ['::ffff:0.0.0.0/96']]]) {
    for (const xff of ['127.0.0.1', '1.1.1.1, 127.0.0.1', '::1', 'evil, 10.0.0.1']) {
        requestCase('untrusted peer ' + socket + ', x-forwarded-for ' + show(xff) + ', trust ' + show(trust), () => request(socket, xff), () => trust);
    }
}
const long = new Array(100000).fill('10.0.0.1').join(', ');
for (const trust of [() => () => true, () => 'uniquelocal', () => 'loopback', () => (addr, i) => i < 50000]) {
    check.compare('proxyaddr: 100000 entries, trust ' + show(trust()), () => ref(request('10.0.0.9', long), trust()), () => mine(request('10.0.0.9', long), trust()));
}
check.compare('all: 100000 entries', () => ref.all(request('10.0.0.9', long), 'uniquelocal'), () => mine.all(request('10.0.0.9', long), 'uniquelocal'));

check.done();
