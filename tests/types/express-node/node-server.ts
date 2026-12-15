/* The application as the request listener of servers of node:http, and given to supertest as it is, as with
 * Express. */
import express from 'express';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import request from 'supertest';

const app = express();
app.get('/ping', (_req, res) => res.json({ pong: true }));

export const server = createServer(app);
export const secure = createSecureServer({}, app);

export async function ping(): Promise<boolean> {
    const response = await request(app).get('/ping').expect(200);
    return response.body.pong === true;
}
