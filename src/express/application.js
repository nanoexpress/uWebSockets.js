'use strict';

/* The prototype of applications: what lib/application.js of Express defines. listen() serves the
 * application on uWS, see server.js */

const { resolve } = require('path');
const { isProxy } = require('util').types;
const Router = require('./router');
const { handleApp, isPassedBy, foresee } = Router;
const View = require('./view');
const { methods, compileETag, compileQueryParser, compileTrust } = require('./utils');

const app = module.exports = {};

/* Whether "trust proxy" was left at its default, so that a mounted app inherits it. A string key, as in Express */
const trustProxyDefaultSymbol = '@@symbol:trust_proxy_default';

app.init = function init() {
    let router = null;
    this.cache = Object.create(null);
    this.engines = Object.create(null);
    /* not Object.create(null), which V8 makes as a hash table: every request reads settings */
    this.settings = Object.setPrototypeOf({}, null);
    this.defaultConfiguration();
    /* V8 makes a hash table of an application that gets an accessor of its own, as all do, where another got one under the
     * same name from the same hidden class. A symbol that no other has gives each a hidden class of its own first */
    Object.defineProperty(this, Symbol('router'), { configurable: true, value: null });
    /* the base router is made when first used */
    Object.defineProperty(this, 'router', {
        configurable: true,
        enumerable: true,
        get() {
            router ??= new Router({
                caseSensitive: this.enabled('case sensitive routing'),
                strict: this.enabled('strict routing'),
            });
            return router;
        },
    });
};

app.defaultConfiguration = function defaultConfiguration() {
    const env = process.env.NODE_ENV || 'development';
    this.disable('x-powered-by');
    this.set('etag', require('../index.js').fastETag);
    this.set('env', env);
    this.set('query parser', 'simple');
    this.set('subdomain offset', 2);
    this.set('trust proxy', false);
    Object.defineProperty(this.settings, trustProxyDefaultSymbol, { configurable: true, value: true });

    this.on('mount', function onmount(parent) {
        /* a "trust proxy" left at its default comes from the parent */
        if (this.settings[trustProxyDefaultSymbol] === true && typeof parent.settings['trust proxy fn'] === 'function') {
            delete this.settings['trust proxy'];
            delete this.settings['trust proxy fn'];
        }
        Object.setPrototypeOf(this.request, parent.request);
        Object.setPrototypeOf(this.response, parent.response);
        Object.setPrototypeOf(this.engines, parent.engines);
        Object.setPrototypeOf(this.settings, parent.settings);
        /* The deletes above have made a dictionary of the settings, where V8 takes long to find that one the application
         * reads for each request is not there. It gives an object that is made a prototype its fast properties back */
        Object.create(this.settings);
    });

    /* as the settings: render() copies it for each response */
    this.locals = Object.setPrototypeOf({}, null);
    this.mountpath = '/';
    this.locals.settings = this.settings;
    this.set('view', View);
    this.set('views', resolve('views'));
    this.set('jsonp callback name', 'callback');
    if (env === 'production') this.enable('view cache');
};

/* A request that comes from elsewhere than the layer's server for this application: from node:http, or from the layer where
 * something gets the requests of a server before an application. In a function of its own, as V8 puts handle() into the
 * server's _serve() only while it is this small */
function receive(req, res, app) {
    /* a response of the layer has _uws */
    if (res._uws === undefined) require('./node-http')(req, app);
    if (res.app === undefined) {
        /* the prototypes before req.res: see NO_APPLICATION in take-over.js */
        Object.setPrototypeOf(req, app.request);
        Object.setPrototypeOf(res, app.response);
    }
}

/* Only for Node.js 22, and to be deleted with it, as foresee() in router.js: takeRequest() and takeResponse() then are
 * Object.setPrototypeOf(). There V8 makes a new hidden class each time a property is added to an object that had some when
 * its prototype was changed, and each later access to the object takes thousands of instructions. So what will probably come
 * is added before a mounted application changes the prototype. Not an if in handle(), which V8 inlines only while it is so
 * small. Objects made of a request or response, and proxies, are left alone */
