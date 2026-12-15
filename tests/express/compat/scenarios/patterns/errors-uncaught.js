/* Throws outside Express's reach: in a timer, in an event listener of req, in a stream callback */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/timer', (req, res) => {
        setTimeout(() => {
            res.send('answered');
            throw new Error('thrown in a timer');
        }, 5);
    });
    app.post('/listener', (req, res) => {
        req.on('data', () => { throw new Error('thrown in a data listener'); });
        req.on('end', () => res.send('end reached'));
    });
    app.get('/finish', (req, res) => {
        res.on('finish', () => { throw new Error('thrown in finish'); });
        res.send('finished');
    });
    await t.listen(app);
    await t.request({ path: '/timer' });
    await t.waitFor('uncaught exception');
    await t.request({ method: 'POST', path: '/listener', body: 'x', timeout: 1000 });
    await t.waitFor('uncaught exception', { count: 2 });
    await t.request({ path: '/finish' });
    await t.waitFor('uncaught exception', { count: 3 });
};
