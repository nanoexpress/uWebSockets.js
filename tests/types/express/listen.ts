/* app.listen() in its forms, and what applications do with the server it returns. */
import express from 'express';

const app = express();
app.get('/', (_req, res) => res.send('hello'));

const server = app.listen(3000, () => console.log('listening on 3000'));
app.listen(3001, '127.0.0.1', () => console.log('listening on 127.0.0.1:3001'));
app.listen(3002, '0.0.0.0', 511, () => {});
app.listen(0);
app.listen('/tmp/app.sock', () => {});
app.listen({ fd: 3 });
app.listen({ port: 3003, host: '::', ipv6Only: true, backlog: 64, exclusive: true }, () => {});
app.listen({ port: 3004, reusePort: true });
app.listen({ path: '/tmp/all.sock', readableAll: true, writableAll: true });
app.listen((err?: Error) => {
    if (err) console.error('could not listen', err);
});

server.on('error', (err) => console.error('server error', err.message));
server.on('listening', () => {
    const address = server.address();
    if (address !== null && typeof address === 'object') console.log(`http://localhost:${address.port}`, address.family, address.address);
    else console.log('listening on', address);
});
server.once('close', () => console.log('closed'));

export function shutdown(): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
    });
}

export { server };
