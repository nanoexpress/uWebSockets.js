/* Tests of an application with supertest, given the server that app.listen() returns. */
import express from 'express';
import request from 'supertest';

const app = express();
app.get('/ping', (_req, res) => res.json({ pong: true }));

export async function ping(): Promise<boolean> {
    const server = app.listen(0);
    try {
        const response = await request(server).get('/ping').expect(200);
        return response.body.pong === true;
    } finally {
        server.close();
    }
}
