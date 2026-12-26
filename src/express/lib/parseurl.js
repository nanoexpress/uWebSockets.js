/* parseurl: req.url (and req.originalUrl) parsed like url.parse() and kept on the request until the
 * string changes. A path with an optional query, the form of nearly every request, is split here;
 * everything else goes to url.parse(). */

const { parse, Url } = require('url');

/* What url.parse() would escape, trim or take as a fragment */
const NOT_PLAIN = /[\t\n\f\r #\xa0\ufeff]/;

/* The last url that the router found to start with "/", to have nothing of that and no "%" in its path, and the length
 * of its query with the "?": the next router asks about the same, or about what is left of it in a mount, and then
 * the application does. Its path is cut out once for all of them, null until then */
const lastPlain = { url: '', queryLength: 0, path: null };
const lastPath = () => (lastPlain.path ??= lastPlain.url.slice(0, lastPlain.url.length - lastPlain.queryLength));

const parsePath = (str) => {
    if (typeof str !== 'string' || str.charCodeAt(0) !== 0x2f) return parse(str);
    let query;
    let path;
    if (str === lastPlain.url) query = lastPlain.queryLength === 0 ? -1 : (path = lastPath()).length;
    else if (NOT_PLAIN.test(str)) return parse(str);
    else query = str.indexOf('?');
    const url = new Url();
    url.path = str;
    url.href = str;
    if (query === -1) {
        url.pathname = str;
    } else {
        url.pathname = path ?? str.slice(0, query);
        url.query = str.slice(query + 1);
        url.search = str.slice(query);
    }
    return url;
};

const isCurrent = (url, parsed) => parsed instanceof Url && parsed._raw === url;

const parseurl = (req) => {
    const url = req.url;
    if (url === undefined) return undefined;
    /* null on a request of ../http.js without one. On another object it is where the parseurl package has it, but not when
     * that is the accessor of ../request.js, which comes here */
    let parsed = req._parsed;
    const isOwn = parsed !== undefined;
    if (!isOwn && Object.hasOwn(req, '_parsedUrl')) parsed = req._parsedUrl;
    if (isCurrent(url, parsed)) return parsed;
    parsed = parsePath(url);
    parsed._raw = url;
    if (isOwn) req._parsed = parsed;
    else req._parsedUrl = parsed;
    return parsed;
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
module.exports.lastPlain = lastPlain;
module.exports.lastPath = lastPath;
module.exports.NOT_PLAIN = NOT_PLAIN;
