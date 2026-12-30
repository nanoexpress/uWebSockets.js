/* vary: adds header names to a Vary header, once each and case-insensitively; "*" absorbs everything */

const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/* the names of a comma-separated list, spaces around each name trimmed, empty names kept */
const parse = (header) => {
    const list = [];
    let start = 0;
    let end = 0;
    for (let index = 0, length = header.length; index < length; index++) {
        const code = header.charCodeAt(index);
        if (code === 0x2c) {
            list.push(header.slice(start, end));
            start = end = index + 1;
        } else if (code !== 0x20) {
            end = index + 1;
        } else if (start === end) {
            start = end = index + 1;
        }
    }
    list.push(header.slice(start, end));
    return list;
};

const appended = (header, field) => {
    if (typeof header !== 'string') throw new TypeError('header argument is required');
    if (!field) throw new TypeError('field argument is required');
    /* nearly every call: one name, of which the header has nothing */
    if (typeof field === 'string' && field !== '*' && FIELD_NAME.test(field)) {
        if (header === '') return field;
        const lower = header.toLowerCase();
        if (!lower.includes('*') && !lower.includes(field.toLowerCase())) return header + ', ' + field;
    }
    const fields = Array.isArray(field) ? field : parse(String(field));
    for (let i = 0; i < fields.length; i++) {
        if (!FIELD_NAME.test(fields[i])) throw new TypeError('field argument contains an invalid header name');
    }
    if (header === '*') return header;

    const names = parse(header.toLowerCase());
    if (fields.includes('*') || names.includes('*')) return '*';
    let value = header;
    for (let i = 0; i < fields.length; i++) {
        const name = fields[i].toLowerCase();
        if (names.includes(name)) continue;
        names.push(name);
        value = value ? value + ', ' + fields[i] : fields[i];
    }
    return value;
};

/* By field and header, what came of adding the one to the other: an application adds the same few in the same order to every
 * response. The first ones stay, and only short ones, for an application that makes them up */
const KNOWN_MAX = 64;
const KNOWN_LENGTH_MAX = 256;
const KNOWN = new Map();
let known = 0;

/* a string of its own: one cut out of a longer one keeps that alive */
const copyOf = (str) => JSON.parse(JSON.stringify(str));

const append = (header, field) => {
    const value = KNOWN.get(field)?.get(header);
    return value === undefined ? appendNew(header, field) : value;
};

function appendNew(header, field) {
    const value = appended(header, field);
    /* (an array may be another one the next time) */
    if (known < KNOWN_MAX && typeof field === 'string' && typeof header === 'string' && header.length + field.length <= KNOWN_LENGTH_MAX) {
        known++;
        if (!KNOWN.has(field)) KNOWN.set(copyOf(field), new Map());
        KNOWN.get(field).set(copyOf(header), copyOf(value));
    }
    return value;
}

const vary = (res, field) => {
    if (!res || !res.getHeader || !res.setHeader) throw new TypeError('res argument is required');
    const current = res.getHeader('Vary') || '';
    const value = append(Array.isArray(current) ? current.join(', ') : String(current), field);
    if (value) res.setHeader('Vary', value);
};

vary.append = append;

module.exports = vary;
