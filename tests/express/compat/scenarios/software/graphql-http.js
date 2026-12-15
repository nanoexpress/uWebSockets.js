/* graphql-http's Express handler, which writes with res.writeHead(status, text, headers).end(body): POST, GET,
 * a body it reads itself, a resolver that sets a header, validation, the wrong method and media type */
const { buildSchema } = require('graphql');
const { createHandler } = require('graphql-http/lib/use/express');
const express = require('express');

module.exports = async (t) => {
    const schema = buildSchema('type Query { hello(name: String): String, boom: String } type Mutation { login: Boolean }');
    const rootValue = {
        hello: ({ name }) => `hello ${name || 'world'}`,
        boom: () => {
            throw new Error('resolver failed');
        },
        login: (args, { res }) => {
            res.setHeader('Set-Cookie', 'session=1; Path=/');
            return true;
        },
    };
    const app = express();
    const handler = createHandler({ schema, rootValue, context: (req) => ({ res: req.context.res }) });
    app.all('/graphql', handler);
    app.all('/parsed', express.json(), handler);
    app.all('/secured', createHandler({ schema, rootValue, onSubscribe: (req) => (req.raw.get('authorization') ? undefined : [null, { status: 401, statusText: 'Unauthorized', headers: { 'WWW-Authenticate': 'Bearer' } }]) }));
    await t.listen(app);
    const json = { 'Content-Type': 'application/json', Accept: 'application/graphql-response+json' };
    const post = (path, body, headers = json) => t.request({ method: 'POST', path, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    await post('/graphql', { query: 'query Hi($n: String) { hello(name: $n) }', variables: { n: 'Ada' } });
    await post('/parsed', { query: '{ hello }' });
    await post('/graphql', { query: 'mutation { login }' });
    await post('/graphql', { query: '{ boom hello }' });
    await post('/graphql', { query: '{ missing }' });
    await post('/graphql', { query: '{ missing }' }, { 'Content-Type': 'application/json', Accept: 'application/json' });
    await post('/graphql', '{"query":');
    await post('/graphql', 'query=1', { 'Content-Type': 'text/plain' });
    await t.request({ path: `/graphql?query=${encodeURIComponent('{ hello(name: "GET") }')}`, headers: { Accept: 'application/json' } });
    await t.request({ path: `/graphql?query=${encodeURIComponent('mutation { login }')}`, headers: { Accept: 'application/json' } });
    await t.request({ method: 'DELETE', path: '/graphql' });
    await post('/secured', { query: '{ hello }' });
    await t.request({ method: 'POST', path: '/graphql', headers: json, chunked: true, body: ['{"query":"{ he', { delay: 5 }, 'llo }"}'] });
};
