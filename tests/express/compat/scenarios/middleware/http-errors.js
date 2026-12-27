/* http-errors thrown and passed on: status, expose, headers and properties reaching an error handler */
const createError = require('http-errors');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/404', () => { throw createError(404); });
    app.get('/401', () => { throw createError(401, 'Please login', { headers: { 'WWW-Authenticate': 'Basic' } }); });
    app.get('/500', () => { throw createError(500, 'internal detail'); });
    app.get('/class', () => { throw new createError.Conflict('already there'); });
    app.get('/wrap', () => { throw createError(502, new Error('wrapped cause')); });
    app.use((err, req, res, next) => {
        if (err.headers) res.set(err.headers);
        res.status(err.status).json({ name: err.name, message: err.expose ? err.message : 'hidden', status: err.status, statusCode: err.statusCode, expose: err.expose, isHttpError: createError.isHttpError(err) });
    });
    await t.listen(app);
    for (const path of ['/404', '/401', '/500', '/class', '/wrap']) await t.request({ path });
};
