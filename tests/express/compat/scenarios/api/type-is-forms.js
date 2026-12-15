/* req.is over many Content-Type forms, with no type and with no body */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => res.json({
        json: req.is('json'),
        text: req.is('text/*'),
        many: req.is(['html', 'application/*+json', 'urlencoded', 'multipart']),
        exact: req.is('application/json'),
        star: req.is('*/*'),
        any: req.is(),
    }));
    await t.listen(app);
    const types = ['application/json', 'Application/JSON; charset=UTF-8', 'application/vnd.api+json', 'text/plain; charset=latin1', 'text/html',
        'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'image/svg+xml', 'invalid', 'application/json;', ''];
    for (const type of types) await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': type }, body: 'x' });
    await t.request({ method: 'POST', path: '/', body: 'no type' });
    await t.request({ method: 'POST', path: '/' });
};
