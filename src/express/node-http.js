'use strict';

/* The application on a server of Node's: http.createServer(app), https, supertest(app), the use(app) of connect
 * or of Express itself. The request and the response are node:http's there, and stay so: as in Express,
 * app.handle() gives them the prototypes of the application and nothing else. Those end in the classes of the
 * layer (http.js), which extend node:http's and write over uWS. So an object goes in front of each class of the
 * layer with all its members, and each member hands an object of Node's the member of node:http's class
 * instead. No call of the layer to uWS is made for them: Node's methods do the work.
 *
 * Loaded when the first such response comes (application.js) */

const http = require('http');
const { onRequest } = require('./created-servers');
const { IncomingMessage, ServerResponse, linkNodeHttp, requestType, responseType } = require('./http');
const request = require('./request');
const response = require('./response');

/* What an object with the prototype given finds under key, {} for nothing */
function propertyOf(proto, key) {
    for (let object = proto; object !== null; object = Object.getPrototypeOf(object)) {
        if (Object.hasOwn(object, key)) return Object.getOwnPropertyDescriptor(object, key);
    }
    return {};
}

/* proto is express.request or express.response, made of the layer's class, which extends nodeClass. An object
 * of the layer is told by layerField, which its constructor (layerType) sets */
function membersInFront(proto, layerClass, nodeClass, layerType, layerField) {
    /* a library has put its own class of node:http's there (light-my-request's inject() does): it stays */
    if (Object.getPrototypeOf(proto) !== layerClass) return;
    const fields = Object.keys(new (layerType(Object.create(null)))());
    const members = Object.create(layerClass);
    for (const key of Reflect.ownKeys(layerClass)) {
        const node = propertyOf(nodeClass, key);
        /* for...in lists what it lists on node:http's objects */
        const enumerable = node.enumerable === true;
        /* a field the layer's constructor sets: a setter would make each construction call it, so it is node:http's
         * value, unless node:http has an accessor there (aborted of Bun). And the constructor:
         * V8's messages name an object by it ("Cannot set property query of #<IncomingMessage>") */
        if (key === 'constructor' || (fields.includes(key) && node.get === undefined && node.set === undefined)) {
            Object.defineProperty(members, key, { configurable: true, enumerable, writable: true, value: node.value });
            continue;
        }
        const { value, get } = Object.getOwnPropertyDescriptor(layerClass, key);
        Object.defineProperty(members, key, {
            configurable: true,
            enumerable,
            get() {
                if (this[layerField] === undefined) return Reflect.get(nodeClass, key, this);
                return get === undefined ? value : get.call(this);
            },
            set(assigned) {
                Reflect.set(this[layerField] === undefined ? nodeClass : layerClass, key, assigned, this);
            },
        });
    }
    Object.setPrototypeOf(proto, members);
}

/* the classes of the layer extend node:http's from here on, as once a server of the layer listens */
linkNodeHttp();
membersInFront(request, IncomingMessage.prototype, http.IncomingMessage.prototype, requestType, '_uwsReq');
membersInFront(response, ServerResponse.prototype, http.ServerResponse.prototype, responseType, '_uws');

/* called for each such request */
module.exports = onRequest;
