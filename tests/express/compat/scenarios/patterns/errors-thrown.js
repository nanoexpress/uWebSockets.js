/* Errors thrown, rejected and passed to next, with statuses and headers, through the default final handler */
const createError = require('http-errors');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'production');
    app.get('/sync', () => { throw new Error('sync boom'); });
    app.get('/async', async () => { throw new Error('async boom'); });
    app.get('/reject', () => Promise.reject(new Error('rejected')));
    app.get('/next', (req, res, next) => next(new Error('via next')));
    app.get('/status', () => { throw createError(418, 'short and stout', { headers: { 'X-Teapot': 'yes' } }); });
    app.get('/statusCode', () => { const err = new Error('gone'); err.statusCode = 410; throw err; });
    app.get('/bad-status', () => { const err = new Error('odd'); err.status = 99; throw err; });
    app.get('/string', () => { throw 'a string'; });
    app.get('/object', () => { throw { status: 401, message: 'plain object' }; });
    app.get('/undefined', (req, res, next) => next(undefined));
    app.get('/later', (req, res, next) => setTimeout(() => next(createError(503)), 5));
    await t.listen(app);
    for (const path of ['/sync', '/async', '/reject', '/next', '/status', '/statusCode', '/bad-status', '/string', '/object', '/undefined', '/later']) {
        await t.request({ path });
    }
};
