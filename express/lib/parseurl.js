/* parseurl: req.url (and req.originalUrl) parsed like url.parse() and kept on the request until the
 * string changes. A path with an optional query, the form of nearly every request, is split here;
 * everything else goes to url.parse(). */

const { parse, Url } = require('url');

const parsePath = (str) => {
    if (typeof str !== 'string' || str.charCodeAt(0) !== 0x2f) return parse(str);
    let query = -1;
    for (let index = 1, length = str.length; index < length; index++) {
        switch (str.charCodeAt(index)) {
            case 0x3f: if (query === -1) query = index; break;
            /* what url.parse() would escape, trim or take as a fragment */
            case 0x09: case 0x0a: case 0x0c: case 0x0d: case 0x20: case 0x23: case 0xa0: case 0xfeff:
                return parse(str);
        }
    }
    const url = new Url();
    url.path = str;
    url.href = str;
    if (query === -1) {
        url.pathname = str;
    } else {
        url.pathname = str.slice(0, query);
        url.query = str.slice(query + 1);
        url.search = str.slice(query);
    }
    return url;
};

const isCurrent = (url, parsed) => parsed instanceof Url && parsed._raw === url;

const parseurl = (req) => {
    const url = req.url;
    if (url === undefined) return undefined;
    let parsed = req._parsedUrl;
    if (isCurrent(url, parsed)) return parsed;
    parsed = parsePath(url);
    parsed._raw = url;
    return (req._parsedUrl = parsed);
};

parseurl.original = (req) => {
    const url = req.originalUrl;
    if (typeof url !== 'string') return parseurl(req);
    let parsed = req._parsedOriginalUrl;
    if (isCurrent(url, parsed)) return parsed;
    parsed = parsePath(url);
    parsed._raw = url;
    return (req._parsedOriginalUrl = parsed);
};

module.exports = parseurl;
