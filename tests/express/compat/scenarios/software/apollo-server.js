/* @apollo/server through @as-integrations/express5: queries and mutations, GET and its CSRF guard, a batch,
 * errors, headers and cookies of a resolver, the landing page */
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@as-integrations/express5');
const cors = require('cors');
const { GraphQLError } = require('graphql');
const express = require('express');

module.exports = async (t) => {
    const books = [{ title: 'The Awakening', author: 'Kate Chopin' }];
    const server = new ApolloServer({
        typeDefs: `type Book { title: String, author: String }
            type Query { books: [Book], me: String, secret: String }
            type Mutation { addBook(title: String!, author: String): Book }`,
        resolvers: {
            Query: {
                books: () => books,
                me: (_, args, { token, res }) => {
                    res.cookie('seen', token || 'nobody', { httpOnly: true });
                    return token;
                },
                secret: () => {
                    throw new GraphQLError('not yours', { extensions: { code: 'FORBIDDEN', http: { status: 403, headers: new Map([['x-reason', 'forbidden']]) } } });
                },
            },
            Mutation: { addBook: (_, book) => books[books.push(book) - 1] },
        },
        allowBatchedHttpRequests: true,
        includeStacktraceInErrorResponses: false,
        plugins: [{
            async requestDidStart() {
                return { async willSendResponse({ response }) { response.http.headers.set('x-operations', 'one'); } };
            },
        }],
    });
    await server.start();
    const app = express();
    /* without a body parser it says what is missing */
    app.use('/unparsed', expressMiddleware(server));
    app.use('/graphql', cors(), express.json({ limit: '1kb' }), expressMiddleware(server, { context: async ({ req, res }) => ({ token: req.headers.token, res }) }));
    await t.listen(app);
    const post = (body, headers) => t.request({ method: 'POST', path: '/graphql', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    await post({ query: '{ books { title author } }' });
    await post({ query: 'mutation Add($title: String!) { addBook(title: $title) { title author } }', variables: { title: 'City of Glass' } });
    await post({ query: '{ me }' }, { token: 'ada', Origin: 'http://app.test' });
    await post([{ query: '{ me }' }, { query: '{ books { title } }' }]);
    await post({ query: '{ secret }' });
    await post({ query: '{ nothing }' });
    await post({});
    await post('{"query": ');
    await post({ query: `{ books { title } } #${'x'.repeat(1200)}` });
    await t.request({ path: `/graphql?query=${encodeURIComponent('{ books { title } }')}` });
    await t.request({ path: `/graphql?query=${encodeURIComponent('{ books { title } }')}`, headers: { 'Apollo-Require-Preflight': 'true' } });
    await t.request({ path: `/graphql?query=${encodeURIComponent('mutation { addBook(title: "x") { title } }')}`, headers: { 'Apollo-Require-Preflight': 'true' } });
    await t.request({ path: '/graphql', headers: { Accept: 'text/html' } });
    await t.request({ method: 'POST', path: '/unparsed', headers: { 'Content-Type': 'application/json' }, body: '{"query":"{ books { title } }"}' });
    await t.request({ method: 'OPTIONS', path: '/graphql', headers: { Origin: 'http://app.test', 'Access-Control-Request-Method': 'POST' } });
    await t.request({ method: 'PUT', path: '/graphql', headers: { 'Content-Type': 'application/json' }, body: '{"query":"{ books { title } }"}' });
    await server.stop();
};
