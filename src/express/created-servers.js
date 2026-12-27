'use strict';

/* Which servers of node:http uWS serves, see take-over.js: those that the program made itself, http.createServer(app),
 * as express-generator, NestJS and supertest do. Node tells of every server that listens, on a channel of
 * diagnostics_channel */

const { channel } = require('diagnostics_channel');

/* Not on Bun, where a server of node:http is one of Bun.serve, not on Windows, where Node gives no descriptors, not where
 * the addon does not load (index.js of the package), and not where the one who runs the program says so */
const canTakeOver = process.versions.bun === undefined && process.platform !== 'win32' && process.env.UWS_NODE_HTTP !== '1'
    && require('../index.js')[Symbol.for('uWS.nodeHttpServer')] === undefined;

/* The applications of this copy of the package */
const applications = new WeakSet();
const isApplication = (listener) => applications.has(listener);

/* An application says no by app.enable('node http') */
const saysNo = (listener) => isApplication(listener) && listener.enabled('node http');

/* Called for each application that is made */
function addApplication(app) {
    if (canTakeOver && !isWatching) {
        isWatching = true;
        channel('tracing:net.server.listen:asyncEnd').subscribe(onListening);
    }
    applications.add(app);
}
let isWatching = false;

/* Whether it is a server of node:http, as those of the layer are not, and uWS may serve it */
const isOpen = (server) => server instanceof require('http').Server && server._front === undefined && !server.listeners('request').some(saysNo);

/* The server listens, and has no connection yet */
function onListening({ server }) {
    if (isOpen(server) && server.listeners('request').some(isApplication)) require('./take-over')(server);
}

/* A request of node:http has come to an application, so something that calls it listens on the server: engine.io, connect
 * or a function of the program. The connections to come go to uWS, unless that does more with a request than to pass it on:
 * Express itself gives it other prototypes */
function onRequest(req, app) {
    const server = req.socket?.server;
    if (canTakeOver && isOpen(server) && Object.getPrototypeOf(req) === require('http').IncomingMessage.prototype && !saysNo(app)) require('./take-over')(server);
}

module.exports = { addApplication, isApplication, onRequest };
