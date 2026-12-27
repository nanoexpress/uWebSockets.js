/* The order of the events of req and res over a request with a body */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        const order = [];
        for (const event of ['data', 'end', 'close', 'pause', 'resume']) req.on(event, () => order.push(`req ${event}`));
        for (const event of ['prefinish', 'finish', 'close', 'drain']) res.on(event, () => order.push(`res ${event}`));
        req.on('end', () => {
            order.push('handler ends');
            res.end('done');
            order.push('res.end returned');
        });
        res.on('close', () => setTimeout(() => t.record('order', order), 5));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/', body: ['one', { delay: 10 }, 'two'] });
    await c.response();
    await t.waitFor('order');
};
