/* serve-static used directly: index lists, extensions, dotfiles, redirect, fallthrough, setHeaders */
const serveStatic = require('serve-static');
const express = require('express');

module.exports = async (t) => {
    t.file('site/default.htm', 'default page');
    t.file('site/about.html', 'about');
    t.file('site/.well-known/x.txt', 'well known');
    t.file('site/dir/index.html', 'dir index');
    const app = express();
    app.use(serveStatic('site', { index: ['index.html', 'default.htm'], extensions: ['html'], dotfiles: 'ignore', setHeaders: (res) => res.setHeader('X-Served', 'static') }));
    app.use('/deny', serveStatic('site', { dotfiles: 'deny', fallthrough: false }));
    app.use('/noredirect', serveStatic('site', { redirect: false }));
    app.use((req, res) => res.status(404).send(`not found ${req.path}`));
    app.use((err, req, res, next) => res.status(err.status || 500).send(`error ${err.status}`));
    await t.listen(app);
    for (const path of ['/', '/about', '/about.html', '/dir', '/dir/', '/.well-known/x.txt', '/deny/.well-known/x.txt', '/deny/missing', '/noredirect/dir', '/missing']) await t.request({ path });
};
