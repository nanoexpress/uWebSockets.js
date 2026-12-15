/* The server of app.listen() from listen() to its end, with Node's types: a signal, disposal, and the process let go. */
import express from 'express';

const app = express();

export async function serveWhile(work: (port: number) => Promise<void>, signal: AbortSignal): Promise<void> {
    await using server = app.listen({ port: 0, host: 'localhost', signal });
    server.unref();
    const address = server.address();
    if (address !== null && typeof address === 'object') await work(address.port);
    server.ref();
}
