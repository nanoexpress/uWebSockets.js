/* json-server 0.17, an Express application: REST over an in-memory database, filters, pages, relations, custom routes, rewrites, its static page */
const jsonServer = require('json-server');

module.exports = async (t) => {
    t.file('public/index.html', '<h1>json-server</h1>');
    const server = jsonServer.create();
    const router = jsonServer.router({
        posts: [{ id: 1, title: 'one', views: 5 }, { id: 2, title: 'two', views: 10 }, { id: 3, title: 'three', views: 1 }],
        comments: [{ id: 1, body: 'nice', postId: 1 }, { id: 2, body: 'hm', postId: 1 }],
        profile: { name: 'typicode' },
    });
    router.render = (req, res) => res.jsonp(req.headers['x-wrapped'] ? { data: res.locals.data } : res.locals.data);
    /* json-server deletes what it has read from req.query, which Express 5 makes anew at each read */
    server.use((req, res, next) => {
        Object.defineProperty(req, 'query', { configurable: true, enumerable: true, writable: true, value: req.query });
        next();
    });
    server.use(jsonServer.defaults({ static: `${t.dir}/public`, logger: false }));
    server.use(jsonServer.rewriter({ '/api/*': '/$1', '/latest': '/posts?_sort=id&_order=desc&_limit=1' }));
    server.get('/echo', (req, res) => res.jsonp(req.query));
    server.use(jsonServer.bodyParser);
    server.use((req, res, next) => {
        if (req.method === 'POST') req.body.createdAt = Date.now();
        next();
    });
    server.use(router);
    await t.listen(server);
    const json = { 'Content-Type': 'application/json' };
    for (const path of ['/', '/db', '/posts', '/posts/1', '/posts/9', '/posts?title=two', '/posts?q=t&_sort=views&_order=desc', '/posts?views_gte=5&views_lte=9', '/posts?_page=1&_limit=2',
        '/posts/1?_embed=comments', '/comments?_expand=post', '/posts/1/comments', '/profile', '/api/posts/2', '/latest', '/echo?a=1&b=2', '/posts/1?callback=cb']) {
        await t.request({ path, headers: { Origin: 'http://client.test' } });
    }
    await t.request({ method: 'POST', path: '/posts', headers: json, body: '{"title":"four"}' });
    await t.request({ method: 'POST', path: '/posts/1/comments', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'body=from+a+form' });
    await t.request({ method: 'PUT', path: '/posts/2', headers: json, body: '{"title":"replaced"}' });
    await t.request({ method: 'PATCH', path: '/posts/3', headers: json, body: '{"views":2}' });
    await t.request({ method: 'POST', path: '/posts/3', headers: { ...json, 'X-HTTP-Method-Override': 'PATCH' }, body: '{"views":3}' });
    await t.request({ method: 'DELETE', path: '/posts/1' });
    await t.request({ path: '/comments', headers: { 'X-Wrapped': '1', 'Accept-Encoding': 'gzip' } });
    await t.request({ method: 'OPTIONS', path: '/posts', headers: { Origin: 'http://client.test', 'Access-Control-Request-Method': 'PUT' } });
    await t.request({ path: '/none' });
};
