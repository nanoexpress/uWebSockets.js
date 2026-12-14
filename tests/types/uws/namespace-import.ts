/* The uWS API through a namespace import, types included. */
import * as uWS from 'uWebSockets.js';

const sockets = new Set<uWS.WebSocket<unknown>>();

function onRequest(res: uWS.HttpResponse, req: uWS.HttpRequest): void {
    const url = req.getUrl();
    res.onAborted(() => {
        res.aborted = true;
    });
    setTimeout(() => {
        if (res.aborted) return;
        res.cork(() => res.end(url));
    }, 10);
}

const app: uWS.TemplatedApp = uWS.App();
app.get('/*', onRequest);
app.ws('/*', {
    compression: uWS.SHARED_COMPRESSOR,
    open: (ws) => void sockets.add(ws),
    close: (ws) => void sockets.delete(ws),
    drain: (ws) => console.log(ws.getBufferedAmount()),
});
const listenOptions: uWS.ListenOptions = 0;
app.listen(9001, listenOptions, (token: uWS.us_listen_socket | false) => {
    if (token) console.log(uWS.us_socket_local_port(token));
});

const options: uWS.AppOptions = { ssl_prefer_low_memory_usage: true };
const fields: uWS.MultipartField[] | undefined = uWS.getParts('', 'multipart/form-data; boundary=x');
const compress: uWS.CompressOptions = uWS.DEDICATED_COMPRESSOR_256KB;

/* uWS.EnvironmentVariables documents variables of the environment; it is not there at runtime */
export type HeadersSize = typeof uWS.EnvironmentVariables.UWS_HTTP_MAX_HEADERS_SIZE;
export { compress, fields, options };
