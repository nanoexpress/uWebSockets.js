/* Node's querystring as a program changed it: the default query parser decodes with the function that is in
 * querystring.unescape when a request comes, for what the request brought and for nothing else, and parses with
 * the function that was in querystring.parse when the application was made */
const express = require('express');
const querystring = require('querystring');

module.exports = async (t) => {
    const { unescape, parse } = querystring;
    const decoded = [];
    const parsed = [];
    querystring.unescape = (text) => {
        decoded.push(text);
        return unescape(text);
    };
    const seen = (req, res) => res.json({ query: req.query, again: req.query, decoded: decoded.splice(0), parsed: parsed.splice(0) });

    /* an application made before parse() is replaced keeps node's own */
    const before = express();
    before.get('/', seen);
    querystring.parse = (...args) => {
        parsed.push(args);
        return parse(...args);
    };
    const after = express();
    after.get('/', seen);
    t.record('made before: the parser of node', before.get('query parser fn') === parse);
    t.record('made after: the replacement', after.get('query parser fn') === querystring.parse);

    for (const app of [before, after]) {
        await t.listen(app);
        for (const path of ['/?name=express', '/?na%6De=a%20b&x=1&x=2', '/?name=express', '/', '/?a+b=c+d&%zz=%41']) await t.request({ path });
    }
};
