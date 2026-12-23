/* mime-types: the type of a file extension, the extensions and default charset of a type, and a whole
 * Content-Type from either. The data is mime-db, in mime-db.js. The types most responses use are
 * repeated here, so that they do not load it; once it is loaded, the maps it fills are the only source,
 * as they are exported and may be changed. */
const { extname } = require('path');

/* from mime-db, as mime-db.js has it */
const COMMON_TYPES = new Map([
    ['html', 'text/html'], ['htm', 'text/html'], ['css', 'text/css'], ['js', 'text/javascript'], ['mjs', 'text/javascript'],
    ['json', 'application/json'], ['map', 'application/json'], ['txt', 'text/plain'], ['text', 'text/plain'], ['md', 'text/markdown'],
    ['csv', 'text/csv'], ['xml', 'application/xml'], ['svg', 'image/svg+xml'], ['png', 'image/png'], ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'], ['avif', 'image/avif'], ['ico', 'image/vnd.microsoft.icon'],
    ['pdf', 'application/pdf'], ['zip', 'application/zip'], ['gz', 'application/gzip'], ['wasm', 'application/wasm'],
    ['woff', 'font/woff'], ['woff2', 'font/woff2'], ['ttf', 'font/ttf'], ['otf', 'font/otf'], ['mp3', 'audio/mpeg'],
    ['mp4', 'video/mp4'], ['webm', 'video/webm'], ['ogg', 'audio/ogg'], ['wav', 'audio/wav'], ['bin', 'application/octet-stream']
]);
const COMMON_CHARSETS = new Map([
    ['text/html', 'UTF-8'], ['text/css', 'UTF-8'], ['text/javascript', 'UTF-8'], ['application/json', 'UTF-8'], ['text/plain', 'UTF-8'],
    ['text/markdown', 'UTF-8'], ['text/csv', 'UTF-8'], ['application/javascript', 'UTF-8'], ['application/xml', false],
    ['image/svg+xml', false], ['image/png', false], ['image/jpeg', false], ['image/gif', false], ['image/webp', false],
    ['image/avif', false], ['image/vnd.microsoft.icon', false], ['application/pdf', false], ['application/zip', false],
    ['application/gzip', false], ['application/wasm', false], ['font/woff', false], ['font/woff2', false], ['font/ttf', false],
    ['font/otf', false], ['audio/mpeg', false], ['video/mp4', false], ['video/webm', false], ['audio/ogg', false],
    ['audio/wav', false], ['application/octet-stream', false], ['application/x-www-form-urlencoded', false],
    ['multipart/form-data', false]
]);
/* contentType() of each extension with its dot, as extname() gives it: one look for the files most applications serve */
const COMMON_CONTENT_TYPES = new Map([...COMMON_TYPES].map(([name, type]) => {
    const value = COMMON_CHARSETS.get(type);
    return ['.' + name, value ? type + '; charset=' + value.toLowerCase() : type];
}));

const SPACE = /\s/;
const TEXT = /^text\//i;

let database = null;
const load = () => {
    if (database !== null) return database;
    const data = require('./mime-db.js');
    const types = Object.create(null);
    const extensions = Object.create(null);
    for (const line of data.extensions.split('\n')) {
        const names = line.split(' ');
        const type = names.shift();
        extensions[type] = names;
        for (const name of names) types[name] ??= type;
    }
    for (const line of data.preferred.split('\n')) {
        const [name, type] = line.split(' ');
        types[name] = type;
    }
    const charsets = new Map(data.charsets.split('\n').map((line) => line.split(' ')));
    return (database = { types, extensions, charsets });
};

/* \s of a regular expression */
const isSpace = (code) => code === 0x20 || (code >= 0x09 && code <= 0x0d) || (code > 0x7f && SPACE.test(String.fromCharCode(code)));

/* the type of a Content-Type value: after leading space, up to a semicolon or space */
const typeName = (str) => {
    const length = str.length;
    let start = 0;
    while (start < length && isSpace(str.charCodeAt(start))) start++;
    let end = start;
    while (end < length) {
        const code = str.charCodeAt(end);
        if (code === 0x3b || isSpace(code)) break;
        end++;
    }
    return str.slice(start, end);
};

/* the extension of a path, a file name or an extension with or without its dot, as path.extname()
 * gives it for "x." + path; without a separator that is all after the last dot */
const extensionOf = (path) => {
    if (path.includes('/') || path.includes('\\')) return extname('x.' + path).toLowerCase().slice(1);
    return path.slice(path.lastIndexOf('.') + 1).toLowerCase();
};

const lookup = (path) => {
    if (!path || typeof path !== 'string') return false;
    const extension = extensionOf(path);
    if (!extension) return false;
    return (database === null ? COMMON_TYPES.get(extension) ?? load().types[extension] : database.types[extension]) || false;
};

/* The same of what is mostly an extension alone, as res.format() is given it. Not of the mime-types package */
const lookupName = (name) => (database === null ? COMMON_TYPES.get(name) : undefined) ?? lookup(name);

const charset = (type) => {
    if (!type || typeof type !== 'string') return false;
    const name = typeName(type);
    const lower = name.toLowerCase();
    const common = COMMON_CHARSETS.get(lower);
    if (common !== undefined) return common;
    return load().charsets.get(lower) || (TEXT.test(name) ? 'UTF-8' : false);
};

const contentType = (str) => {
    if (!str || typeof str !== 'string') return false;
    const common = database === null ? COMMON_CONTENT_TYPES.get(str) : undefined;
    if (common !== undefined) return common;
    let mime = str.includes('/') ? str : lookup(str);
    if (!mime) return false;
    if (!mime.includes('charset')) {
        const value = charset(mime);
        if (value) mime += '; charset=' + value.toLowerCase();
    }
    return mime;
};

const extension = (type) => {
    if (!type || typeof type !== 'string') return false;
    const extensions = load().extensions[typeName(type).toLowerCase()];
    return extensions && extensions.length ? extensions[0] : false;
};

module.exports = {
    charset,
    charsets: { lookup: charset },
    contentType,
    extension,
    get extensions() {
        return load().extensions;
    },
    lookup,
    lookupName,
    get types() {
        return load().types;
    }
};
