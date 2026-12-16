/* What of node:http's requests, responses, sockets and server applications use and the layer has: the headers
 * of a request each value apart, the state of a response, the connection's addresses, timeouts, the count of
 * connections and the events of the server. */
import express from 'express';

const app = express();
app.get('/', (req, res) => {
    const accepts: string[] | undefined = req.headersDistinct.accept;
    res.json(req.headersDistinct.accept);
    const socket = req.socket;
    const local: string | undefined = socket.localAddress;
    const family: string | undefined = socket.localFamily;
    const read: number = socket.bytesRead;
    socket.pause();
    socket.resume();
    socket.setTimeout(5000, () => socket.destroy());
    const timeout: number | undefined = socket.timeout;
    res.on('prefinish', () => console.log('the response is all written'));
    res.on('finish', () => console.log('done', res.chunkedEncoding, res.shouldKeepAlive));
    res.on('timeout', () => res.end());
    res.shouldKeepAlive = false;
    res.send({ accepts, local, family, read, timeout });
});
app.post('/sum', (req, res) => {
    const distinct: string[] | undefined = req.trailersDistinct['x-sum'];
    const raw: string[] = req.rawTrailers;
    res.set('Trailer', 'X-Sum').write('some data');
    res.addTrailers({ 'X-Sum': req.trailers['x-sum'], 'X-List': distinct, 'X-Raw': raw.length });
    res.addTrailers([['X-Sum', '9']]);
    res.end();
});

const server = app.listen(0);
server.setTimeout(1000);
server.setTimeout(1000, (socket) => socket.destroy());
server.timeout = 30000;
server.keepAliveTimeout = 65000;
server.keepAliveTimeoutBuffer = 1000;
server.headersTimeout = 10000;
server.requestTimeout = 120000;
server.maxConnections = 100;
server.getConnections((err, count) => {
    if (err) throw err;
    console.log(count, 'connections open');
});
server.on('connection', (socket) => console.log(socket.remoteAddress, socket.remotePort));
server.on('request', (req, res) => console.log(req.method, req.url, res.statusCode));
server.on('checkExpectation', (req, res) => {
    res.writeHead(417);
    res.end();
});
server.on('timeout', (socket) => socket.destroy());
