/* The extended query parser over nested, indexed, repeated, deep, prototype and odd query strings */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('query parser', 'extended');
    app.get('/', (req, res) => res.json(req.query));
    await t.listen(app);
    const queries = ['a[b][c]=d', 'a[]=1&a[]=2', 'a[1]=b&a[0]=a', 'a[25]=x', 'a[0]=x&a=y', 'a=1&a=2&a=3', 'a.b=c', 'a[b]=1&a=2',
        'a[b][c][d][e][f][g][h]=deep', '__proto__[x]=1', 'constructor[prototype][x]=1', 'a=%26%3D&b=%2B&c=+', 'a[=1', 'a]=1',
        Array.from({ length: 30 }, (_, i) => `k${i}=v`).join('&'), 'a[]=&b[c]', '=x&&y=&z', 'a[b]=c&a[]=d'];
    for (const query of queries) await t.request({ path: `/?${query}` });
};
