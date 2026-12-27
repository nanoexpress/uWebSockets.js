/* Apollo Server's drain plugin on the server of app.listen(): stop() with an idle connection and an operation that runs; stop() when one outlives the grace period */
const { ApolloServer } = require('@apollo/server');
const { ApolloServerPluginDrainHttpServer } = require('@apollo/server/plugin/drainHttpServer');
const { expressMiddleware } = require('@as-integrations/express5');
const express = require('express');

module.exports = async (t) => {
    const start = async (stopGracePeriodMillis) => {
        const app = express();
        const httpServer = await t.listen(app);
        const apollo = new ApolloServer({
            typeDefs: 'type Query { quick: String! slow: String! never: String! }',
            resolvers: {
                Query: {
                    quick: () => 'quick',
                    slow: async () => {
                        t.record('slow started');
                        await t.sleep(100);
                        return 'slow';
                    },
                    never: () => {
                        t.record('never started');
                        return new Promise(() => {});
                    },
                },
            },
            plugins: [
                ApolloServerPluginDrainHttpServer({ httpServer, stopGracePeriodMillis }),
                { serverWillStart: async () => ({ serverWillStop: async () => t.record('drained', { listening: httpServer.listening }) }) },
            ],
            stopOnTerminationSignals: false,
        });
        await apollo.start();
        app.use('/graphql', express.json(), expressMiddleware(apollo));
        return apollo;
    };
    const ask = (connection, field) => connection.send({ method: 'POST', path: '/graphql', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: `{ ${field} }` }) });

    const graceful = await start(1000);
    const idle = t.connect();
    ask(idle, 'quick');
    await idle.response();
    const busy = t.connect();
    ask(busy, 'slow');
    await t.waitFor('slow started');
    const stopping = graceful.stop();
    await busy.response();
    await busy.closed(500);
    await idle.closed(500);
    await stopping;

    const forced = await start(200);
    const stuck = t.connect();
    ask(stuck, 'never');
    await t.waitFor('never started');
    const forcing = forced.stop();
    await stuck.closed(1000);
    await forcing;
};
