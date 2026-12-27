/* Responses with many fields, a long value, and many cookies */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/many', (req, res) => {
        for (let i = 0; i < 100; i++) res.set(`X-Field-${i}`, `value ${i}`);
        res.send('many');
    });
    app.get('/long', (req, res) => res.set('X-Long', 'v'.repeat(20000)).send('long'));
    app.get('/cookies', (req, res) => {
        for (let i = 0; i < 30; i++) res.cookie(`c${i}`, 'x'.repeat(100));
        res.send('cookies');
    });
    await t.listen(app);
    for (const path of ['/many', '/long', '/cookies']) await t.request({ path });
};
