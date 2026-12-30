/* encodeurl: percent-encodes what a URL cannot hold and keeps what is already encoded. A % that does
 * not start an escape becomes %25 and a lone surrogate becomes U+FFFD, so it never throws. */

/* the ASCII characters that stay as they are */
const KEEP = new Uint8Array(128);
for (let code = 0x21; code < 0x7f; code++) KEEP[code] = 1;
for (const char of '"<>`{}') KEEP[char.charCodeAt(0)] = 0;

/* what each byte is encoded as: made by the first url that needs it, as it takes more time than loading the module */
let PERCENT = null;
const percentTable = () => Array.from({ length: 256 }, (_, byte) => (byte < 16 ? '%0' : '%') + byte.toString(16).toUpperCase());
const REPLACEMENT = '%EF%BF%BD';

const isHex = (code) => (code >= 0x30 && code <= 0x39) || ((code | 0x20) >= 0x61 && (code | 0x20) <= 0x66);

const encodeUrl = (url) => {
    const str = String(url);
    const length = str.length;
    let encoded = '';
    let last = 0;
    for (let index = 0; index < length; index++) {
        const code = str.charCodeAt(index);
        if (code < 0x80 && KEEP[code] === 1 && (code !== 0x25 || (index + 2 < length && isHex(str.charCodeAt(index + 1)) && isHex(str.charCodeAt(index + 2))))) continue;
        PERCENT ??= percentTable();
        let bytes;
        if (code < 0x80) {
            bytes = PERCENT[code];
        } else if (code < 0x800) {
            bytes = PERCENT[0xc0 | code >> 6] + PERCENT[0x80 | code & 0x3f];
        } else if (code < 0xd800 || code > 0xdfff) {
            bytes = PERCENT[0xe0 | code >> 12] + PERCENT[0x80 | code >> 6 & 0x3f] + PERCENT[0x80 | code & 0x3f];
        } else {
            const next = code < 0xdc00 ? str.charCodeAt(index + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
                const point = (code - 0xd800 << 10) + (next - 0xdc00) + 0x10000;
                bytes = PERCENT[0xf0 | point >> 18] + PERCENT[0x80 | point >> 12 & 0x3f] + PERCENT[0x80 | point >> 6 & 0x3f] + PERCENT[0x80 | point & 0x3f];
                encoded += str.slice(last, index) + bytes;
                last = ++index + 1;
                continue;
            }
            bytes = REPLACEMENT;
        }
        encoded += str.slice(last, index) + bytes;
        last = index + 1;
    }
    return last === 0 ? str : encoded + str.slice(last);
};

module.exports = encodeUrl;
