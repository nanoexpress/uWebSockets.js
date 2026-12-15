/* @apollo/server answering with @defer: a multipart/mixed body written part by part */
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@as-integrations/express5');
const express = require('express');

module.exports = async (t) => {
    const server = new ApolloServer({
        typeDefs: `directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
            type Query { fast: String, slow: Slow }
            type Slow { value: String }`,
        resolvers: {
            Query: { fast: () => 'at once', slow: () => ({}) },
            Slow: { value: () => new Promise((resolve) => setTimeout(resolve, 30, 'later')) },
        },
        includeStacktraceInErrorResponses: false,
    });
    await server.start();
    const app = express();
    app.use(express.json(), (req, res, next) => {
        res.on('finish', () => t.record('finish', { chunked: res.chunkedEncoding, status: res.statusCode }));
        next();
    }, expressMiddleware(server));
    await t.listen(app);
    const query = JSON.stringify({ query: 'query { fast ... @defer(label: "late") { slow { value } } }' });
    for (const accept of ['multipart/mixed; deferSpec=20220824, application/json', 'multipart/mixed; incrementalSpec=v0.2, application/json', 'application/json']) {
        await t.request({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: accept }, body: query });
    }
    await t.waitFor('finish', { count: 3 });
    await server.stop();
};
