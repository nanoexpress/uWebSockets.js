/* morgan when the client leaves before the answer: what the line says */
const morgan = require('morgan');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(morgan(':method :url :status :res[content-length] - :response-time ms', { stream: { write: (line) => t.record('log', line) } }));
    let arrived;
    app.get('/slow', (req, res) => {
        setTimeout(() => res.send('late'), 60);
        arrived();
    });
    app.get('/half', (req, res) => {
        res.write('part');
        setTimeout(() => res.end('rest'), 60);
        arrived();
    });
    await t.listen(app);
    for (const path of ['/slow', '/half']) {
        const arrival = new Promise((resolve) => { arrived = resolve; });
        const c = t.connect();
        c.send({ path });
        await arrival;
        c.abort();
        await t.waitFor('log', { count: path === '/slow' ? 1 : 2, timeout: 1000 });
    }
};
