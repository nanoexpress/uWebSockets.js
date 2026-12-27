/* escape-html: the characters that can end HTML text or an attribute value, as character references */

const SPECIAL = /["&'<>]/;

const escapeHtml = (string) => {
    const str = '' + string;
    /* exec() rather than search(): when nothing is found, as for most strings, it is the faster of the two on V8 and JSC */
    const match = SPECIAL.exec(str);
    if (match === null) return str;
    let html = str.slice(0, match.index);
    let last = match.index;
    for (let index = match.index; index < str.length; index++) {
        const code = str.charCodeAt(index);
        /* the five are all at most ">" (62) */
        if (code > 62) continue;
        let reference;
        switch (code) {
            case 34: reference = '&quot;'; break;
            case 38: reference = '&amp;'; break;
            case 39: reference = '&#39;'; break;
            case 60: reference = '&lt;'; break;
            case 62: reference = '&gt;'; break;
            default: continue;
        }
        if (last !== index) html += str.slice(last, index);
        html += reference;
        last = index + 1;
    }
    return last !== str.length ? html + str.slice(last) : html;
};

module.exports = escapeHtml;
