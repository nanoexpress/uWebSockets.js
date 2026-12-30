/* A client sends the same header with each request, and an application offers the same few types: what parse() makes of
 * a string is kept for the next time, for CACHE_MAX strings of up to CACHED_LENGTH characters. A client may send others
 * each time: only one that comes again soon is kept, and a cache that is full is emptied */
const CACHE_MAX = 64;
const CACHED_LENGTH = 256;

/* A string of its own: one cut from a request would keep all of it. V8 copies one that is to be the name of a property, and
 * finds it equal to a text in a program without a look at the characters. JavaScriptCore takes the piece itself for the name,
 * and gives it back for (' ' + text).slice(1), but join() writes the characters anew */
const nameOf = (text) => {
    const names = Object.create(null);
    names[text] = true;
    return Object.keys(names)[0];
};
const isBun = process.versions.bun !== undefined;

/* The same where only Bun would keep the rest. What is no string stays as it is */
const ownOnBun = isBun ? (value) => (typeof value === 'string' ? [value, ''].join('') : value) : (value) => value;
const ownString = isBun ? ownOnBun : nameOf;

const cached = (parse) => {
    const cache = new Map();
    /* the hashes of those that were not known, two for a place: with one, two strings in turns could push each other out for good */
    const seen = new Int32Array(CACHE_MAX);
    let turn = 0;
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
        let hash = text.length;
        for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
        const place = hash & (CACHE_MAX - 2);
        if (seen[place] !== hash && seen[place + 1] !== hash) {
            turn ^= 1;
            seen[place + turn] = hash;
            return parse(text);
        }
        const own = ownString(text);
        const parsed = parse(own);
        if (cache.size === CACHE_MAX) cache.clear();
        cache.set(own, { text: own, parsed });
        return parsed;
    };
};

module.exports = cached;
module.exports.ownString = ownString;
module.exports.ownOnBun = ownOnBun;
