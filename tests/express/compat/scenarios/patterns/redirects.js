/* res.redirect in its forms, with the body it makes for the Accept header, and for HEAD */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/plain', (req, res) => res.redirect('/target'));
    app.get('/permanent', (req, res) => res.redirect(301, '/moved'));
    app.get('/absolute', (req, res) => res.redirect('https://example.com/a b?q=ü'));
    app.get('/relative', (req, res) => res.redirect('../up'));
    app.get('/encoded', (req, res) => res.redirect('/path with spaces/%20/ünï'));
    app.get('/script', (req, res) => res.redirect('/<script>alert(1)</script>'));
    app.get('/location', (req, res) => res.location('/loc').status(303).end());
    await t.listen(app);
    for (const path of ['/plain', '/permanent', '/absolute', '/relative', '/encoded', '/script', '/location']) await t.request({ path });
    for (const accept of ['text/html', 'text/plain', 'application/json', '*/*']) await t.request({ path: '/plain', headers: { Accept: accept } });
    await t.request({ method: 'HEAD', path: '/plain' });
};
