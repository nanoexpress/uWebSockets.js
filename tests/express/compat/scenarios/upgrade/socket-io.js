/* socket.io on the server of app.listen(), new Server(server): polling first and the upgrade to WebSocket, each transport
 * alone, events both ways with acknowledgements and binary data, rooms, broadcasts, namespaces, and the application's routes
 * beside it */
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const { event } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const io = new Server(server);
    /* what the server saw of each client, by the name it came with */
    const seen = {};
    io.on('connection', (socket) => {
        const { name } = socket.handshake.auth;
        const log = seen[name] = [['connected over', socket.conn.transport.name, socket.handshake.address, socket.handshake.headers['x-test'] ?? null, socket.handshake.secure]];
        socket.conn.on('upgrade', (transport) => log.push(['upgraded to', transport.name]));
        socket.on('disconnect', (reason) => log.push(['disconnected', reason]));
        socket.on('add', (a, b, answer) => answer(a + b));
        socket.on('bytes', (data, answer) => answer(Buffer.from(data).reverse()));
        socket.on('join', (room, answer) => {
            socket.join(room);
            answer();
        });
        socket.on('say', (room, text) => socket.to(room).emit('said', name, text));
        socket.on('everyone', (text) => io.emit('news', text));
        socket.on('leave me', () => socket.disconnect(true));
    });
    io.of('/admin').use((socket, next) => next(socket.handshake.auth.password === 'secret' ? undefined : new Error('who are you?')));
    io.of('/admin').on('connection', (socket) => socket.on('who', (answer) => answer(socket.nsp.name)));

    const url = `${t.tls ? 'https' : 'http'}://127.0.0.1:${t.port}`;
    const open = async (name, transports, path = '', auth = {}) => {
        const socket = connect(url + path, { transports, auth: { name, ...auth }, forceNew: true, reconnection: false, rejectUnauthorized: false, extraHeaders: { 'X-Test': name } });
        const error = await Promise.race([event(socket, 'connect').then(() => null), event(socket, 'connect_error')]);
        return error === null ? socket : error[0].message;
    };
    const both = await open('both', ['polling', 'websocket']);
    if (both.io.engine.transport.name !== 'websocket') await event(both.io.engine, 'upgrade');
    const polling = await open('polling', ['polling']);
    const websocket = await open('websocket', ['websocket']);
    const clients = { both, polling, websocket };
    t.record('transports', Object.values(clients).map((socket) => socket.io.engine.transport.name));

    for (const [name, socket] of Object.entries(clients)) {
        const data = Buffer.alloc(300000, name);
        const answer = await socket.emitWithAck('bytes', data);
        t.record(`${name}: answers`, { sum: await socket.emitWithAck('add', 2, 3), bytes: Buffer.from(answer).equals(Buffer.from(data).reverse()) });
        await socket.emitWithAck('join', 'room');
    }
    const heard = [event(polling, 'said'), event(websocket, 'said')];
    both.emit('say', 'room', 'hello');
    t.record('in the room', await Promise.all(heard));
    const news = Object.values(clients).map((socket) => event(socket, 'news'));
    polling.emit('everyone', 'it works');
    t.record('broadcast', await Promise.all(news));
    const order = [];
    both.on('said', (name, text) => order.push(text));
    for (let i = 0; i < 500; i++) websocket.emit('say', 'room', i);
    await websocket.emitWithAck('add', 1, 1);
    await both.emitWithAck('add', 1, 1);
    t.record('500 in order', order.length === 500 && order.every((text, i) => text === i));
    t.record('not let in', await open('eve', ['websocket'], '/admin', { password: 'guess' }));
    const admin = await open('ann', ['websocket'], '/admin', { password: 'secret' });
    t.record('let in', await admin.emitWithAck('who'));
    await t.request({ path: '/' });
    await t.request({ path: '/socket.io/?EIO=4&transport=nothing' });
    await t.request({ path: '/nothing' });

    /* from the server, from the client, by a client that vanishes */
    const left = [event(both, 'disconnect'), event(websocket, 'disconnect')];
    both.emit('leave me');
    websocket.emit('leave me');
    t.record('sent away', (await Promise.all(left)).map(([reason]) => reason));
    polling.disconnect();
    admin.disconnect();
    const vanishing = await open('vanishing', ['websocket']);
    vanishing.io.engine.transport.ws._socket.destroy();
    for (let i = 0; i < 100 && io.engine.clientsCount; i++) await t.sleep(10);
    t.record('the server saw', seen);

    const closed = event(server, 'close');
    await new Promise((resolve) => io.close(resolve));
    await closed;
    t.record('closed', server.listening);
};
