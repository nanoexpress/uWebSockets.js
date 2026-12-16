/* getConnection: what uWS has of a connection, from its filter on and through its requests. */
import * as uWS from 'uWebSockets.js';

const app = uWS.App();

app.filter((res, count) => {
    if (Number(count) < 0) return;
    const connection: uWS.HttpConnection | undefined = res.getConnection();
    connection?.setNoDelay(true).setKeepAlive(true, 60).onClose((bytesRead, bytesWritten) => {
        const total: number = bytesRead + bytesWritten;
        console.log(total);
    });
});

app.get('/*', (res, req, connection) => {
    const same: uWS.HttpConnection | undefined = connection ?? req.getConnection();
    if (same === undefined) return;
    same.requests = (same.requests ?? 0) + 1;
    const address: ArrayBuffer = same.getLocalAddressAsText();
    const certificate: string | undefined = same.getX509Certificate?.();
    res.end(`${address.byteLength} ${same.getRemotePort() + same.getLocalPort()} ${same.getBytesRead()} ${same.getBytesWritten()} ${certificate}`);
    if (same.requests > 100) same.end();
});

app.any('/both', (res) => void res.end(), (res, req, connection) => connection?.close());

// @ts-expect-error a handler is a function
app.any('/wrong', (res, req) => req.getConnection()?.onClose('closed'));
