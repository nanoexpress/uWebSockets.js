/* @feathersjs/express: services over REST with hooks, middleware before and after a service, its error handler in JSON and HTML, routes beside them */
const { feathers } = require('@feathersjs/feathers');
const { BadRequest, Forbidden, NotFound } = require('@feathersjs/errors');
const feathersExpress = require('@feathersjs/express').default;
const { json, urlencoded, rest, notFound, errorHandler, serveStatic } = require('@feathersjs/express');

class Messages {
    constructor() {
        this.messages = [{ id: 1, text: 'first' }];
    }

    async find({ query }) {
        return this.messages.filter((message) => !query.text || message.text === query.text);
    }

    async get(id) {
        const message = this.messages.find((each) => each.id === Number(id));
        if (message === undefined) throw new NotFound(`No message ${id}`);
        return message;
    }

    async create(data) {
        const message = { id: this.messages.length + 1, ...data };
        this.messages.push(message);
        return message;
    }

    async patch(id, data) {
        return Object.assign(await this.get(id), data);
    }

    async remove(id) {
        const message = await this.get(id);
        this.messages.splice(this.messages.indexOf(message), 1);
        return message;
    }

    async shout(data, { headers }) {
        return { text: data.text.toUpperCase(), by: headers['x-user'] };
    }
}

module.exports = async (t) => {
    t.file('public/a.txt', 'static');
    const app = feathersExpress(feathers());
    app.use(json());
    app.use(urlencoded({ extended: true }));
    app.use('/files', serveStatic(`${t.dir}/public`));
    app.use((req, res, next) => {
        req.feathers = { ...req.feathers, user: req.headers['x-user'] };
        next();
    });
    app.configure(rest());
    app.use('messages', (req, res, next) => {
        res.set('X-Before', req.method);
        next();
    }, new Messages(), (req, res, next) => {
        res.set('X-After', res.hook.method);
        if (req.query.csv) return res.type('csv').send(res.data.map((message) => `${message.id},${message.text}`).join('\n'));
        next();
    }, { methods: ['find', 'get', 'create', 'patch', 'remove', 'shout'] });
    app.service('messages').hooks({
        before: {
            create: [async ({ data, params }) => {
                if (!data.text) throw new BadRequest('Text is missing', { errors: { text: 'required' } });
                if (params.user === 'guest') throw new Forbidden('Guests cannot write');
                data.user = params.user;
            }],
        },
        after: { find: [async (context) => { context.http.headers = { 'X-Total': String(context.result.length) }; }] },
    });
    app.get('/plain', (req, res) => res.send('plain route'));
    app.get('/broken', () => {
        throw new Error('broken route');
    });
    app.use(notFound({ verbose: true }));
    const html = { 404: t.file('errors/404.html', '<h1>Not here</h1>'), default: (err, req, res) => res.type('html').send(`<h1>${err.code} ${err.message}</h1>`) };
    app.use(errorHandler({ html, logger: { error: (err) => t.record('error', err.message), info: (err) => t.record('info', err.message) } }));
    /* what its listen() does, for a server of another kind; and listen() itself, which returns a promise of the server */
    await app.setup();
    await t.listen(Object.assign((req, res) => app(req, res), {
        listen(...args) {
            app.listen(...args);
            return app.server;
        },
    }));

    const accept = { Accept: 'application/json' };
    const post = (path, body, headers) => t.request({ method: 'POST', path, headers: { 'Content-Type': 'application/json', ...headers }, body });
    for (const path of ['/messages', '/messages/1', '/messages/9', '/messages?text=none', '/messages?csv=1', '/plain', '/broken', '/none', '/files/a.txt']) await t.request({ path, headers: accept });
    await post('/messages', '{"text":"second"}', { 'X-User': 'ann' });
    await post('/messages', '{"text":"third"}', { 'X-User': 'guest' });
    await post('/messages', '{}', { 'X-User': 'ann' });
    await post('/messages', '{not json');
    await t.request({ method: 'POST', path: '/messages', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...accept }, body: 'text=from+a+form' });
    await post('/messages', '{"text":"louder"}', { 'X-Service-Method': 'shout', 'X-User': 'ann' });
    await t.request({ method: 'PATCH', path: '/messages/2', headers: { 'Content-Type': 'application/json' }, body: '{"text":"changed"}' });
    await t.request({ method: 'PUT', path: '/messages/2', headers: { 'Content-Type': 'application/json' }, body: '{"text":"changed"}' });
    await t.request({ method: 'DELETE', path: '/messages/2', headers: accept });
    await t.request({ path: '/none', headers: { Accept: 'text/html' } });
    await t.request({ path: '/broken', headers: { Accept: 'text/html' } });
};
