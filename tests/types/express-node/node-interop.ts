/* Requests and responses passed to code typed with Node's http types, Buffer bodies, process.env ports, and the
 * server kept in a variable typed as Node's. */
import express from 'express';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Equal, Expect } from '../assert.js';

function clientAddress(req: IncomingMessage): string | undefined {
    const forwarded = req.headers['x-forwarded-for'];
    return (Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0]) ?? req.socket.remoteAddress;
}

function noCache(res: ServerResponse): void {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
}

function nodeMiddleware(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void {
    if (req.method === 'TRACE') {
        res.statusCode = 405;
        res.end();
        return;
    }
    next();
}

const app = express();
app.use(nodeMiddleware);
app.use(express.raw({
    type: 'application/octet-stream',
    verify: (req, res, buf, encoding) => {
        if (buf.toString(encoding as BufferEncoding).includes('\0')) throw new Error('binary not allowed');
    },
}));
app.use(express.json({
    verify(req: IncomingMessage, _res: ServerResponse, buf: Buffer) {
        (req as IncomingMessage & { rawBody?: Buffer }).rawBody = buf;
    },
}));

app.post('/blob', (req, res) => {
    const body: Buffer = req.body;
    noCache(res);
    res.send(Buffer.concat([body, Buffer.from([0])]));
});
app.get('/ip', (req, res) => {
    res.send(clientAddress(req) ?? 'unknown');
});

let server: Server | undefined;
export function start(): Promise<number> {
    return new Promise((resolve) => {
        server = app.listen(Number(process.env.PORT ?? 0), () => {
            const address = server?.address() as AddressInfo;
            resolve(address.port);
        });
    });
}

const port = process.env.PORT || 3000;
const running = app.listen(port);
running.on('close', () => {
    server = undefined;
});
type Listening = Expect<Equal<typeof running.listening, boolean>>;

export function stop(): void {
    server?.close();
    running.close();
}
