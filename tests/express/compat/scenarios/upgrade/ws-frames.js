/* ws: fragmented messages, pings, close codes from either side, and clients that break the protocol or vanish */
const express = require('express');
const { WebSocketServer, event, urlOf, connect, bytes } = require('../../lib/upgrade');

const HANDSHAKE = 'GET / HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
    + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

module.exports = async (t) => {
    const server = await t.listen(express());
    const wss = new WebSocketServer({ server, maxPayload: 100000 });
    /* what each connection saw, by its path; complete with its code and reason */
    const logs = {};
    wss.on('connection', (ws, req) => {
        const log = logs[req.url] = [];
        ws.on('message', (data, binary) => {
            log.push(['message', data.length, binary]);
            if (String(data) === 'close me') ws.close(4002, 'as you wish');
            else if (String(data) === 'close me without a code') ws.close();
            else if (String(data) === 'terminate me') ws.terminate();
            else ws.send(data, { binary });
        });
        ws.on('ping', (data) => log.push(['ping', String(data)]));
        ws.on('pong', (data) => log.push(['pong', String(data)]));
        ws.on('error', (err) => log.push(['error', err.code, err.message]));
        ws.on('close', (code, reason) => log.push([code, String(reason)]));
        if (req.url === '/pinged') ws.ping('from the server');
    });
    const url = urlOf(t);
    const pong = async (ws) => String((await event(ws, 'pong'))[0]);

    const fragments = connect(`${url}/fragments`);
    await fragments.opened;
    fragments.send('one ', { fin: false });
    fragments.send('two ', { fin: false });
    fragments.ping('between');
    fragments.send('three', { fin: true });
    t.record('in one', [await pong(fragments), await fragments.next()]);
    for (let i = 0; i < 50; i++) fragments.send(bytes(1000), { fin: i === 49, binary: true });
    t.record('of 50', await fragments.next());
    fragments.close();
    t.record('no code', await fragments.closed);

    const pinged = connect(`${url}/pinged`);
    t.record('pinged', String((await event(pinged, 'ping'))[0]));
    await t.sleep(20);
    pinged.close(1001, 'going away');
    t.record('a code and a reason', await pinged.closed);

    for (const text of ['close me', 'close me without a code', 'terminate me']) {
        const ws = connect(`${url}/${text.replaceAll(' ', '-')}`);
        await ws.opened;
        ws.send(text);
        t.record(text, await ws.closed);
    }

    const large = connect(`${url}/too-large`);
    await large.opened;
    large.send(bytes(100001));
    t.record('too large', await large.closed);

    /* by hand: a frame without a mask, an opcode there is not, text that is not UTF-8, garbage, half a frame and gone */
    const raw = async (path, data, { gone = false } = {}) => {
        const c = t.connect();
        c.write(HANDSHAKE.replace('GET /', `GET ${path}`));
        await c.until('\r\n\r\n');
        c.write(data);
        if (gone) {
            await t.sleep(30);
            c.abort();
        } else {
            await c.closed();
            t.record(`answer to ${path}`, c.received.subarray(c.received.indexOf('\r\n\r\n') + 4));
        }
    };
    await raw('/unmasked', Buffer.from([0x81, 0x02, 0x68, 0x69]));
    await raw('/opcode', Buffer.from([0x83, 0x80, 1, 2, 3, 4]));
    await raw('/not-utf-8', Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]));
    await raw('/garbage', bytes(300));
    await raw('/half-a-frame', Buffer.from([0x82, 0xfe, 0x10, 0x00, 1, 2, 3, 4, 5, 6]), { gone: true });
    await raw('/no-frame', '', { gone: true });

    /* and the server goes on */
    const last = connect(`${url}/last`);
    await last.opened;
    last.send('still here');
    t.record('last', await last.next());
    last.close();
    await last.closed;
    for (let i = 0; i < 100 && wss.clients.size; i++) await t.sleep(10);
    t.record('the server saw', logs);
};
