'use strict';

/* What the server of app.listen() has to know of the uWS app it serves from */

/* How index.js marks the apps SSLApp makes: on Bun an App and an SSLApp are of one class */
const SSL_APP = Symbol.for('uWS.SSLApp');
const isSslApp = (app) => app[SSL_APP] === true;

/* An app of uWS (uWS.App(), uWS.SSLApp()), not the options of listen() */
const isUwsApp = (value) => value !== null && typeof value === 'object' && typeof value.any === 'function' && typeof value.ws === 'function';

/* Calls closed() once when the app is closed: the caller may close the app it gave, and its listen sockets with
 * it, before the server on it. Returns a function that takes this back, and tells whether the app is open
 * still. An own property of the app, not enumerable, in front of the close() of the prototype */
const CLOSED = Symbol('called when the app is closed');
function onClose(app, closed) {
    if (!Object.hasOwn(app, CLOSED)) {
        const closeApp = app.close;
        Object.defineProperty(app, CLOSED, { value: new Set() });
        Object.defineProperty(app, 'close', {
            configurable: true,
            writable: true,
            value: function close(...args) {
                const callbacks = [...app[CLOSED]];
                app[CLOSED].clear();
                for (const callback of callbacks) callback();
                return closeApp.apply(this, args);
            },
        });
    }
    app[CLOSED].add(closed);
    return () => app[CLOSED].delete(closed);
}

module.exports = { isUwsApp, isSslApp, onClose };
