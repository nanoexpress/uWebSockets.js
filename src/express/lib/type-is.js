/* type-is: whether a request has a body, and which of the given types its Content-Type is. A type may
 * be an extension ("json"), "urlencoded", "multipart", a media type with wildcards ("text/*") or a
 * structured syntax suffix ("+json", "*\/*+json"). */

const contentType = require('./content-type.js');
const mime = require('./mime-types.js');
const cached = require('./cached.js');
const { declaredBody, hasNo, requestField, WITH_BODY } = require('../http.js');

const isBun = process.versions.bun !== undefined;
const TYPE_ONLY = { parameters: false };

/* media-typer's test of a type/subtype (RFC 6838): each name a letter or digit, then up to 126 of
 * these; flag 1: letter or digit, 2: in a type name, 4: in a subtype name */
const NAME = new Uint8Array(128);
for (const char of '!#$&^_-') NAME[char.charCodeAt(0)] = 2 | 4;
for (const char of '.+') NAME[char.charCodeAt(0)] = 4;
for (let code = 0x30; code <= 0x39; code++) NAME[code] = 1 | 2 | 4;
for (let code = 0x61; code <= 0x7a; code++) NAME[code] = NAME[code - 0x20] = 1 | 2 | 4;

const isName = (str, start, end, flag) => {
    if (end - start < 1 || end - start > 127) return false;
    const first = str.charCodeAt(start);
    if (first > 0x7f || (NAME[first] & 1) === 0) return false;
    for (let index = start + 1; index < end; index++) {
        const code = str.charCodeAt(index);
        if (code > 0x7f || (NAME[code] & flag) === 0) return false;
    }
    return true;
};

const typeOf = cached((media) => {
    const type = contentType.parse(media, TYPE_ONLY).type;
    const slash = type.indexOf('/');
    return isName(type, 0, slash, 2) && isName(type, slash + 1, type.length, 4) ? type : null;
});

/* the media type of a Content-Type, lower case without parameters, or null. What is before the parameters is kept: a
 * client sends the same one, while what follows may differ each time, as a multipart boundary does */
const normalizeType = (value) => {
    if (!value) return null;
    const semicolon = value.indexOf(';');
    return typeOf(semicolon === -1 ? value : value.slice(0, semicolon));
};

/* kept, as these come from the application: what a client sends is not, so that it can fill nothing */
const normalize = cached((type) => {
    if (typeof type !== 'string') return false;
    switch (type) {
        case 'urlencoded': return 'application/x-www-form-urlencoded';
        case 'multipart': return 'multipart/*';
    }
    if (type[0] === '+') return '*/*' + type;
    return type.includes('/') ? type : mime.lookup(type);
});

/* whether the media type actual is of the type expected, which may hold wildcards and a +suffix */
const match = (expected, actual) => {
    if (expected === false) return false;
    const slash = actual.indexOf('/');
    const expectedSlash = expected.indexOf('/');
    if (slash === -1 || actual.includes('/', slash + 1) || expectedSlash === -1 || expected.includes('/', expectedSlash + 1)) return false;
    if (expected === actual) return true;
    if (!(expectedSlash === 1 && expected[0] === '*') && expected.slice(0, expectedSlash) !== actual.slice(0, slash)) return false;
    const subtype = expected.slice(expectedSlash + 1);
    const actualSubtype = actual.slice(slash + 1);
    if (subtype.startsWith('*+')) {
        return subtype.length <= actualSubtype.length + 1 && subtype.slice(1) === actualSubtype.slice(1 - subtype.length);
    }
    return subtype === '*' || subtype === actualSubtype;
};

/* the first type that matches, or the media type itself for a wildcard or a suffix */
const firstMatch = (val, types, from) => {
    for (let index = from; index < types.length; index++) {
        const type = types[index];
        if (match(normalize(type), val)) return type[0] === '+' || type.includes('*') ? val : type;
    }
    return false;
};

/* the types may be one array or several arguments */
function is(value, types) {
    if (value && typeof value === 'object') value = value.headers['content-type'];
    const val = normalizeType(value);
    if (!val) return false;
    if (types && !Array.isArray(types)) return firstMatch(val, arguments, 1);
    return types && types.length ? firstMatch(val, types, 0) : val;
}

/* On Bun a field is asked for alone, as the object of all of them costs twenty times that. On Node it is made for the price
 * of a few */
const hasBody = isBun
    ? (req) => requestField(req, 'transfer-encoding') !== undefined || !isNaN(requestField(req, 'content-length'))
    : (req) => !hasNo(req, WITH_BODY) && (req.headers['transfer-encoding'] !== undefined || !isNaN(req.headers['content-length']));

/* null for a request without a body */
function typeofrequest(req, types) {
    /* what the addon gave of most requests with a body, not on Bun: req.headers need not be made for these */
    const declared = declaredBody(req);
    if (declared === null && !hasBody(req)) return null;
    const value = declared !== null ? declared.type : isBun ? requestField(req, 'content-type') : req.headers['content-type'];
    return is(value, arguments.length > 2 ? Array.prototype.slice.call(arguments, 1) : types);
}

typeofrequest.is = is;
typeofrequest.hasBody = hasBody;
typeofrequest.normalize = normalize;
typeofrequest.match = match;

module.exports = typeofrequest;
