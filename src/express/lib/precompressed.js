/* The option `precompressed` of res.sendFile(), res.download() and express.static(), which Express does not have: the files
 * `name`.br, `name`.zst and `name`.gz beside the file `name` are sent in its place to clients that take them. Here is which
 * to look for, send.js looks. */

'use strict';

const { rankEncodings } = require('./accepts');
const { ownOnBun } = require('./cached');

/* The encodings the option may name, as a rule the smallest files first, and the extension of each */
const EXTENSION_OF = { br: '.br', zstd: '.zst', gzip: '.gz' };
const ENCODINGS = Object.keys(EXTENSION_OF);

function precompressedOption(value) {
    if (value === undefined || value === false) return null;
    if (value === true) return ENCODINGS;
    if (!Array.isArray(value) || value.length === 0 || !value.every((name) => ENCODINGS.includes(name))) {
        throw new TypeError(`precompressed option must be true, false or a list of ${ENCODINGS.join(', ')}`);
    }
    return value;
}

/* What to look for, best first, for each Accept-Encoding seen with each list of encodings: browsers send a handful.
 * HEADERS_MAX of them at most for a list, and as many lists, forgotten all at once. The list of `true` is not joined */
const HEADERS_MAX = 256;
const rankedByList = new Map();

function rankedEncodings(header, encodings) {
    if (header.length > 100) return rankEncodings(header, encodings);
    const list = encodings === ENCODINGS ? '' : encodings.join();
    let rankedByHeader = rankedByList.get(list);
    if (rankedByHeader === undefined) {
        if (rankedByList.size >= HEADERS_MAX) rankedByList.clear();
        rankedByList.set(list, (rankedByHeader = new Map()));
    }
    let ranked = rankedByHeader.get(header);
    if (ranked === undefined) {
        if (rankedByHeader.size >= HEADERS_MAX) rankedByHeader.clear();
        ranked = rankEncodings(header, encodings);
        rankedByHeader.set(ownOnBun(header), ranked);
    }
    return ranked;
}

module.exports = { EXTENSION_OF, precompressedOption, rankedEncodings };
