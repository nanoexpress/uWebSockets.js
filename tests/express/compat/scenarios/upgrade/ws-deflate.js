/* ws with permessage-deflate: agreed on, with and without a context kept between the messages, and asked for in vain */
const express = require('express');
const { WebSocketServer, urlOf, connect, bytes } = require('../../lib/upgrade');

module.exports = async (t) => {
    const server = await t.listen(express());
    const servers = {
        '/on': new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 0 } }),
        '/no-context': new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 10, serverNoContextTakeover: true, clientNoContextTakeover: true } }),
        '/off': new WebSocketServer({ noServer: true, perMessageDeflate: false }),
    };
    server.on('upgrade', (req, socket, head) => servers[req.url].handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, binary) => ws.send(data, { binary }));
    }));
    for (const path of Object.keys(servers)) {
        for (const perMessageDeflate of [true, false]) {
            const ws = connect(urlOf(t) + path, { perMessageDeflate });
            await ws.opened;
            const answers = [];
            for (const length of [0, 5, 1000, 1000, 300000, 3 << 20]) {
                ws.send(bytes(length), { binary: true });
                answers.push(await ws.next());
            }
            ws.send('{"json":true}'.repeat(5000));
            answers.push(await ws.next());
            t.record(`${path}, asked for: ${perMessageDeflate}`, { extensions: ws.extensions, answers });
            ws.close();
            await ws.closed;
        }
    }
};
