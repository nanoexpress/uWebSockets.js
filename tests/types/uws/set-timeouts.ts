/* How long clients may take, and what a response tells them of it */
import uWS, { App, HttpTimeouts } from 'uWebSockets.js';

const timeouts: HttpTimeouts = { idle: 65, stall: 30, head: 10, request: 120, keepAlive: 'timeout=60' };
App().setTimeouts(timeouts).setTimeouts({ open: 0 }).setTimeouts({}).get('/*', (res) => {
    res.setStall(60).omitKeepAlive().writeHeader('Connection', 'close').end('Hello', true);
});
uWS.SSLApp({}).setTimeouts({ keepAlive: '' });
