'use strict';

/* fresh@2.0.0: whether a conditional GET can be answered with 304 */

const CACHE_CONTROL_NO_CACHE_REGEXP = /(?:^|,)\s*?no-cache\s*?(?:,|$)/;

/* token === etag, token === 'W/' + etag or 'W/' + token === etag, the token being str[start, end) */
const tokenMatches = (str, start, end, etag) => {
    const length = end - start;
    if (length === etag.length) return str.startsWith(etag, start);
    if (length === etag.length + 2) return str.charCodeAt(start) === 0x57 && str.charCodeAt(start + 1) === 0x2F && str.startsWith(etag, start + 2);
    return length + 2 === etag.length && etag.charCodeAt(0) === 0x57 && etag.charCodeAt(1) === 0x2F && str.startsWith(etag.slice(2), start);
};

/* the list is split at ',' and each entry trimmed of spaces, as the reference does; a list that is the tag
 * itself matches unless splitting or trimming changes it */
const listMatches = (str, etag) => {
    if (str === etag) return etag.indexOf(',') === -1 && etag.charCodeAt(0) !== 0x20 && etag.charCodeAt(etag.length - 1) !== 0x20;
    let pos = 0;
    for (;;) {
        const comma = str.indexOf(',', pos);
        let start = pos, end = comma === -1 ? str.length : comma;
        while (start < end && str.charCodeAt(start) === 0x20) start++;
        while (end > start && str.charCodeAt(end - 1) === 0x20) end--;
        if (tokenMatches(str, start, end, etag)) return true;
        if (comma === -1) return false;
        pos = comma + 1;
    }
};

/* the reference's parsing and comparison, for header values that are not strings */
const parseTokenList = (str) => {
    let end = 0, start = 0;
    const list = [];
    for (let i = 0, len = str.length; i < len; i++) {
        switch (str.charCodeAt(i)) {
            case 0x20:
                if (start === end) start = end = i + 1;
                break;
            case 0x2c:
                list.push(str.substring(start, end));
                start = end = i + 1;
                break;
            default:
                end = i + 1;
        }
    }
    list.push(str.substring(start, end));
    return list;
};

const anyMatches = (noneMatch, etag) => parseTokenList(noneMatch).some((match) => match === etag || match === 'W/' + etag || 'W/' + match === etag);

function fresh(reqHeaders, resHeaders) {
    const modifiedSince = reqHeaders['if-modified-since'];
    const noneMatch = reqHeaders['if-none-match'];
    if (!modifiedSince && !noneMatch) return false;

    /* Cache-Control: no-cache asks for an end-to-end reload */
    const cacheControl = reqHeaders['cache-control'];
    if (cacheControl && (typeof cacheControl !== 'string' || cacheControl.indexOf('no-cache') !== -1)
        && CACHE_CONTROL_NO_CACHE_REGEXP.test(cacheControl)) return false;

    /* If-None-Match takes precedence over If-Modified-Since */
    if (noneMatch) {
        if (noneMatch === '*') return true;
        const etag = resHeaders.etag;
        if (!etag) return false;
        return typeof noneMatch === 'string' && typeof etag === 'string' ? listMatches(noneMatch, etag) : anyMatches(noneMatch, etag);
    }

    const lastModified = resHeaders['last-modified'];
    if (lastModified === modifiedSince && typeof lastModified === 'string') return !Number.isNaN(Date.parse(lastModified));
    return !!lastModified && Date.parse(lastModified) <= Date.parse(modifiedSince);
}

module.exports = fresh;
