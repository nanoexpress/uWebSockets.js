/* ws: a client that reads slowly, which the server sees as bufferedAmount, and a server that does not read */
const express = require('express');
const { WebSocketServer, event, urlOf, connect, bytes } = require('../../lib/upgrade');

const COUNT = 400;
const MESSAGE = bytes(65536);

module.exports = async (t) => {
    const server = await t.listen(express());
    const wss = new WebSocketServer({ server, perMessageDeflate: false });

    {
        const given = event(wss, 'connection');
        const client = connect(urlOf(t));
        await client.opened;
        const [ws] = await given;
        client.pause();
        let sent = 0;
        for (let i = 0; i < COUNT; i++) ws.send(MESSAGE, () => sent++);
        await t.sleep(200);
        t.record('held back', { all: sent === COUNT, buffered: ws.bufferedAmount > 0 });
        client.resume();
        let same = 0;
        const expected = JSON.stringify(await client.next());
        for (let i = 1; i < COUNT; i++) same += JSON.stringify(await client.next()) === expected;
        t.record('all came', { same, sent, buffered: ws.bufferedAmount });
        ws.close(1000);
        t.record('closed', await client.closed);
    }
    {
        const given = event(wss, 'connection');
        const client = connect(urlOf(t), { perMessageDeflate: false });
        await client.opened;
        const [ws] = await given;
        let received = 0;
        ws.on('message', (data) => {
            received += data.length;
            if (received === COUNT * MESSAGE.length) ws.send('got it all');
        });
        ws.pause();
        for (let i = 0; i < COUNT; i++) client.send(MESSAGE);
        await t.sleep(200);
        t.record('the server does not read', { received, held: client.bufferedAmount > 0 });
        ws.send('a word in between');
        t.record('but writes', await client.next());
        ws.resume();
        t.record('and reads on', await client.next());
        client.close();
        await client.closed;
    }
};
