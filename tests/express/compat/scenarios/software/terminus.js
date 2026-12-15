/* @godaddy/terminus: health checks answered in front of the application, a failed one, the checks and the hooks of a shutdown */
const { createTerminus, HealthCheckError } = require('@godaddy/terminus');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('app'));
    const server = await t.listen(app);
    const failures = [];
    createTerminus(server, {
        healthChecks: {
            '/live': () => Promise.resolve(),
            '/ready': async ({ state }) => {
                if (failures.length > 0) throw new HealthCheckError('not ready', failures);
                return { database: 'up', shuttingDown: state.isShuttingDown };
            },
        },
        caseInsensitive: true,
        headers: { 'Cache-Control': 'no-store' },
        logger: (message, err) => t.record('logger', { message, err: err.message }),
        beforeShutdown: () => {
            t.record('before shutdown');
            return t.sleep(200);
        },
        onSignal: async () => t.record('on signal'),
        /* the process of the scenario stays */
        onShutdown: () => {
            t.record('on shutdown');
            return new Promise(() => {});
        },
    });
    for (const path of ['/', '/live', '/READY', '/ready?x=1', '/none']) await t.request({ path });
    failures.push({ message: 'database down' });
    await t.request({ path: '/ready' });
    const kept = t.connect();
    kept.send({ path: '/' });
    await kept.response();
    process.emit('SIGTERM', 'SIGTERM');
    kept.send({ path: '/live' });
    await kept.response();
    await t.request({ path: '/' });
    await t.waitFor('on shutdown');
    await kept.closed(1000);
};
