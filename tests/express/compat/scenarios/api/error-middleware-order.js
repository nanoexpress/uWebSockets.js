/* Error middleware: skipped by normal flow, reached in order, passing errors on and recovering */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'test');
    app.use((err, req, res, next) => { t.record('error handler before routes ran', err.message); next(err); });
    app.get('/chain', (req, res, next) => next(new Error('first')));
    app.use((req, res, next) => { t.record('normal middleware after error, should be skipped'); next(); });
    app.use((err, req, res, next) => {
        t.record('handler 1', err.message);
        next(new Error(`${err.message} > replaced`));
    });
    app.use((err, req, res, next) => {
        t.record('handler 2', err.message);
        if (req.query.recover) return next();
        next(err);
    });
    app.use((req, res, next) => res.send('recovered'));
    app.use((err, req, res, next) => res.status(500).send(`final: ${err.message}`));
    await t.listen(app);
    await t.request({ path: '/chain' });
    await t.request({ path: '/chain?recover=1' });
};
