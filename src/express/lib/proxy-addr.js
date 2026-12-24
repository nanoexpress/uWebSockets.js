'use strict';

/* proxy-addr@2.0.8, with forwarded@0.2.0 and what it uses of ipaddr.js@1.9.1: the address of the client
 * behind trusted proxies, from the socket address and X-Forwarded-For.
 *
 * Addresses are read as ipaddr.js reads them, quirks included: an IPv4 part may be octal (leading 0, where
 * 0X1F then reads as 0) or hexadecimal (0x), one number alone is a whole IPv4 address; an IPv6 group may
 * have more than four digits if its value fits, '::' may stand for no group at all, eight groups may be
 * followed by a single ':', the last 32 bits may be written as dotted IPv4 (decimal, or hexadecimal after
 * 0x) and a zone index ('%' and letters or digits) is ignored. An IPv4-mapped IPv6 address is matched as
 * its IPv4 address. */

const { skipHeaders, bunField, trustsSocket } = require('../http.js');

const isBun = process.versions.bun !== undefined;

const DIGIT_REGEXP = /^[0-9]+$/;

const IP_RANGES = {
    linklocal: ['169.254.0.0/16', 'fe80::/10'],
    loopback: ['127.0.0.1/8', '::1/128'],
    uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

const hasOwnProperty = Object.prototype.hasOwnProperty;

/* What the last parse read: NONE, IPV4 with the address in `ipv4` as a 32-bit integer, or IPV6 with its
 * eight 16-bit parts in `ipv6`. Module state rather than an object per address: nothing runs between a
 * parse and the reading of its result. */
const NONE = 0, IPV4 = 4, IPV6 = 6;
let ipv4 = 0;
const ipv6 = [0, 0, 0, 0, 0, 0, 0, 0];
const dotted = [0, 0, 0, 0];

/* the value of a hexadecimal digit, or -1 */
const hexValue = (c) => (c >= 0x30 && c <= 0x39 ? c - 0x30 : (c | 0x20) >= 0x61 && (c | 0x20) <= 0x66 ? (c | 0x20) - 0x57 : -1);

/* The parts of str[start, end) separated by '.', into `dotted`: each digits, or 0x or 0X and hex digits.
 * `auto` reads them as an IPv4 address is read (a leading 0 makes a part octal, which stops at the first 8
 * or 9 and reads 0X... as 0), otherwise as the end of an IPv6 address is (decimal or hexadecimal). The
 * number of parts, or -1. The values may exceed what an address allows: the caller checks. */
function parseDotted(str, start, end, auto) {
    let count = 0;
    for (let i = start; ;) {
        let value = 0;
        if (i + 2 < end && str.charCodeAt(i) === 0x30 && (str.charCodeAt(i + 1) | 0x20) === 0x78 && hexValue(str.charCodeAt(i + 2)) !== -1) {
            const zero = auto && str.charCodeAt(i + 1) === 0x58;
            i += 2;
            for (let d; i < end && (d = hexValue(str.charCodeAt(i))) !== -1; i++) value = value * 16 + d;
            if (zero) value = 0;
        } else {
            const first = i;
            const octal = auto && str.charCodeAt(i) === 0x30;
            let reading = true;
            for (let c; i < end && (c = str.charCodeAt(i)) >= 0x30 && c <= 0x39; i++) {
                if (!octal) value = value * 10 + c - 0x30;
                else if (reading && c <= 0x37) value = value * 8 + c - 0x30;
                else reading = false;
            }
            if (i === first) return -1;
        }
        if (count === 4) return -1;
        dotted[count++] = value;
        if (i === end) return count;
        if (str.charCodeAt(i) !== 0x2e) return -1;
        i++;
    }
}

/* Four decimal parts without leading zeros, which is how a socket and nearly every proxy write an address: read in one
 * pass, half the time of a trust check. False for all else, which parseIPv4() reads as ipaddr.js does */
function plainIPv4(str) {
    let address = 0, part = 0, digits = 0, dots = 0;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c === 0x2e) {
            if (digits === 0 || ++dots === 4) return false;
            address = (address << 8) | part;
            part = digits = 0;
        } else if (c < 0x30 || c > 0x39 || (digits === 1 && part === 0) || (part = part * 10 + c - 0x30) > 255) {
            return false;
        } else digits++;
    }
    if (digits === 0 || dots !== 3) return false;
    ipv4 = (address << 8) | part;
    return true;
}

