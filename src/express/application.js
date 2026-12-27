'use strict';

/* The prototype of applications: what lib/application.js of Express defines. listen() serves the
 * application on uWS, see server.js */

const { resolve } = require('path');
const Router = require('./router');
const { handleApp } = Router;
const { routers, waiting, settle, takeRequest, takeResponse, MOUNT } = require('./prototypes');
const View = require('./view');
const { ownOnBun } = require('./lib/cached');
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
            if (router === null) {
                router = new Router({
                    caseSensitive: this.enabled('case sensitive routing'),
                    strict: this.enabled('strict routing'),
                });
                routers.set(this, router);
            }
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

app.handle = function handle(req, res, callback) {
    if (isPowered(this)) res.setHeader('X-Powered-By', 'Express');
    if (res._uws === undefined || res.app === undefined) receive(req, res, this);
    /* each check right behind a store to its object: there V8 knows the prototype, else it calls a function of C++ */
    const { request, response } = this;
    req.res = res;
    if (Object.getPrototypeOf(req) !== request) takeRequest(req, request);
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
    if (app.handle !== handle || isPowered(app)) {
        if (waiting.req === req) settle();
        app(req, res);
    } else {
        handleApp(app.router, req, res, undefined, app, true);
    }
}


/* The function by which an application is mounted. req and res get the prototypes of the application when something is
 * called in it, see prototypes.js */
function mount(app) {
    function mounted_app(req, res, next) {
        const isUsual = app.handle === handle && res._uws !== undefined && req.res === res && res.req === req;
        const powered = isUsual && isPowered(app);
        if (waiting.req === req && (powered || !isUsual)) settle();
        const wasWaiting = waiting.req === req;
        /* what req.app is once it does not wait */
        const orig = wasWaiting ? waiting.app.request.app : req.app;
        const back = (err) => {
            if (waiting.req === req) {
                /* nothing was called in here */
                waiting.app = orig;
                if (!wasWaiting) settle();
            } else {
                if (Object.getPrototypeOf(req) !== orig.request) Object.setPrototypeOf(req, orig.request);
                if (Object.getPrototypeOf(res) !== orig.response) Object.setPrototypeOf(res, orig.response);
            }
            next(err);
        };
        if (!isUsual) {
            app.handle(req, res, back);
            return;
        }
        if (powered) res.setHeader('X-Powered-By', 'Express');
        if (!wasWaiting) {
            waiting.req = req;
            waiting.made = orig === res._server._app ? orig : null;
            waiting.isNew = false;
        }
        waiting.app = app;
        handleApp(app.router, req, res, back, app);
    }
    mounted_app[MOUNT] = mounted_app;
    return mounted_app;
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
        router.use(path, mount(fn));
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
        /* one that is kept is not to keep the url its name may be cut from */
        const viewName = renderOptions.cache ? ownOnBun(name) : name;
        view = new ViewType(viewName, { defaultEngine: this.get('view engine'), root: this.get('views'), engines: this.engines });
        if (!view.path) {
            const dirs = Array.isArray(view.root) && view.root.length > 1
                ? 'directories "' + view.root.slice(0, -1).join('", "') + '" or "' + view.root[view.root.length - 1] + '"'
                : 'directory "' + view.root + '"';
            const err = new Error('Failed to lookup view "' + name + '" in views ' + dirs);
            err.view = view;
            return done(err);
        }
        if (renderOptions.cache) cache[viewName] = view;
    }
    tryRender(view, renderOptions, done);
};

/* Serves the application on uWS: listen() as net.Server takes it, a server as node:http returns it. Where the
 * addon does not load, the server is node:http's, as with Express (index.js makes it) */
/* The same where a program has put a router of its own at app.router, see learn() */
function handleNoting(app, req, res) {
    if (app.handle !== handle || isPowered(app)) {
        handleOwn(app, req, res);
        return;
    }
    const { router } = app;
    if (routers.get(app) !== router) routers.set(app, router);
    handleApp(router, req, res, undefined, app, true);
}
handleOwn.noting = handleNoting;
handleNoting.noting = handleNoting;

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
