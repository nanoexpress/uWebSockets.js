/* express-async-handler: async handlers whose rejections reach the error middleware, and next from inside */
const asyncHandler = require('express-async-handler');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    app.get('/ok', asyncHandler(async (req, res) => {
        await later();
        res.json({ ok: true });
    }));
    app.get('/reject', asyncHandler(async () => {
        await later();
        throw Object.assign(new Error('async failure'), { status: 409 });
    }));
    app.get('/next', asyncHandler(async (req, res, next) => next()));
    app.get('/next', (req, res) => res.send('reached by next'));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message }));
    await t.listen(app);
    for (const path of ['/ok', '/reject', '/next']) await t.request({ path });
};
