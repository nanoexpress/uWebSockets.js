/* lil-http-terminator: terminate() with an idle connection, one that sent nothing and a pending answer; terminate() when an answer outlives the timeout; what it keeps of connections that are gone */
const createHttpTerminator = require('lil-http-terminator');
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
    const logger = { warn: (message) => t.record('warning', message) };

    const graceful = createHttpTerminator({ server: await t.listen(app), gracefulTerminationTimeout: 1000, logger });
    for (let i = 0; i < 3; i++) await t.request({ path: '/' });
    await t.sleep(20);
    t.record('connections kept', graceful._sockets.size + graceful._secureSockets.size);
    const idle = t.connect();
    for (let i = 0; i < 2; i++) {
        idle.send({ path: '/' });
        await idle.response();
    }
    const silent = t.connect();
    await t.sleep(20);
    const busy = t.connect();
    busy.send({ path: '/slow' });
    await t.waitFor('slow started');
    graceful.terminate().then((result) => t.record('terminated', result));
    await idle.closed(500);
    await silent.closed(500);
    await busy.response();
    await busy.closed(500);
    await t.waitFor('terminated');

    const forced = createHttpTerminator({ server: await t.listen(app), gracefulTerminationTimeout: 200, logger });
    const stuck = t.connect();
    stuck.send({ path: '/never' });
    await t.waitFor('never started');
    forced.terminate().then((result) => t.record('terminated', result));
    await stuck.closed(1000);
    await t.waitFor('terminated', { count: 2 });
    await t.sleep(20);
    t.record('never', stuckAnswer);
};
