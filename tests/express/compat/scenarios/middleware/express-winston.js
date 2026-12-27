/* express-winston: request logs with metadata and the response body, and the error logger */
const { Writable } = require('stream');
const winston = require('winston');
const expressWinston = require('express-winston');
const express = require('express');

module.exports = async (t) => {
    const sink = new Writable({
        write(chunk, encoding, callback) {
            t.record('log', JSON.parse(chunk.toString()));
            callback();
        },
    });
    const transports = [new winston.transports.Stream({ stream: sink })];
    const app = express();
    app.use(expressWinston.logger({
        transports,
        format: winston.format.json(),
        requestWhitelist: ['url', 'method', 'httpVersion', 'originalUrl', 'query'],
        responseWhitelist: ['statusCode', 'body'],
        statusLevels: true,
    }));
    app.use(express.json());
    app.get('/ok', (req, res) => res.json({ fine: true }));
    app.post('/echo', (req, res) => res.status(201).json(req.body));
    app.get('/fail', () => {
        throw new Error('winston boom');
    });
    /* the default metadata of an error holds the process (memory, argv, the executable) and the system load */
    app.use(expressWinston.errorLogger({ transports, format: winston.format.json(), exceptionToMeta: (err) => ({ message: err.message }) }));
    await t.listen(app);
    await t.request({ path: '/ok?x=1' });
    await t.waitFor('log');
    await t.request({ method: 'POST', path: '/echo', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    await t.waitFor('log', { count: 2 });
    await t.request({ path: '/fail' });
    await t.waitFor('log', { count: 4 });
};
