/* The properties of http.IncomingMessage that applications read, before and after the body */
const http = require('http');
const { Readable } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const props = (req) => ({
        method: req.method,
        url: req.url,
        httpVersion: req.httpVersion,
        complete: req.complete,
        aborted: req.aborted,
        readable: req.readable,
        readableEnded: req.readableEnded,
        readableFlowing: req.readableFlowing,
        destroyed: req.destroyed,
        upgrade: req.upgrade,
        statusCode: req.statusCode,
        statusMessage: req.statusMessage,
        trailers: req.trailers,
        rawTrailers: req.rawTrailers,
        headersIsObject: typeof req.headers === 'object',
        headersProto: Object.getPrototypeOf(req.headers) === null ? 'null' : 'object',
        instanceOfIncomingMessage: req instanceof http.IncomingMessage,
        instanceOfReadable: req instanceof Readable,
    });
    app.post('/', (req, res) => {
        t.record('before body', props(req));
        req.resume();
        req.on('end', () => {
            t.record('after body', props(req));
            res.end();
        });
    });
    app.get('/', (req, res) => {
        t.record('GET without body', props(req));
        res.end();
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/?q=1', body: 'body' });
    await t.request({ path: '/' });
};
