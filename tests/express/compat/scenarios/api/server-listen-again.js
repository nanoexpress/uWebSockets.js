/* close() and listen() at once: the callback and the event of the close come all the same, and the server answers again */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    await t.request({ path: '/' });
    server.on('close', () => t.record('close event'));
    server.close((err) => t.record('close callback', err ?? null));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await t.waitFor('close callback');
    await t.sleep(50);
    t.record('listening', server.listening);
    await t.request({ path: '/', port: server.address().port });
};
