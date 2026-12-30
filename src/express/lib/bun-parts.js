/* getParts() of bun.js, loaded by the first call, with functions of bun.js */
let arrayBuffer, bytes, text;

/* of a Content-Disposition: one of ; and =, a quoted string, or what comes before the next of them or a space */
const TOKEN = /[\t-\r ]*(?:([;=])|"(?:([^"]*)"|[^]*)|([^;=\t-\r ]*))/y;

/* the headers of a part, which end with an empty line, and what follows. As Multipart.h and MessageParser.h */
const partOf = (bytes) => {
    const part = { data: undefined };
    let at = 0;
    let isNamed = true;
    for (let i = 0; i < 10; i++) {
        let end = at;
        while (end < bytes.length && bytes[end] !== 58 && bytes[end] > 32) end++;
        if (end === bytes.length || bytes[end] === 13) {
            if (bytes[end + 1] !== 10) return undefined;
            part.data = arrayBuffer(bytes.subarray(end + 2));
            return part;
        }
        const key = bytes.toString('latin1', at, end).toLowerCase();
        for (end++; bytes[end] !== 13 && (bytes[end] === 58 || bytes[end] < 33);) end++;
        const lineEnd = bytes.indexOf(13, end);
        if (lineEnd === -1 || bytes[lineEnd + 1] !== 10) return undefined;
        const value = bytes.toString('utf8', end, lineEnd);
        at = lineEnd + 2;
        isNamed &&= key !== '';
        if (!isNamed) continue;
        if (key === 'content-type') {
            part.type = value;
        } else if (key === 'content-disposition') {
            TOKEN.lastIndex = 0;
            const next = () => {
                const [, operator, quoted, plain] = TOKEN.exec(value);
                return operator ?? quoted ?? plain ?? '';
            };
            for (let name = next(); name !== ''; name = next()) {
                const operator = next();
                const given = operator === '' || operator[0] === ';' ? '' : next();
                if (operator !== '' && operator[0] !== ';') next();
                if (name === 'name' || name === 'filename') part[name] = given;
            }
        }
    }
    return undefined;
};

const getParts = (body, contentType) => {
    const type = text(contentType);
    const at = type.startsWith('multipart/') ? type.indexOf('=', 10) : -1;
    const boundary = Buffer.from(`--${type.slice(at + 1)}`);
    if (at === -1 || boundary.length < 3 || boundary.length > 72) return undefined;
    /* the bytes where they are: each part is copied out of them */
    const data = typeof body === 'string' ? Buffer.from(body) : bytes(body);
    const all = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const parts = [];
    let start = all.indexOf(boundary);
    while (start !== -1) {
        start += boundary.length;
        const end = all.indexOf(boundary, start);
        const part = end - start < 4 ? undefined : partOf(all.subarray(start + 2, end - 2));
        if (part === undefined) break;
        parts.push(part);
        start = end;
    }
    return parts;
};

module.exports = (functions) => {
    ({ arrayBuffer, bytes, text } = functions);
    return getParts;
};
