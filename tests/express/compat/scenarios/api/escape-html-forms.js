/* Markup in error pages and redirect bodies, as the final handler and res.redirect escape it */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/error', (req, res, next) => next(Object.assign(new Error('<script>alert("x")</script> & \'quotes\''), { status: 400 })));
    app.get('/redirect', (req, res) => res.redirect('/<b>"bold"</b>&\'x\''));
    await t.listen(app);
    await t.request({ path: '/error' });
    await t.request({ path: '/redirect', headers: { Accept: 'text/html' } });
    await t.request({ path: '/%3Cscript%3E&amp;"' });
    await t.request({ method: 'DELETE', path: '/<img>' });
};
