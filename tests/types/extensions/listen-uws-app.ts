/* app.listen() and server.listen() from a uWS app the caller made, which Express has not: an App whose routes and
 * WebSockets come first, an SSLApp that serves the application over TLS. The app stays the caller's. */
import express from 'express';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
app.get('/', (req, res) => res.send(req.secure ? 'over TLS' : 'plain'));

const uwsApp = uWS.App().ws('/live', { message: (ws, message) => void ws.send(message) }).get('/health', (res) => {
    res.end('ok');
});
const server = app.listen(uwsApp, 3000, () => console.log('listening on 3000, next to /live and /health'));
type Server = Expect<Equal<typeof server, express.Server>>;
app.listen(uwsApp, 3001, '127.0.0.1', (err?: Error) => {
    if (err) console.error('could not listen', err.message);
});
app.listen(uwsApp, 3002, '0.0.0.0', 511, () => {});
app.listen(uwsApp, { port: 3003, host: 'localhost' });
app.listen(uwsApp, '/tmp/app.sock');
app.listen(uwsApp);

const secure = uWS.SSLApp({ key_file_name: 'key.pem', cert_file_name: 'cert.pem' });
const tls = app.listen(secure, 443);

/* a server listens again on an app of the caller once closed */
server.close(() => {
    server.listen(uwsApp, 3000, () => {});
    server.listen(uwsApp, { port: 3000 });
});
/* closes the listen socket of that listen() only: the caller closes the app */
tls.close();
secure.close();

// @ts-expect-error: an app of uWS comes first
app.listen(3004, uwsApp);
