/* faye-websocket in an 'upgrade' listener, and its EventSource in a 'request' listener */
const express = require('express');
const WebSocket = require('faye-websocket');
const { urlOf, connect, bytes } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket, head) => {
        if (!WebSocket.isWebSocket(req)) {
            socket.destroy();
            return;
        }
        const ws = new WebSocket(req, socket, head, ['chat'], { ping: 60 });
        t.record('server side', { protocol: ws.protocol, url: ws.url.replace(String(t.port), '<port>'), version: ws.version });
        ws.on('message', (event) => ws.send(event.data));
        ws.on('close', (event) => t.record('closed', [event.code, event.reason]));
    });
    const url = urlOf(t);
    const ws = connect(`${url}/socket`, { protocols: ['chat'] });
    t.record('opened', [await ws.opened, ws.protocol]);
    for (const length of [0, 100, 70000, 1 << 20]) {
        ws.send(bytes(length), { binary: true });
        t.record(`echo of ${length}`, await ws.next());
    }
    ws.send('ž');
    t.record('text', await ws.next());
    ws.close(4005, 'enough');
    t.record('client closed', await ws.closed);
    await t.waitFor('closed');

    const gone = connect(`${url}/gone`, { protocols: ['chat'] });
    await gone.opened;
    gone.terminate();
    await t.waitFor('closed', { count: 2 });
    await t.request({ path: '/', headers: { Connection: 'Upgrade', Upgrade: 'other' } });
    await t.request({ path: '/' });
};
