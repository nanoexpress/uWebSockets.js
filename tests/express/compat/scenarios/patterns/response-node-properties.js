/* The properties of http.ServerResponse that applications and middleware read, at each stage */
const http = require('http');
const { Writable } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const props = (res) => ({
        statusCode: res.statusCode,
        statusMessage: res.statusMessage,
        headersSent: res.headersSent,
        writable: res.writable,
        writableEnded: res.writableEnded,
        writableFinished: res.writableFinished,
        finished: res.finished,
        destroyed: res.destroyed,
        sendDate: res.sendDate,
        chunkedEncoding: res.chunkedEncoding,
        shouldKeepAlive: res.shouldKeepAlive,
        useChunkedEncodingByDefault: res.useChunkedEncodingByDefault,
        strictContentLength: res.strictContentLength,
        headerType: typeof res._header,
        headerNames: res.getHeaderNames(),
        rawHeaderNames: res.getRawHeaderNames(),
        hasHeaderXA: res.hasHeader('x-a'),
        instanceOfServerResponse: res instanceof http.ServerResponse,
        instanceOfOutgoingMessage: res instanceof http.OutgoingMessage,
        instanceOfWritable: res instanceof Writable,
    });
    app.get('/', (req, res) => {
        t.record('fresh', props(res));
        res.setHeader('X-A', 'a');
        t.record('after setHeader', props(res));
        res.write('x');
        t.record('after write', props(res));
        res.end('y');
        t.record('after end', props(res));
        res.on('finish', () => t.record('on finish', props(res)));
        res.on('close', () => t.record('on close', props(res)));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/' });
    await c.response();
    await t.waitFor('on close');
};
