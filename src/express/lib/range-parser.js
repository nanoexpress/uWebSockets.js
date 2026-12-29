'use strict';

/* range-parser@1.3.0: the ranges of a Range header, capped to the size; -1 when none can be satisfied,
 * -2 when the header is malformed */

/* a byte position is digits only */
const parsePos = (str) => {
    if (str.length === 0) return NaN;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x30 || c > 0x39) return NaN;
    }
    return Number(str);
};

const EMPTY = -1;

/* parsePos() of a part of a string without the blanks around it, EMPTY where nothing is left */
const positionIn = (str, from, to) => {
    let value = 0;
    if (from < to && to - from <= 15) {
        let i = from;
        for (; i < to; i++) {
            const c = str.charCodeAt(i);
            if (c < 0x30 || c > 0x39) break;
            value = value * 10 + (c - 0x30);
        }
        if (i === to) return value;
    }
    const text = str.slice(from, to).trim();
    return text.length === 0 ? EMPTY : parsePos(text);
};

/* overlapping and adjacent ranges merged, in the order of the first range of each merge */
const combineRanges = (ranges) => {
    const ordered = ranges.map((range, index) => ({ start: range.start, end: range.end, index })).sort((a, b) => a.start - b.start);
    let last = 0;
    for (let i = 1; i < ordered.length; i++) {
        const range = ordered[i], current = ordered[last];
        if (range.start > current.end + 1) {
            ordered[++last] = range;
        } else if (range.end > current.end) {
            current.end = range.end;
            current.index = Math.min(current.index, range.index);
        }
    }
    ordered.length = last + 1;
    const combined = ordered.sort((a, b) => a.index - b.index).map((range) => ({ start: range.start, end: range.end }));
    combined.type = ranges.type;
    return combined;
};

function rangeParser(size, str, options) {
    if (typeof str !== 'string') throw new TypeError('argument str must be a string');
    const index = str.indexOf('=');
    if (index === -1) return -2;
    const ranges = [];
    ranges.type = str.slice(0, index);
    let pos = index + 1;
    for (;;) {
        const comma = str.indexOf(',', pos);
        const specEnd = comma === -1 ? str.length : comma;
        const dash = str.indexOf('-', pos);
        if (dash === -1 || dash >= specEnd) return -2;
        let start = positionIn(str, pos, dash);
        let end = positionIn(str, dash + 1, specEnd);
        if (start === EMPTY) {
            /* "-n": the last n */
            start = size - (end === EMPTY ? NaN : end);
            end = size - 1;
        } else if (end === EMPTY) {
            end = size - 1;
        }
        if (end > size - 1) end = size - 1;
        if (isNaN(start) || isNaN(end)) return -2;
        /* an unsatisfiable range is left out */
        if (start <= end && start >= 0) ranges.push({ start, end });
        if (comma === -1) break;
        pos = comma + 1;
    }
    if (ranges.length < 1) return -1;
    return options && options.combine && ranges.length > 1 ? combineRanges(ranges) : ranges;
}

module.exports = rangeParser;