const isForgetful = Number.parseInt(process.versions.node) < 24;
const isLayers = (object, field) => !isProxy(object) && Object.hasOwn(object, field);
const PASSING = Symbol('passing');
const takeRequest = isForgetful ? (req, request, mounted) => {
    if (!isLayers(req, '_uwsReq')) {
        Object.setPrototypeOf(req, request);
    } else if (foresee(mounted.router, req)) {
        /* where req.query is kept */
        const { _parsedUrl, _queryText, _queryFound } = req;
        req._parsedUrl = _parsedUrl;
        req._queryText = _queryText;
        req._queryFound = _queryFound;
        Object.setPrototypeOf(req, request);
    } else {
        /* A middleware comes before the route, and adds what it likes. A property that is there only while the prototype
         * changes makes the request a hash table: its class stays the same whatever is added */
        req[PASSING] = true;
        Object.setPrototypeOf(req, request);
        delete req[PASSING];
    }
} : Object.setPrototypeOf;
const takeResponse = isForgetful ? (res, response) => {
    if (isLayers(res, '_uws')) {
        /* where res.locals, the values of header fields and what req.ip asks are kept */
        const { _locals, _ownValues, _socket } = res;
        res._locals = _locals;
        res._ownValues = _ownValues;
        res._socket = _socket;
    }
    Object.setPrototypeOf(res, response);
} : Object.setPrototypeOf;

app.handle = function handle(req, res, callback) {
    if (isPowered(this)) res.setHeader('X-Powered-By', 'Express');
    if (res._uws === undefined || res.app === undefined) receive(req, res, this);
    /* each check right behind a store to its object: there V8 knows the prototype, else it calls a function of C++ */
    const { request, response } = this;
    req.res = res;
    if (Object.getPrototypeOf(req) !== request) takeRequest(req, request, this);
    res.req = req;
    if (Object.getPrototypeOf(res) !== response) takeResponse(res, response);
    /* the layer's responses make res.locals when it is first read (see http.js); others, those of node:http, get it now */
    if (res._uws === undefined && res.locals === undefined) res.locals = Object.create(null);
    handleApp(this.router, req, res, callback, this);
};

const { handle } = app;

/* app.handle() for a request that the server of listen() has made for this application and nobody else has seen: the two
 * objects have the prototypes and each other. The usual way where a tool has put another handle() in its place */
function handleOwn(app, req, res) {
    if (app.handle !== handle || isPowered(app)) app(req, res);
    else handleApp(app.router, req, res, undefined, app, true);
}

/* Whether a request that a mounted application passes on without calling anything would come back from it as it is. Its
 * prototypes then need not be changed there and back, for which V8 looks up each property of the two objects anew: 36,000
 * instructions from Node 24 on. A request of node:http is another, and a tool may have put another handle() in its place */
function isUnmoved(mounted, req, res) {
    if (mounted.handle !== handle || res._uws === undefined) return false;
    const { app } = req;
    return app != null && req.res === res && res.req === req
        && Object.getPrototypeOf(req) === app.request && Object.getPrototypeOf(res) === app.response;
}

app.use = function use(...args) {
    const { path, callbacks } = Router.useArguments(args);
    if (callbacks.length === 0) throw new TypeError('app.use() requires a middleware function');
    const router = this.router;
    for (const fn of callbacks) {
        /* not an Express application */
        if (!fn || !fn.handle || !fn.set) {
            router.use(path, fn);
            continue;
        }
        fn.mountpath = path;
        fn.parent = this;
        router.use(path, function mounted_app(req, res, next) {
            if (isUnmoved(fn, req, res) && isPassedBy(fn.router, req)) {
                if (isPowered(fn)) res.setHeader('X-Powered-By', 'Express');
                return next();
            }
            const orig = req.app;
            fn.handle(req, res, (err) => {
                Object.setPrototypeOf(req, orig.request);
                Object.setPrototypeOf(res, orig.response);
                next(err);
            });
        });
        fn.emit('mount', this);
    }
    return this;
};

app.route = function route(path) {
    return this.router.route(path);
};

