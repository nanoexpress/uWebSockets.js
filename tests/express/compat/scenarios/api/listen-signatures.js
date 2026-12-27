/* app.listen in its signatures: what it returns, address(), the listening event and property */
const { EventEmitter } = require('events');
const express = require('express');

module.exports = async (t) => {
    const forms = {
        'port 0, callback': (app, cb) => app.listen(0, cb),
        'port, host, callback': (app, cb) => app.listen(0, '127.0.0.1', cb),
        'port, host, backlog, callback': (app, cb) => app.listen(0, '127.0.0.1', 511, cb),
        'options object': (app, cb) => app.listen({ port: 0, host: '127.0.0.1' }, cb),
        'string port': (app, cb) => app.listen('0', cb),
        'ipv6 host': (app, cb) => app.listen(0, '::1', cb),
        'no arguments': (app, cb) => { const server = app.listen(); server.once('listening', cb); return server; },
        'callback only': (app, cb) => app.listen(cb),
    };
    for (const [name, listen] of Object.entries(forms)) {
        const app = express();
        app.get('/', (req, res) => res.send(name));
        let server;
        await new Promise((resolve) => {
            server = listen(app, function () {
                t.record(`${name}: callback this is the server`, this === server);
                resolve();
            });
            t.record(`${name}: returned`, { isEmitter: server instanceof EventEmitter, listeningAtReturn: server.listening });
        });
        const address = server.address();
        t.record(`${name}: address`, { address: address.address, family: address.family, portIsNumber: typeof address.port === 'number' && address.port > 0, listening: server.listening });
        const r = await t.request({ port: address.port, address: address.family === 'IPv6' && address.address !== '::' ? '::1' : '127.0.0.1' });
        t.record(`${name}: served`, r.text);
        await new Promise((resolve) => server.close(resolve));
    }
};
