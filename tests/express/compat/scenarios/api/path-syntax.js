/* The path syntax of Express 5: params, named wildcards, optional braces, several params in a segment, regexps */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const echo = (req, res) => res.json({ route: req.route.path.toString(), params: req.params });
    app.get('/user/:id', echo);
    app.get('/files/*path', echo);
    app.get('/opt{/:maybe}', echo);
    app.get('/range/:from-:to', echo);
    app.get('/ext/:name.:ext', echo);
    app.get('/both{/*rest}', echo);
    app.get(/^\/re\/(\d+)$/, echo);
    app.get(/^\/named\/(?<word>[a-z]+)$/, echo);
    app.get(['/list/a', '/list/b/:x'], echo);
    app.get('/quoted/:"weird name"', echo);
    app.get('/esc\\(paren\\)', echo);
    await t.listen(app);
    const paths = ['/user/42', '/user/', '/files/a/b/c.txt', '/files/', '/opt', '/opt/here', '/range/1-5', '/ext/report.pdf', '/both', '/both/x/y',
        '/re/123', '/re/abc', '/named/hello', '/list/a', '/list/b/9', '/quoted/val', '/esc(paren)', '/user/42/extra'];
    for (const path of paths) await t.request({ path });
};
