/* better-sse: a session pushing events, a channel broadcast, and the client going away */
const express = require('express');

module.exports = async (t) => {
    const { createSession, createChannel } = await import('better-sse');
    const channel = createChannel();
    const app = express();
    app.get('/sse', async (req, res) => {
        const session = await createSession(req, res, { retry: 500, keepAlive: null });
        session.on('disconnected', () => t.record('session disconnected'));
        channel.register(session);
        session.push({ hello: 'world' }, 'greeting', 'id-1');
        t.record('session ready', { isConnected: session.isConnected, lastId: session.lastId });
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/sse', headers: { Accept: 'text/event-stream', 'Last-Event-ID': 'id-0' } });
    await c.until('greeting');
    channel.broadcast('to everyone', 'broadcast');
    await c.until('to everyone');
    c.abort();
    await t.waitFor('session disconnected');
    t.record('channel sessions after disconnect', channel.sessionCount);
};
