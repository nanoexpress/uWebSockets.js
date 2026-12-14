/* The uWS API through the default import. */
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

interface UserData {
    id: number;
}

const app = uWS.App({ passphrase: '' })
    .get('/hello/:name', (res, req) => {
        const name = req.getParameter('name');
        type Name = Expect<Equal<typeof name, string | undefined>>;
        res.writeStatus('200 OK').writeHeader('Content-Type', 'text/plain').end(`hello ${name}`);
    })
    .post('/upload', (res, req) => {
        const type = req.getHeader('content-type');
        res.onAborted(() => {});
        res.collectBody(1024 * 1024, (body) => {
            if (body === null) return void res.cork(() => res.writeStatus('413 Payload Too Large').end());
            const parts = uWS.getParts(body, type);
            res.cork(() => res.end(String(parts?.length ?? 0)));
        });
    })
    .ws<UserData>('/ws', {
        compression: uWS.SHARED_COMPRESSOR | uWS.DEDICATED_DECOMPRESSOR_4KB,
        maxPayloadLength: 16 * 1024,
        idleTimeout: 60,
        upgrade: (res, req, context) => {
            res.upgrade({ id: 1 }, req.getHeader('sec-websocket-key'), req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), context);
        },
        open: (ws) => {
            ws.subscribe('news');
            type Data = Expect<Equal<ReturnType<typeof ws.getUserData>, UserData>>;
        },
        message: (ws, message, isBinary) => {
            ws.send(message, isBinary, true);
            app.publish('news', message, isBinary);
        },
    })
    .any('/*', (res) => {
        res.writeStatus('404 Not Found').end();
    });

app.listen(9001, (token) => {
    if (!token) return console.log('failed to listen');
    console.log('listening on', uWS.us_socket_local_port(token));
    uWS.us_listen_socket_close(token);
});
/* 1: LIBUS_LISTEN_EXCLUSIVE_PORT (uWS.ListenOptions is declared, but not there at runtime) */
app.listen('127.0.0.1', 9002, 1, () => {});

const secure = uWS.SSLApp({ key_file_name: 'key.pem', cert_file_name: 'cert.pem' });
secure.addServerName('example.com', { key_file_name: 'example.key', cert_file_name: 'example.crt' });
export { app, secure };
