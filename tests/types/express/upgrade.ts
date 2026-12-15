/* The 'upgrade' event of the server app.listen() returns: a protocol of the application's own. */
import express from 'express';

const server = express().listen(3000);

server.on('upgrade', (req, socket, head) => {
    if (req.headers.upgrade !== 'echo' || req.url !== '/chat') {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        return;
    }
    socket.on('error', (err: Error) => console.error(err.message));
    if (!socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n')) {
        socket.once('drain', () => console.log('sent'));
    }
    if (head.length !== 0) socket.unshift(head);
    socket.pipe(socket);
});
server.once('upgrade', (req) => console.log('the first upgrade', req.method));
