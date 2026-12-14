/* The uWS API through named imports of values and types. */
import { App, DEDICATED_COMPRESSOR_3KB, DISABLED, us_listen_socket_close, us_socket_local_port } from 'uWebSockets.js';
import type { HttpRequest, HttpResponse, RecognizedString, TemplatedApp, WebSocket, WebSocketBehavior, us_listen_socket } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

let listenSocket: us_listen_socket | null = null;

function json(res: HttpResponse, body: unknown): void {
    res.cork(() => {
        res.writeHeader('Content-Type', 'application/json').end(JSON.stringify(body));
    });
}

function route(res: HttpResponse, req: HttpRequest): void {
    const query = req.getQuery();
    type Query = Expect<Equal<typeof query, string>>;
    const page = req.getQuery('page');
    type Page = Expect<Equal<typeof page, string | undefined>>;
    req.forEach((key, value) => console.log(key, value));
    json(res, { url: req.getUrl(), method: req.getMethod(), query, page });
}

const behavior: WebSocketBehavior<{ room: string }> = {
    compression: DEDICATED_COMPRESSOR_3KB,
    message: (ws: WebSocket<{ room: string }>, message: ArrayBuffer) => {
        ws.publish(ws.getUserData().room, message);
    },
    close: (_ws, code: number) => console.log('closed', code),
};

const app: TemplatedApp = App().get('/*', route).ws('/chat', behavior).use('/admin/*', (res, req) => {
    if (req.getHeader('authorization') === '') res.writeStatus('401 Unauthorized').end();
});
app.listen(0, (token) => {
    if (token) {
        listenSocket = token;
        console.log(us_socket_local_port(token), DISABLED);
    }
});

export function stop(): void {
    if (listenSocket) us_listen_socket_close(listenSocket);
}
export const text: RecognizedString = 'text';
