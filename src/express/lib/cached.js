/* A client sends the same header with each request, and an application offers the same few types: what parse() makes of
 * a string is kept for the next time, for CACHE_MAX strings of up to CACHED_LENGTH characters. A client may send others
 * each time: then they push each other out, as a cache that is full is emptied */
const CACHE_MAX = 64;
const CACHED_LENGTH = 256;

/* A string of its own: one cut from a request would keep all of it. JavaScriptCore gives the piece itself back for
 * (' ' + text).slice(1), and makes it the name of a property as it is */
const ownString = (text) => JSON.parse(JSON.stringify(text));

const cached = (parse) => {
    const cache = new Map();
    /* the last one found: a request brings its header as a new string, which is compared faster than it is hashed */
    let last = { text: undefined, parsed: undefined };
    return (text) => {
        if (typeof text !== 'string') return parse(text);
        if (text === last.text) return last.parsed;
        const known = cache.get(text);
        if (known !== undefined) {
            last = known;
            return known.parsed;
        }
        if (text.length > CACHED_LENGTH) return parse(text);
        const own = ownString(text);
        const parsed = parse(own);
        if (cache.size === CACHE_MAX) cache.clear();
        cache.set(own, { text: own, parsed });
        return parsed;
    };
};

module.exports = cached;
module.exports.ownString = ownString;
