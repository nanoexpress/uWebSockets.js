/* What code that checks for Node's http classes sees: instanceof, and Node's own methods called on req and res */
const http = require('http');
const { Readable, Writable, Stream } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        t.record('instanceof', {
            incomingMessage: req instanceof http.IncomingMessage,
            serverResponse: res instanceof http.ServerResponse,
            outgoingMessage: res instanceof http.OutgoingMessage,
            readable: req instanceof Readable,
            writable: res instanceof Writable,
            stream: res instanceof Stream,
        });
        const attempt = (label, fn) => {
            try {
                t.record(label, fn());
            } catch (err) {
                t.record(label, { threw: err.message });
            }
        };
        attempt('OutgoingMessage setHeader', () => {
            http.OutgoingMessage.prototype.setHeader.call(res, 'X-Via-Prototype', '1');
            return res.getHeader('x-via-prototype');
        });
        attempt('OutgoingMessage getHeader', () => http.OutgoingMessage.prototype.getHeader.call(res, 'x-powered-by'));
        res.send('checked');
    });
    await t.listen(app);
    await t.request({ path: '/' });
};
