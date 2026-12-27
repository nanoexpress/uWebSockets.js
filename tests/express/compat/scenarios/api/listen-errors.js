/* Listening on a port in use: the error to the callback and the error event; invalid ports */
const express = require('express');

module.exports = async (t) => {
    const first = express();
    const server = await t.listen(first, 0, '127.0.0.1');
    const port = server.address().port;
    const second = express();
    await new Promise((resolve) => {
        const other = second.listen(port, '127.0.0.1', (err) => {
            t.record('callback argument', err ? { code: err.code, syscall: err.syscall, port: err.port, address: err.address } : 'no error');
            resolve();
        });
        other.on('error', (err) => t.record('error event', err.code));
    });
    for (const bad of [-1, 70000, 1.5]) {
        try {
            const s = express().listen(bad);
            s.on('error', (err) => t.record(`port ${bad}: error event`, err.code));
            s.close();
            t.record(`port ${bad}: no throw`);
        } catch (err) {
            t.record(`port ${bad}: threw`, { code: err.code, name: err.name });
        }
    }
};
