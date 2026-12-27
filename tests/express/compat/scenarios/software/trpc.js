/* @trpc/server's Express adapter: queries, mutations with and without a body parser before it, a batch, a streamed
 * batch, errors, response headers and cookies, a subscription over server-sent events that ends and one the client leaves */
const { initTRPC, TRPCError, tracked } = require('@trpc/server');
const { createExpressMiddleware } = require('@trpc/server/adapters/express');
const { z } = require('zod');
const cors = require('cors');
const express = require('express');

module.exports = async (t) => {
    const trpc = initTRPC.context().create({ isDev: false });
    const router = trpc.router({
        greet: trpc.procedure.input(z.string()).query(({ input, ctx }) => `hello ${input}, ${ctx.user}`),
        slow: trpc.procedure.query(async () => {
            await t.sleep(20);
            return 'slow answer';
        }),
        add: trpc.procedure.input(z.object({ name: z.string().min(2) })).mutation(({ input }) => ({ id: 1, ...input })),
        forbidden: trpc.procedure.query(() => {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'no' });
        }),
        ticks: trpc.procedure.input(z.number()).subscription(async function* ({ input, signal }) {
            signal.addEventListener('abort', () => t.record('subscription aborted', input));
            for (let i = 1; i <= input; i++) yield tracked(String(i), { tick: i });
            if (input > 2) await t.sleep(5000);
        }),
    });
    const app = express();
    app.use(cors({ origin: 'http://app.test', credentials: true }));
    const middleware = createExpressMiddleware({
        router,
        createContext: ({ req, res }) => {
            res.append('Set-Cookie', 'ctx=1; Path=/');
            return { user: req.get('x-user') || 'anonymous' };
        },
        responseMeta: ({ type }) => ({ headers: new Headers([['x-type', String(type)], ['set-cookie', 'meta=1; Path=/'], ['vary', 'x-user']]) }),
        onError: ({ error, path }) => t.record('onError', { code: error.code, path }),
        maxBodySize: 200,
    });
    app.use('/trpc', middleware);
    app.use('/parsed', express.json(), middleware);
    /* the body read by another middleware, which does not say so in req.body */
    app.use('/consumed', (req, res, next) => req.on('end', next).resume(), middleware);
    await t.listen(app);
    const json = { 'Content-Type': 'application/json' };
    const input = (value) => encodeURIComponent(JSON.stringify(value));
    await t.request({ path: `/trpc/greet?input=${input('Ada')}`, headers: { 'X-User': 'bob', Origin: 'http://app.test' } });
    await t.request({ method: 'POST', path: '/trpc/add', headers: json, body: '{"name":"book"}' });
    await t.request({ method: 'POST', path: '/parsed/add', headers: json, body: '{"name":"parsed"}' });
    await t.request({ method: 'POST', path: '/consumed/add', headers: json, body: '{"name":"read before"}' });
    await t.request({ method: 'POST', path: '/trpc/add', headers: json, body: '{"name":"x"}' });
    await t.request({ method: 'POST', path: '/trpc/add', headers: json, body: `{"name":"${'x'.repeat(300)}"}` });
    await t.request({ path: `/trpc/greet,slow,forbidden?batch=1&input=${input({ 0: 'batch' })}` });
    await t.request({ path: `/trpc/greet,slow?batch=1&input=${input({ 0: 'stream' })}`, headers: { 'trpc-accept': 'application/jsonl' } });
    await t.request({ path: '/trpc/none' });
    await t.request({ path: `/trpc/ticks?input=${input(2)}`, headers: { Accept: 'text/event-stream' } });
    const c = t.connect();
    c.send({ path: `/trpc/ticks?input=${input(3)}`, headers: { Accept: 'text/event-stream' } });
    await c.until('"tick":3');
    c.abort();
    await t.waitFor('subscription aborted');
};
