/* What require('express') carries: the function, its exports, and prototypes applications extend */
const express = require('express');

module.exports = async (t) => {
    t.record('types', ['application', 'request', 'response', 'Route', 'Router', 'json', 'raw', 'static', 'text', 'urlencoded'].map((name) => [name, typeof express[name]]));
    express.request.customHelper = function () { return `helper on ${this.path}`; };
    express.response.sendShout = function (text) { return this.send(text.toUpperCase()); };
    const app = express();
    app.get('/', (req, res) => res.sendShout(req.customHelper()));
    t.record('app is a function with handle', [typeof app, typeof app.handle, typeof app.listen, typeof app.set]);
    t.record('app.request inherits express.request', Object.getPrototypeOf(app.request) === express.request);
    const route = new express.Route('/x');
    t.record('Route', { path: route.path, methods: route.methods });
    await t.listen(app);
    await t.request({ path: '/' });
    delete express.request.customHelper;
    delete express.response.sendShout;
};
