/* Set-Cookie as an array, appended, through res.cookie more than once, and read back */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/array', (req, res) => {
        res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; HttpOnly']);
        t.record('getHeader', res.getHeader('set-cookie'));
        res.end();
    });
    app.get('/append', (req, res) => {
        res.append('Set-Cookie', 'c=3');
        res.append('Set-Cookie', ['d=4', 'e=5']);
        res.cookie('f', '6');
        res.cookie('g', { json: true });
        t.record('getHeader', res.getHeader('Set-Cookie'));
        res.send('ok');
    });
    app.get('/replace', (req, res) => {
        res.cookie('h', '7');
        res.set('Set-Cookie', 'only=this');
        res.end();
    });
    app.get('/appendHeader', (req, res) => {
        res.appendHeader('Set-Cookie', 'i=9');
        res.appendHeader('set-cookie', ['j=10']);
        res.appendHeader('X-Multi', 'one');
        res.appendHeader('X-Multi', 'two');
        t.record('getHeaders', res.getHeaders());
        res.end();
    });
    await t.listen(app);
    for (const path of ['/array', '/append', '/replace', '/appendHeader']) await t.request({ path });
};
