/* A client sends the same header with each request, and an application offers the same few types: what parse() makes of
 * a string is kept for the next time, for CACHE_MAX strings of up to CACHED_LENGTH characters. A client may send others
 * each time: then they push each other out, as a cache that is full is emptied */
const CACHE_MAX = 64;
const CACHED_LENGTH = 256;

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
        /* a string of its own: one cut from the headers of a request would keep all of them */
        const own = (' ' + text).slice(1);
        const parsed = parse(own);
        if (cache.size === CACHE_MAX) cache.clear();
        cache.set(own, { text: own, parsed });
        return parsed;
    };
};

module.exports = cached;