app.engine = function engine(ext, fn) {
    if (typeof fn !== 'function') throw new Error('callback function required');
    this.engines[ext[0] !== '.' ? '.' + ext : ext] = fn;
    return this;
};

app.param = function param(name, fn) {
    if (Array.isArray(name)) {
        for (const each of name) this.param(each, fn);
        return this;
    }
    this.router.param(name, fn);
    return this;
};

app.set = function set(setting, val) {
    if (arguments.length === 1) return this.settings[setting];
    this.settings[setting] = val;
    switch (setting) {
        case 'etag':
            this.set('etag fn', compileETag(val));
            break;
        case 'query parser':
            this.set('query parser fn', compileQueryParser(val));
            break;
        case 'trust proxy':
            this.set('trust proxy fn', compileTrust(val));
            Object.defineProperty(this.settings, trustProxyDefaultSymbol, { configurable: true, value: false });
            break;
    }
    return this;
};

app.path = function path() {
    return this.parent ? this.parent.path() + this.mountpath : '';
};

app.enabled = function enabled(setting) {
    return Boolean(this.set(setting));
};

const { set: setSetting, enabled: settingEnabled } = app;

/* app.enabled('x-powered-by') for each request, read directly unless a program has wrapped one of the accessors. In a
 * function of its own for the size of handle(), see receive() */
function isPowered(app) {
    return app.set === setSetting && app.enabled === settingEnabled ? app.settings['x-powered-by'] : app.enabled('x-powered-by');
}

app.disabled = function disabled(setting) {
    return !this.set(setting);
};

app.enable = function enable(setting) {
    return this.set(setting, true);
};

app.disable = function disable(setting) {
    return this.set(setting, false);
};

for (const method of methods) {
    app[method] = function (path, ...handlers) {
        /* app.get(setting) */
        if (method === 'get' && arguments.length === 1) return this.set(path);
        const route = this.route(path);
        route[method](...handlers);
        return this;
    };
}

app.all = function all(path, ...handlers) {
    const route = this.route(path);
    for (const method of methods) route[method](...handlers);
    return this;
};

function tryRender(view, options, callback) {
    try {
        view.render(options, callback);
    } catch (err) {
        callback(err);
    }
}

app.render = function render(name, options, callback) {
    const cache = this.cache;
    let done = callback;
    let opts = options || {};
    if (typeof options === 'function') {
        done = options;
        opts = {};
    }
    const renderOptions = { ...this.locals, ...opts._locals, ...opts };
    if (renderOptions.cache == null) renderOptions.cache = this.enabled('view cache');
    let view = renderOptions.cache ? cache[name] : undefined;
    if (!view) {
        const ViewType = this.get('view');
        view = new ViewType(name, { defaultEngine: this.get('view engine'), root: this.get('views'), engines: this.engines });
        if (!view.path) {
            const dirs = Array.isArray(view.root) && view.root.length > 1
                ? 'directories "' + view.root.slice(0, -1).join('", "') + '" or "' + view.root[view.root.length - 1] + '"'
                : 'directory "' + view.root + '"';
            const err = new Error('Failed to lookup view "' + name + '" in views ' + dirs);
            err.view = view;
            return done(err);
        }
        if (renderOptions.cache) cache[name] = view;
    }
    tryRender(view, renderOptions, done);
};

/* Serves the application on uWS: listen() as net.Server takes it, a server as node:http returns it. Where the
 * addon does not load, the server is node:http's, as with Express (index.js makes it) */
app.listen = function listen(...args) {
    const nodeHttpServer = require('../index.js')[Symbol.for('uWS.nodeHttpServer')];
    /* the server of the layer is loaded by the first listen() */
    const server = nodeHttpServer === undefined ? new (require('./server'))(this, undefined, handleOwn) : nodeHttpServer(this, args);
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
        const callback = args[last];
        let called = false;
        const once = function (...results) {
            if (called) return;
            called = true;
            return callback.apply(this, results);
        };
        args[last] = once;
        server.once('error', once);
    }
    return server.listen(...args);
};
