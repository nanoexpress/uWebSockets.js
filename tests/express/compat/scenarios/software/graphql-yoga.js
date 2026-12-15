/* graphql-yoga mounted on an Express app: fetch-style handling of the requests (@whatwg-node/server) behind a body
 * parser and without, GraphiQL, CORS, a subscription over server-sent events that the client leaves */
const { createSchema, createYoga } = require('graphql-yoga');
const express = require('express');

module.exports = async (t) => {
    const yoga = createYoga({
        schema: createSchema({
            typeDefs: 'type Query { hello: String, agent: String } type Mutation { shout(text: String!): String } type Subscription { countdown(from: Int!): Int }',
            resolvers: {
                Query: { hello: () => 'world', agent: (_, args, { req, request }) => `${req.get('user-agent')} ${request.headers.get('user-agent')} ${request.url.replace(/:\d+/, '')}` },
                Mutation: { shout: (_, { text }) => text.toUpperCase() },
                Subscription: {
                    countdown: {
                        async* subscribe(_, { from }, { request }) {
                            request.signal.addEventListener('abort', () => t.record('subscription signal aborted'));
                            try {
                                for (let i = from; i >= 0; i--) {
                                    yield { countdown: i };
                                    await t.sleep(i === 0 && from > 2 ? 5000 : 5);
                                }
                            } finally {
                                t.record('subscription done', from);
                            }
                        },
                    },
                },
            },
        }),
        logging: false,
        graphiql: { title: 'compat' },
        maskedErrors: false,
    });
    const app = express();
    app.use('/parsed', express.json());
    app.use('/parsed', createYoga({ logging: false, graphqlEndpoint: '/parsed', schema: createSchema({ typeDefs: 'type Query { hello: String }', resolvers: { Query: { hello: () => 'parsed' } } }) }));
    app.use(yoga.graphqlEndpoint, yoga);
    app.use((req, res) => res.status(404).send('not graphql'));
    await t.listen(app);
    const post = (path, query, headers) => t.request({ method: 'POST', path, headers: { 'Content-Type': 'application/json', 'User-Agent': 'compat', ...headers }, body: JSON.stringify({ query }) });
    await post('/graphql', '{ hello agent }');
    await post('/parsed', '{ hello }');
    await post('/graphql', 'mutation { shout(text: "quiet") }', { Origin: 'http://app.test' });
    await post('/graphql', '{ nope }');
    await t.request({ path: `/graphql?query=${encodeURIComponent('{ hello }')}`, headers: { Accept: 'application/graphql-response+json' } });
    await t.request({ path: '/graphql', headers: { Accept: 'text/html' } });
    await t.request({ method: 'OPTIONS', path: '/graphql', headers: { Origin: 'http://app.test', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    await t.request({ path: '/other' });
    await t.request({ path: `/graphql?query=${encodeURIComponent('subscription { countdown(from: 2) }')}`, headers: { Accept: 'text/event-stream' } });
    const c = t.connect();
    c.send({ path: `/graphql?query=${encodeURIComponent('subscription { countdown(from: 3) }')}`, headers: { Accept: 'text/event-stream' } });
    await c.until('"countdown":0');
    c.abort();
    await t.waitFor('subscription signal aborted');
};