/* four parts of up to 255, or one of up to 0xffffffff */
function parseIPv4(str) {
    if (plainIPv4(str)) return IPV4;
    const count = parseDotted(str, 0, str.length, true);
    if (count === 4) {
        if (dotted[0] > 255 || dotted[1] > 255 || dotted[2] > 255 || dotted[3] > 255) return NONE;
        ipv4 = (dotted[0] << 24) | (dotted[1] << 16) | (dotted[2] << 8) | dotted[3];
        return IPV4;
    }
    if (count !== 1 || dotted[0] > 0xffffffff) return NONE;
    ipv4 = dotted[0] | 0;
    return IPV4;
}

/* Groups of hex digits separated by ':', at most one '::' (which may also lead or end the address). Without
 * '::' there must be eight groups, which may be followed by a single ':'; with '::' up to eight, no ':' at
 * the end. When the address ends in dotted IPv4, the groups before it stand for six parts and the ':' or
 * '::' before it counts as the end of them: '::' there is allowed only after six groups. */
function parseIPv6(str) {
    let end = str.length;
    const percent = str.indexOf('%');
    if (percent !== -1) {
        if (percent === end - 1) return NONE;
        for (let i = percent + 1; i < end; i++) {
            const c = str.charCodeAt(i);
            if (!(c >= 0x30 && c <= 0x39) && !((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a)) return NONE;
        }
        end = percent;
    }
    const colon = str.lastIndexOf(':', end - 1);
    const isDotted = str.indexOf('.', colon) !== -1;
    const stop = isDotted ? colon + 1 : end;
    const size = isDotted ? 6 : 8;

    /* tail: what the groups end with: 0 a group, 1 ':', 2 '::' */
    let i = 0, count = 0, gap = -1, tail = 0;
    if (str.charCodeAt(0) === 0x3a) {
        if (str.charCodeAt(1) !== 0x3a) return NONE;
        gap = 0;
        i = 2;
        tail = 2;
    }
    while (i < stop) {
        let value = 0;
        const start = i;
        for (let d; i < stop && (d = hexValue(str.charCodeAt(i))) !== -1; i++) value = value * 16 + d;
        if (i === start || value > 0xffff || count === size) return NONE;
        ipv6[count++] = value;
        tail = 0;
        if (i === stop) break;
        if (str.charCodeAt(i++) !== 0x3a) return NONE;
        tail = 1;
        if (i < stop && str.charCodeAt(i) === 0x3a) {
            if (gap !== -1) return NONE;
            gap = count;
            i++;
            tail = 2;
        }
    }
    if (isDotted) {
        if (tail === 2 ? count !== 6 : gap === -1 && count !== 6) return NONE;
    } else if (tail === 1 ? gap !== -1 || count !== 8 : gap === -1 && count !== 8) {
        return NONE;
    }

    /* '::': the groups after it move to the end, zeros fill the gap */
    if (gap !== -1 && count < size) {
        const after = count - gap;
        for (let j = 1; j <= after; j++) ipv6[size - j] = ipv6[count - j];
        for (let j = gap; j < size - after; j++) ipv6[j] = 0;
    }
    if (isDotted) {
        if (parseDotted(str, colon + 1, end, false) !== 4
            || dotted[0] > 255 || dotted[1] > 255 || dotted[2] > 255 || dotted[3] > 255) return NONE;
        ipv6[6] = (dotted[0] << 8) | dotted[1];
        ipv6[7] = (dotted[2] << 8) | dotted[3];
    }
    return IPV6;
}

/* An address in a string, or in a String object: NONE, IPV4 or IPV6, the value in ipv4 or ipv6. Only a
 * string with ':' can be IPv6, only one without IPv4. */
const parse = (value) => {
    if (typeof value !== 'string') {
        if (!(value instanceof String)) return NONE;
        value = String(value);
    }
    return value.indexOf(':') === -1 ? parseIPv4(value) : parseIPv6(value);
};

const isIPv4Mapped = () => ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0 && ipv6[5] === 0xffff;

/* parse(), an IPv4-mapped IPv6 address read as its IPv4 address */
const parseCandidate = (value) => {
    const kind = parse(value);
    if (kind !== IPV6 || !isIPv4Mapped()) return kind;
    ipv4 = (ipv6[6] << 16) | ipv6[7];
    return IPV4;
};

/* the prefix length of a netmask such as 255.255.255.0, null if its ones are not contiguous */
const prefixLength = (mask) => {
    const inverted = ~mask;
    return (inverted & (inverted + 1)) === 0 ? Math.clz32(inverted) : null;
};

const maskOf = (bits) => (bits === 0 ? 0 : -1 << (32 - bits));

/* "address", "address/prefix length" or "IPv4 address/netmask": [kind, address, range] */
function parseNotation(note) {
    const pos = note.lastIndexOf('/');
    const str = pos !== -1 ? note.substring(0, pos) : note;
    let kind = parse(str);
    if (kind === NONE) throw new TypeError('invalid IP address: ' + str);
    if (pos === -1 && kind === IPV6 && isIPv4Mapped()) {
        kind = IPV4;
        ipv4 = (ipv6[6] << 16) | ipv6[7];
    }
    const address = kind === IPV4 ? ipv4 : ipv6.slice();
    const max = kind === IPV6 ? 128 : 32;
    let range = pos !== -1 ? note.substring(pos + 1, note.length) : null;
    if (range === null) range = max;
    else if (DIGIT_REGEXP.test(range)) range = parseInt(range, 10);
    else if (kind === IPV4 && parse(range) === IPV4) range = prefixLength(ipv4);
    else range = null;
    if (range <= 0 || range > max) throw new TypeError('invalid range on address: ' + note);
    return [kind, address, range];
}

function trustNone() {
    return false;
}

/* The subnets as tests: IPv4 subnets, and IPv4-mapped ones whose prefix covers the ::ffff: marker, on
 * IPv4 addresses (IPv4-mapped ones included); the other IPv6 subnets on the other IPv6 addresses. A mapped
 * subnet with a shorter prefix matches nothing. */
function compileTrust(subnets) {
    if (subnets.length === 0) return trustNone;
    const nets = [], masks = [], subnets6 = [], ranges6 = [];
    for (let i = 0; i < subnets.length; i++) {
        const [kind, address, range] = subnets[i];
        if (kind === IPV4) {
            masks.push(maskOf(range));
            nets.push(address & maskOf(range));
        } else if (address[0] === 0 && address[1] === 0 && address[2] === 0 && address[3] === 0 && address[4] === 0 && address[5] === 0xffff) {
            if (range < 96) continue;
            const mask = maskOf(range - 96);
            masks.push(mask);
            nets.push(((address[6] << 16) | address[7]) & mask);
        } else {
            subnets6.push(address);
            ranges6.push(range);
        }
    }
    const nets4 = Int32Array.from(nets), masks4 = Int32Array.from(masks);
    const count4 = nets4.length, count6 = subnets6.length;

    function trust(addr) {
        const kind = parseCandidate(addr);
        if (kind === IPV4) {
            for (let k = 0; k < count4; k++) if ((ipv4 & masks4[k]) === nets4[k]) return true;
        } else if (kind === IPV6) {
            for (let k = 0; k < count6; k++) {
                const subnet = subnets6[k];
                let bits = ranges6[k], p = 0;
                while (bits >= 16 && ipv6[p] === subnet[p]) {
                    bits -= 16;
                    p++;
                }
                if (bits === 0 || (bits < 16 && ipv6[p] >> (16 - bits) === subnet[p] >> (16 - bits))) return true;
            }
        }
        return false;
    }
    /* itself, as a wrapper may copy the property */
    trust.compiled = trust;
    return trust;
}

function compile(val) {
    if (!val) throw new TypeError('argument is required');
    let trust;
    if (typeof val === 'string') trust = [val];
    else if (Array.isArray(val)) trust = val.slice();
    else throw new TypeError('unsupported trust argument');

    /* the named ranges, spliced in */
    for (let i = 0; i < trust.length; i++) {
        val = trust[i];
        if (!hasOwnProperty.call(IP_RANGES, val)) continue;
        val = IP_RANGES[val];
        trust.splice(i, 1, ...val);
        i += val.length - 1;
    }
    const subnets = new Array(trust.length);
    for (let i = 0; i < trust.length; i++) subnets[i] = parseNotation(trust[i]);
    return compileTrust(subnets);
}

/* X-Forwarded-For as forwarded reads it, for the list proxyaddr.all returns and for a header that is not a
 * string: the entries right to left, trimmed of spaces, empty ones skipped, behind those of list */
function parseList(header, list) {
    let end = header.length;
    let start = header.length;
    for (let i = header.length - 1; i >= 0; i--) {
        switch (header.charCodeAt(i)) {
            case 0x20:
                if (start === end) start = end = i;
                break;
            case 0x2c:
                if (start !== end) list.push(header.substring(start, end));
                start = end = i;
                break;
            default:
                start = i;
                break;
        }
    }
    if (start !== end) list.push(header.substring(start, end));
    return list;
}

/* On Bun the one field. On Node an application that asks for the address mostly reads another one next, and req.headers has
 * them all */
const forwardedFor = (req) => (isBun ? bunField(req, 'x-forwarded-for') : req.headers['x-forwarded-for']) || '';

const socketAddress = (req) => (req.socket ? req.socket.remoteAddress : req.connection.remoteAddress);

/* the socket address, then X-Forwarded-For right to left */
function forwarded(req, header) {
    return parseList(header, [socketAddress(req)]);
}

/* the list cut after the first address not trusted; trust(addr, i) is asked of all but the last */
function untilUntrusted(req, addrs, trust) {
    if (typeof trust !== 'function') trust = compile(trust);
    for (let i = 0; i < addrs.length - 1; i++) {
        if (i === 0 ? trustsSocket(req.socket, addrs[0], trust) : trust(addrs[i], i)) continue;
        addrs.length = i + 1;
    }
    return addrs;
}

function alladdrs(req, trust) {
    if (!req) throw new TypeError('argument req is required');
    if (trust === trustNone && skipHeaders(req, true)) return [socketAddress(req)];
    const addrs = forwarded(req, forwardedFor(req));
    return trust ? untilUntrusted(req, addrs, trust) : addrs;
}

/* The last address of alladdrs(req, trust), without the list: the header is read right to left only as far
 * as the addresses are trusted. */
function proxyaddr(req, trust) {
    if (!req) throw new TypeError('req argument is required');
    if (!trust) throw new TypeError('trust argument is required');
    if (trust === trustNone && skipHeaders(req)) return socketAddress(req);
    const header = forwardedFor(req);
    if (typeof header !== 'string') {
        const addrs = untilUntrusted(req, forwarded(req, header), trust);
        return addrs[addrs.length - 1];
    }
    let addr = socketAddress(req);
    if (typeof trust !== 'function') trust = compile(trust);
    if (trust === trustNone) return addr;

    let end = header.length;
    for (let i = 0; ; i++) {
        /* the next entry: skip the separators, then back to the comma before it */
        let c;
        while (end > 0 && ((c = header.charCodeAt(end - 1)) === 0x20 || c === 0x2c)) end--;
        if (end === 0 || !(i === 0 ? trustsSocket(req.socket, addr, trust) : trust(addr, i))) return addr;
        let start = end - 1;
        while (start > 0 && header.charCodeAt(start - 1) !== 0x2c) start--;
        let first = start;
        while (header.charCodeAt(first) === 0x20) first++;
        addr = header.slice(first, end);
        end = start;
    }
}

module.exports = proxyaddr;
module.exports.all = alladdrs;
module.exports.compile = compile;
