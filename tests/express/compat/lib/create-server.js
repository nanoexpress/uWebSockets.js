'use strict';

/* With CREATE_SERVER=1 in the environment a test has its applications make their server themselves, as most programs do:
 * app.listen(...) is http.createServer(app).listen(...) then, of this package as of Express. uWS serves that server of this
 * package as well (src/express/take-over.js), which is made sure of here. Over TLS it stays app.listen(SSLApp, ...) */

const assert = require('assert');

const createsServer = process.env.CREATE_SERVER === '1';

/* Whether uWS gets the connections of a server of node:http: its listener for them is wrapped then */
const isTakenOver = (server) => server.rawListeners('connection')[0] !== server.listeners('connection')[0];

/* express, this package or Express itself, whose applications listen so from now on */
function listeningAsTold(express) {
    if (!createsServer) return express;
    const { listen } = express.application;
    express.application.listen = function (...args) {
        if (args[0]?.[Symbol.for('uWS.SSLApp')]) return listen.apply(this, args);
        /* an app of uWS is for app.listen() alone */
        if (typeof args[0]?.any === 'function') args.shift();
        /* (required here, as a tool patches what is required after it) */
        const server = require('http').createServer(this);
        if (express.App !== undefined) server.once('listening', () => assert(isTakenOver(server), 'node:http serves the server'));
        return server.listen(...args);
    };
    return express;
}

module.exports = { createsServer, isTakenOver, listeningAsTold };
