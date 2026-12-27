/* Every form of res.writeHead, and what getHeader and statusMessage say afterwards */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const forms = {
        code: (res) => res.writeHead(201),
        reason: (res) => res.writeHead(202, 'Fine Thanks'),
        object: (res) => res.writeHead(203, { 'X-A': 'a', 'Content-Type': 'text/plain' }),
        reasonObject: (res) => res.writeHead(200, 'Okay', { 'X-B': ['b1', 'b2'] }),
        array: (res) => res.writeHead(200, ['X-C', 'c1', 'X-C', 'c2', 'Content-Type', 'text/x-array']),
        stringCode: (res) => res.writeHead('206'),
        statusMessage: (res) => { res.statusMessage = 'Custom Message'; res.writeHead(200); },
        chained: (res) => res.writeHead(200).end('chained'),
        merge: (res) => { res.setHeader('X-Set', 'before'); res.setHeader('X-Over', 'set'); res.writeHead(200, { 'X-Over': 'head' }); },
        numberValue: (res) => res.writeHead(200, { 'X-Num': 42, 'Content-Length': 2 }),
        invalidCode: (res) => res.writeHead(99),
        bigCode: (res) => res.writeHead(1000),
        badReason: (res) => res.writeHead(200, 'bad\nreason'),
        oddArray: (res) => res.writeHead(200, ['X-Odd']),
    };
    app.get('/:form', (req, res) => {
        try {
            forms[req.params.form](res);
            t.record(req.params.form, { statusCode: res.statusCode, statusMessage: res.statusMessage, headersSent: res.headersSent, headers: res.getHeaders() });
            if (!res.writableEnded) res.end(req.params.form === 'numberValue' ? 'ok' : undefined);
        } catch (err) {
            t.record(`${req.params.form} threw`, { code: err.code, name: err.name, headersSent: res.headersSent });
            if (!res.headersSent) res.status(500).end();
        }
    });
    await t.listen(app);
    for (const form of Object.keys(forms)) await t.request({ path: `/${form}` });
};
