/* What @types/express takes from node:http and this package's server, requests and responses do not have:
 * each line marked "differs" compiles with @types/express and is an error with this package's declarations,
 * and no other line is. */
import { createServer } from 'node:http';
import request from 'supertest';
import express from 'express';

const app = express();
app.get('/', (req, res) => {
    res.json(req.headersDistinct.accept); // differs: requests have no headersDistinct
    res.writeEarlyHints({ link: '</style.css>; rel=preload; as=style' }); // differs: uWS sends no 103 Early Hints
    req.socket.write('raw bytes'); // differs: req.socket is not a net.Socket; it cannot write to the connection
    res.send('ok');
});

createServer(app); // differs: an application serves the requests of uWS, not those of node:http
void request(app).get('/'); // differs: supertest would serve the application with node:http; give it app.listen(0)

const server = app.listen(0);
server.keepAliveTimeout = 5000; // differs: the server of app.listen() is uWS and has no keep-alive timeout
server.setTimeout(1000); // differs: nor socket timeouts
void request(server).get('/').expect(200);
