'use strict';

/* Express 5 on uWS: what require('express') is. The package's export (src/index.js) calls
 * createApplication and has these exports, next to those of uWS */

const EventEmitter = require('events');
const application = require('./application');
const request = require('./request');
const response = require('./response');
const Router = require('./router');
const { addApplication } = require('./created-servers');

/* The own properties of source onto destination, as merge-descriptors does, keeping those it has */
function mixin(destination, source) {
    for (const name of Object.getOwnPropertyNames(source)) {
        if (!Object.hasOwn(destination, name)) Object.defineProperty(destination, name, Object.getOwnPropertyDescriptor(source, name));
    }
}

function createApplication() {
    const app = function (req, res, next) {
        app.handle(req, res, next);
    };
    mixin(app, EventEmitter.prototype);
    mixin(app, application);
    /* the prototypes of this application's requests and responses */
    app.request = Object.create(request, { app: { configurable: true, enumerable: true, writable: true, value: app } });
    app.response = Object.create(response, { app: { configurable: true, enumerable: true, writable: true, value: app } });
    app.init();
    addApplication(app);
    return app;
}

module.exports = createApplication;
module.exports.application = application;
module.exports.request = request;
module.exports.response = response;
module.exports.Route = Router.Route;
module.exports.Router = Router;

/* each require() with its path written out, by which a bundler (bun build) knows what to take in */
const LOADERS = {
    static: () => require('./lib/serve-static'),
    compression: () => require('./lib/compression'),
    cookieParser: () => require('./lib/cookie-parser'),
    multipart: () => require('./lib/multipart'),
    validate: () => require('./lib/validate'),
};

/* the body parsers, express.static, and express.compression, express.cookieParser, express.multipart and
 * express.validate, which Express does not have, are loaded when first read */
for (const name of ['compression', 'cookieParser', 'json', 'multipart', 'raw', 'static', 'text', 'urlencoded', 'validate']) {
    Object.defineProperty(module.exports, name, {
        configurable: true,
        enumerable: true,
        get: LOADERS[name] ?? (() => require('./lib/body-parser')[name]),
    });
}
