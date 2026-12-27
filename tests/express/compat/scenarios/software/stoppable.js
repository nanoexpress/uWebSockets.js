/* stoppable: what it keeps of connections that are gone; stop() with an idle connection and one waiting for its answer; stop() when an answer outlives the grace period */
const stoppable = require('stoppable');
const express = require('express');

module.exports = async (t) => {
    let stuckAnswer;
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    app.get('/slow', (req, res) => {
        t.record('slow started');
        setTimeout(() => res.send('slow'), 100);
    });
    app.get('/never', (req, res) => {
        t.record('never started');
        res.on('close', () => (stuckAnswer = { closed: true, finished: res.writableFinished }));
    });

    const graceful = stoppable(await t.listen(app), 1000);
    for (let i = 0; i < 3; i++) await t.request({ path: '/' });
    await t.sleep(20);
    t.record('connections kept', graceful._pendingSockets.size);
    const idle = t.connect();
    idle.send({ path: '/' });
    await idle.response();
    const busy = t.connect();
    busy.send({ path: '/slow' });
    await t.waitFor('slow started');
    graceful.stop((err, gracefully) => t.record('stopped', { err, gracefully }));
    await busy.response();
    await idle.closed(500);
    await busy.closed(500);
    await t.waitFor('stopped');

    const forced = stoppable(await t.listen(app), 200);
    const stuck = t.connect();
    stuck.send({ path: '/never' });
    await t.waitFor('never started');
    forced.stop((err, gracefully) => t.record('stopped', { err, gracefully }));
    await stuck.closed(1000);
    await t.waitFor('stopped', { count: 2 });
    await t.sleep(20);
    t.record('never', stuckAnswer);
};
