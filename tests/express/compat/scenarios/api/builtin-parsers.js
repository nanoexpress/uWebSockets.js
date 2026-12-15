/* express.json, urlencoded, text and raw with their options, as the package provides them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const show = (req, res) => res.json({ body: Buffer.isBuffer(req.body) ? `<Buffer ${req.body.toString('hex')}>` : req.body, type: typeof req.body });
    app.post('/json', express.json(), show);
    app.post('/json-strict-off', express.json({ strict: false }), show);
    app.post('/json-type', express.json({ type: 'application/vnd.api+json' }), show);
    app.post('/json-reviver', express.json({ reviver: (k, v) => (typeof v === 'number' ? v * 10 : v) }), show);
    app.post('/form', express.urlencoded(), show);
    app.post('/form-extended', express.urlencoded({ extended: true }), show);
    app.post('/form-limit', express.urlencoded({ parameterLimit: 2 }), show);
    app.post('/text', express.text(), show);
    app.post('/text-latin1', express.text({ defaultCharset: 'latin1' }), show);
    app.post('/raw', express.raw({ limit: 10 }), show);
    app.use((err, req, res, next) => res.status(err.status).json({ type: err.type, message: err.message, status: err.status, expose: err.expose, body: err.body, charset: err.charset }));
    await t.listen(app);
    const post = (path, type, body) => t.request({ method: 'POST', path, headers: type ? { 'Content-Type': type } : {}, body });
    await post('/json', 'application/json', '{"a":[1,{"b":null}]}');
    await post('/json', 'application/json', '"just a string"');
    await post('/json-strict-off', 'application/json', '"just a string"');
    await post('/json', 'application/json', '{"broken":');
    await post('/json', 'text/plain', '{"a":1}');
    await post('/json', 'application/json; charset=utf-16', '{}');
    await post('/json-type', 'application/vnd.api+json', '{"api":true}');
    await post('/json-reviver', 'application/json', '{"n":4}');
    await post('/json', 'application/json', '');
    await post('/form', 'application/x-www-form-urlencoded', 'a=1&b=x+y&c[d]=2&a=3');
    await post('/form-extended', 'application/x-www-form-urlencoded', 'a=1&b=x+y&c[d]=2&e[]=1&e[]=2');
    await post('/form-limit', 'application/x-www-form-urlencoded', 'a=1&b=2&c=3');
    await post('/text', 'text/plain', 'plain text ✓');
    await post('/text-latin1', 'text/plain', Buffer.from('café', 'latin1'));
    await post('/raw', 'application/octet-stream', Buffer.from([1, 2, 3]));
    await post('/raw', 'application/octet-stream', Buffer.alloc(11));
};
