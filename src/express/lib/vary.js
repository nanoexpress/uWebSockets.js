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

const append = (header, field) => {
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

const vary = (res, field) => {
    if (!res || !res.getHeader || !res.setHeader) throw new TypeError('res argument is required');
    const current = res.getHeader('Vary') || '';
    const value = append(Array.isArray(current) ? current.join(', ') : String(current), field);
    if (value) res.setHeader('Vary', value);
};

vary.append = append;

module.exports = vary;
