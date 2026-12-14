/* A request read as a stream, and streams piped into a response: pipe, pipeline, async iteration, events, chunked
 * writes and server-sent events. */
import express from 'express';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Transform, finished } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { Equal, Expect } from '../assert.js';

const app = express();

app.post('/upload', (req, res) => {
    const file = createWriteStream('/tmp/upload.bin');
    req.pipe(file);
    file.on('finish', () => res.status(201).json({ size: file.bytesWritten }));
    req.on('error', (err) => res.status(400).send(err.message));
});

app.post('/count', async (req, res) => {
    let size = 0;
    for await (const chunk of req) size += (chunk as Buffer).length;
    res.json({ size });
});

app.post('/collect', (req, res) => {
    const chunks: Buffer[] = [];
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => res.send(Buffer.concat(chunks).toString()));
    req.on('aborted', () => console.log('client went away'));
});

app.get('/file', (_req, res) => {
    res.type('text/plain');
    createReadStream('/etc/hostname').pipe(res);
});

app.get('/gzip', async (req, res, next) => {
    res.setHeader('Content-Encoding', 'gzip');
    try {
        await pipeline(createReadStream('/var/log/app.log'), createGzip(), res);
    } catch (err) {
        next(err);
    }
});

app.post('/upper', async (req, res) => {
    const upper = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            callback(null, chunk.toString().toUpperCase());
        },
    });
    await pipeline(req, upper, res);
});

app.get('/generated', (_req, res) => {
    Readable.from(['a', 'b', 'c']).pipe(res, { end: true });
});

app.get('/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const timer = setInterval(() => {
        const ok = res.write(`data: ${Date.now()}\n\n`);
        if (!ok) res.once('drain', () => console.log('drained'));
    }, 1000);
    req.on('close', () => clearInterval(timer));
    res.on('close', () => clearInterval(timer));
});

app.get('/chunks', (_req, res) => {
    res.write(Buffer.from('one '));
    res.write('two ', 'utf8', (err) => err && console.error(err));
    res.end(Buffer.from('three'));
    finished(res, (err) => err && console.error('response failed', err));
});

app.use((req, _res, next) => {
    type Readable = Expect<Equal<typeof req.readable, boolean>>;
    req.socket.setTimeout(30_000);
    const remote: string | undefined = req.socket.remoteAddress;
    console.log(remote, req.httpVersion, req.complete, req.rawHeaders.length);
    next();
});

export default app;
