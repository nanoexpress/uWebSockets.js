/* The query parser setting: simple, extended, false and a function, on nested and repeated keys */
const express = require('express');

module.exports = async (t) => {
    const modes = { simple: 'simple', extended: 'extended', off: false, fn: (str) => ({ raw: str }) };
    const query = '/?a=1&a=2&b[c]=3&d[]=4&e=%20x&f&g=&h[i][j]=5&__proto__[x]=1';
    for (const mode of Object.values(modes)) {
        const app = express();
        app.set('query parser', mode);
        app.get('/', (req, res) => res.json({ query: req.query, proto: Object.getPrototypeOf(req.query) === null ? 'null' : 'object' }));
        await t.listen(app);
        await t.request({ path: query });
        await t.request({ path: '/' });
    }
};
