/* http-terminator: terminate() with an idle connection and a pending answer; terminate() when an answer outlives the timeout */
const { createHttpTerminator } = require('http-terminator');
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

    const graceful = createHttpTerminator({ server: await t.listen(app), gracefulTerminationTimeout: 1000 });
    const idle = t.connect();
    idle.send({ path: '/' });
    await idle.response();
    const busy = t.connect();
    busy.send({ path: '/slow' });
    await t.waitFor('slow started');
    graceful.terminate().then(() => t.record('terminated'));
    await busy.response();
    await busy.closed(500);
    await idle.closed(500);
    await t.waitFor('terminated');

    const forced = createHttpTerminator({ server: await t.listen(app), gracefulTerminationTimeout: 200 });
    const stuck = t.connect();
    stuck.send({ path: '/never' });
    await t.waitFor('never started');
    forced.terminate().then(() => t.record('terminated'));
    await stuck.closed(1000);
    await t.waitFor('terminated', { count: 2, timeout: 500 });
    await t.sleep(20);
    t.record('never', stuckAnswer);
};
