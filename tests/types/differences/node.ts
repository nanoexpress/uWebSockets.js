/* What @types/express takes from node:http and this package's server, requests and responses do not have:
 * each line marked "differs" compiles with @types/express and is an error with this package's declarations,
 * and no other line is. */
import request from 'supertest';
import express from 'express';

const app = express();
app.get('/', (req, res) => {
    res.writeEarlyHints({ link: '</style.css>; rel=preload; as=style' }); // differs: uWS sends no 103 Early Hints
    req.socket.write('raw bytes'); // differs: req.socket is not a net.Socket; it cannot write to the connection
    res.send('ok');
});

const server = app.listen(0);
server.maxRequestsPerSocket = 100; // differs: the server of app.listen() is uWS and does not count the requests of a connection
void request(server).get('/').expect(200);
