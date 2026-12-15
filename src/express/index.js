'use strict';

/* Express 5 on uWS: what require('express') is. The package's export (src/index.js) calls
 * createApplication and has these exports, next to those of uWS */

const EventEmitter = require('events');
const application = require('./application');
const request = require('./request');
const response = require('./response');
const Router = require('./router');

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
    return app;
}

module.exports = createApplication;
module.exports.application = application;
module.exports.request = request;
module.exports.response = response;
module.exports.Route = Router.Route;
module.exports.Router = Router;

/* the body parsers and express.static are loaded when first read */
for (const name of ['json', 'raw', 'static', 'text', 'urlencoded']) {
    Object.defineProperty(module.exports, name, {
        configurable: true,
        enumerable: true,
        get: () => (name === 'static' ? require('./lib/serve-static') : require('./lib/body-parser')[name]),
    });
}
