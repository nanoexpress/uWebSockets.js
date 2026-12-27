'use strict';

/* bytes@3.1.2: "1.5kb" <-> 1536 */

const map = {
    b: 1,
    kb: 1 << 10,
    mb: 1 << 20,
    gb: 1 << 30,
    tb: Math.pow(1024, 4),
    pb: Math.pow(1024, 5),
};

/* the factor of a unit by the code of its first letter, lower-cased */
const UNIT_FACTOR = { 0x6b: map.kb, 0x6d: map.mb, 0x67: map.gb, 0x74: map.tb, 0x70: map.pb };

const formatThousandsRegExp = /\B(?=(\d{3})+(?!\d))/g;
const formatDecimalsRegExp = /(?:\.0*|(\.[^0]+)0+)$/;

const isDigit = (c) => c >= 0x30 && c <= 0x39;

/* str[0, end) is [+-]digits[.digits] */
const isDecimal = (str, end) => {
    let i = 0;
    if (str.charCodeAt(0) === 0x2b || str.charCodeAt(0) === 0x2d) i++;
    const digits = i;
    while (i < end && isDigit(str.charCodeAt(i))) i++;
    if (i === digits) return false;
    if (i === end) return true;
    if (str.charCodeAt(i) !== 0x2e) return false;
    const fraction = ++i;
    while (i < end && isDigit(str.charCodeAt(i))) i++;
    return i === end && i > fraction;
};

/* "<decimal> *<unit>" with a unit of kb, mb, gb, tb or pb in any case is scaled; any other string is read
 * as an integer (so "1.5b" is 1 and "1.5" is 1) */
function parse(val) {
    if (typeof val === 'number' && !isNaN(val)) return val;
    if (typeof val !== 'string') return null;
    const len = val.length;
    let factor = len > 2 && (val.charCodeAt(len - 1) | 0x20) === 0x62 ? UNIT_FACTOR[val.charCodeAt(len - 2) | 0x20] : undefined;
    let floatValue;
    if (factor !== undefined) {
        let end = len - 2;
        while (end > 0 && val.charCodeAt(end - 1) === 0x20) end--;
        if (isDecimal(val, end)) floatValue = parseFloat(val.slice(0, end));
        else factor = undefined;
    }
    if (factor === undefined) {
        factor = map.b;
        floatValue = parseInt(val, 10);
    }
    if (isNaN(floatValue)) return null;
    return Math.floor(factor * floatValue);
}

const autoUnit = (mag) => {
    if (mag >= map.pb) return 'PB';
    if (mag >= map.tb) return 'TB';
    if (mag >= map.gb) return 'GB';
    if (mag >= map.mb) return 'MB';
    if (mag >= map.kb) return 'KB';
    return 'B';
};

function format(value, options) {
    if (!Number.isFinite(value)) return null;
    const thousandsSeparator = (options && options.thousandsSeparator) || '';
    const unitSeparator = (options && options.unitSeparator) || '';
    const decimalPlaces = (options && options.decimalPlaces !== undefined) ? options.decimalPlaces : 2;
    const fixedDecimals = Boolean(options && options.fixedDecimals);
    let unit = (options && options.unit) || '';
    if (!unit || !map[unit.toLowerCase()]) unit = autoUnit(Math.abs(value));

    let str = (value / map[unit.toLowerCase()]).toFixed(decimalPlaces);
    /* "1.50" -> "1.5", "1.00" -> "1" */
    if (!fixedDecimals) str = str.replace(formatDecimalsRegExp, '$1');
    if (thousandsSeparator) {
        const dot = str.indexOf('.');
        str = dot === -1
            ? str.replace(formatThousandsRegExp, thousandsSeparator)
            : str.slice(0, dot).replace(formatThousandsRegExp, thousandsSeparator) + str.slice(dot);
    }
    return str + unitSeparator + unit;
}

function bytes(value, options) {
    if (typeof value === 'string') return parse(value);
    if (typeof value === 'number') return format(value, options);
    return null;
}

module.exports = bytes;
bytes.format = format;
bytes.parse = parse;
