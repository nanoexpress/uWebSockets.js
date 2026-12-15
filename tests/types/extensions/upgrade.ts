/* server.shouldUpgradeCallback, which Node's types have only as an option of http.createServer(). */
import express from 'express';

const server = express().listen(3000);
server.shouldUpgradeCallback = (req) => req.url === '/socket' && req.headers.upgrade === 'websocket';
