/* ws: many clients that connect, talk and leave at once, and messages to all of them */
const express = require('express');
const { WebSocketServer, urlOf, connect, bytes } = require('../../lib/upgrade');

const CLIENTS = 300;

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => ws.on('message', (data, binary) => ws.send(data, { binary })));

    const clients = Array.from({ length: CLIENTS }, (_, i) => connect(`${urlOf(t)}/${i}`));
    t.record('opened', (await Promise.all(clients.map((ws) => ws.opened))).filter((opened) => opened === true).length);
    t.record('clients', wss.clients.size);
    const echoes = await Promise.all(clients.map(async (ws, i) => {
        for (let n = 0; n < 10; n++) {
            ws.send(`${i}:${n}`);
            if ((await ws.next()) !== `${i}:${n}`) return false;
        }
        ws.send(bytes(i * 100), { binary: true });
        return (await ws.next()).length === i * 100;
    }));
    t.record('echoes', echoes.filter(Boolean).length);
    await t.request({ path: '/' });

    for (let n = 0; n < 20; n++) for (const ws of wss.clients) ws.send(`news ${n}`);
    const heard = await Promise.all(clients.map(async (ws) => {
        for (let n = 0; n < 20; n++) if ((await ws.next()) !== `news ${n}`) return false;
        return true;
    }));
    t.record('broadcasts', heard.filter(Boolean).length);

    clients.forEach((ws, i) => (i % 3 === 0 ? ws.terminate() : ws.close(i % 3 === 1 ? 1000 : 4000)));
    await Promise.all(clients.map((ws) => ws.closed));
    for (let i = 0; i < 100 && wss.clients.size; i++) await t.sleep(10);
    t.record('left', wss.clients.size);
    t.record('connections', await new Promise((resolve) => server.getConnections((err, count) => resolve(count))));
    await t.request({ path: '/' });
};
