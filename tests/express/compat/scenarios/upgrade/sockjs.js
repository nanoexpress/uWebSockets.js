/* sockjs on the server of app.listen(): it takes the 'request' and 'upgrade' listeners and hands on what is not its own */
const express = require('express');
const sockjs = require('sockjs');
const { urlOf, connect } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const echo = sockjs.createServer({ log: () => {} });
    echo.on('connection', (connection) => {
        t.record('connection', { protocol: connection.protocol, address: connection.remoteAddress, pathname: connection.pathname });
        connection.on('data', (message) => connection.write(`echo ${message}`));
        connection.on('close', () => t.record('close'));
    });
    echo.installHandlers(server, { prefix: '/echo' });
    const url = urlOf(t);

    const framed = connect(`${url}/echo/000/session1/websocket`);
    t.record('open frame', await framed.next());
    framed.send(JSON.stringify(['one', 'two']));
    t.record('messages', [await framed.next(), await framed.next()]);
    framed.close();
    await t.waitFor('close');
    const raw = connect(`${url}/echo/websocket`);
    await raw.opened;
    raw.send('raw');
    t.record('raw', await raw.next());
    raw.close();
    await t.waitFor('close', { count: 2 });

    /* its HTTP transports, and the application */
    await t.request({ method: 'POST', path: '/echo/000/session2/xhr' });
    await t.request({ method: 'POST', path: '/echo/000/session2/xhr_send', headers: { 'Content-Type': 'text/plain' }, body: '["over HTTP"]' });
    await t.request({ method: 'POST', path: '/echo/000/session2/xhr' });
    await t.request({ path: '/echo' });
    await t.request({ path: '/' });
    await t.request({ path: '/nothing' });
};
