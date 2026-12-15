/* req.accepts and its siblings over Accept forms: quality values, wildcards, parameters, case, garbage */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.json({
        types: req.accepts(['text/html', 'application/json', 'text/plain', 'image/webp']),
        one: req.accepts('json'),
        all: req.accepts(),
        encodings: req.acceptsEncodings(['br', 'gzip', 'deflate', 'identity']),
        charsets: req.acceptsCharsets(['utf-8', 'iso-8859-1', 'utf-16']),
        languages: req.acceptsLanguages(['en-US', 'en', 'fr', 'zh-Hant-TW']),
    }));
    await t.listen(app);
    const forms = [
        {},
        { Accept: 'application/json;q=0.8, text/html', 'Accept-Encoding': 'gzip;q=0.8, br', 'Accept-Charset': 'utf-8;q=0.1, *;q=0.5', 'Accept-Language': 'en-US;q=0.5, fr' },
        { Accept: 'text/*, */*;q=0.1', 'Accept-Encoding': '*', 'Accept-Language': 'zh-Hant, en-GB;q=0.9' },
        { Accept: 'image/*;q=0, application/json;q=0', 'Accept-Encoding': 'identity;q=0, *;q=0', 'Accept-Charset': 'utf-16', 'Accept-Language': 'de' },
        { Accept: 'text/html;level=1, text/html;q=0.5, application/json;format=compact', 'Accept-Encoding': 'GZIP', 'Accept-Language': '*' },
        { Accept: 'garbage', 'Accept-Encoding': ',,;q=x', 'Accept-Charset': 'x-unknown', 'Accept-Language': 'EN' },
    ];
    for (const headers of forms) await t.request({ path: '/', headers });
};
