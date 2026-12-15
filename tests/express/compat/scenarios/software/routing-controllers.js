/* routing-controllers, its decorators applied by hand: parameters converted and validated, middleware and errors, redirects, streams, uploads, an authorized action */
require('reflect-metadata');
const { Readable } = require('stream');
const rc = require('routing-controllers');
const { IsEmail, MinLength } = require('class-validator');
const express = require('express');

/* As TypeScript compiles them: the decorators of a method or a property, and the types it emits for them */
const decorate = (Class, name, decorators, types) => {
    if (types !== undefined) Reflect.defineMetadata('design:paramtypes', types, Class.prototype, name);
    const descriptor = Object.getOwnPropertyDescriptor(Class.prototype, name);
    for (const decorator of decorators.reverse()) decorator(Class.prototype, name, descriptor);
};
const param = (index, decorator) => (proto, name) => decorator(proto, name, index);

class NewUser {}
decorate(NewUser, 'name', [MinLength(2)]);
decorate(NewUser, 'email', [IsEmail()]);
Reflect.defineMetadata('design:type', String, NewUser.prototype, 'email');

class Logged {
    use(req, res, next) {
        res.set('X-Logged', req.path);
        next();
    }
}
rc.Middleware({ type: 'before' })(Logged);

class Failed {
    error(err, req, res, next) {
        if (res.headersSent) return next(err);
        res.status(err.httpCode || 500).json({ name: err.name, message: err.message, errors: (err.errors || []).map(({ property, constraints }) => ({ property, constraints })) });
    }
}
rc.Middleware({ type: 'after' })(Failed);

class Users {
    all(limit, active) {
        return { limit, active, types: [typeof limit, typeof active] };
    }

    one(id, agent, seen) {
        if (id === 0) return undefined;
        if (id === 13) throw new rc.NotFoundError('no user 13');
        return { id, agent, seen };
    }

    create(user) {
        return { created: user instanceof NewUser, ...user };
    }

    me(user) {
        return user;
    }

    old() {
        return '/users/1';
    }

    remove() {
        return null;
    }

    report() {
        return Readable.from(['a;b\n', '1;2\n']);
    }

    raw(req, res) {
        res.type('txt').send(`raw ${req.method}`);
        return res;
    }

    avatar(file) {
        return { field: file.fieldname, name: file.originalname, text: file.buffer.toString() };
    }
}
decorate(Users, 'all', [rc.Get('/'), param(0, rc.QueryParam('limit')), param(1, rc.QueryParam('active'))], [Number, Boolean]);
decorate(Users, 'me', [rc.Get('/me'), rc.Authorized('admin'), param(0, rc.CurrentUser())], [Object]);
decorate(Users, 'old', [rc.Get('/old'), rc.Redirect('/users')], []);
decorate(Users, 'report', [rc.Get('/report'), rc.ContentType('text/csv')], []);
decorate(Users, 'raw', [rc.Get('/raw'), param(0, rc.Req()), param(1, rc.Res())], [Object, Object]);
decorate(Users, 'one', [rc.Get('/:id'), rc.OnUndefined(404), param(0, rc.Param('id')), param(1, rc.HeaderParam('user-agent')), param(2, rc.CookieParam('seen'))], [Number, String, String]);
decorate(Users, 'create', [rc.Post('/'), rc.HttpCode(201), rc.Header('X-Created', 'yes'), param(0, rc.Body())], [NewUser]);
decorate(Users, 'remove', [rc.Delete('/:id')], []);
decorate(Users, 'avatar', [rc.Post('/avatar'), param(0, rc.UploadedFile('file'))], [Object]);
rc.JsonController('/users')(Users);

module.exports = async (t) => {
    const app = express();
    app.get('/before', (req, res) => res.send('a route of the application'));
    rc.useExpressServer(app, {
        controllers: [Users],
        middlewares: [Logged, Failed],
        defaultErrorHandler: false,
        cors: true,
        authorizationChecker: async ({ request }, roles) => roles.includes(request.headers['x-role']),
        currentUserChecker: async ({ request }) => ({ role: request.headers['x-role'] }),
    });
    await t.listen(app);
    const headers = { 'User-Agent': 'test', Cookie: 'seen=yes' };
    for (const path of ['/before', '/users', '/users?limit=5&active=true', '/users?limit=many', '/users/1', '/users/0', '/users/13', '/users/old', '/users/report', '/users/raw', '/users/me', '/users/1/none']) await t.request({ path, headers });
    await t.request({ path: '/users/me', headers: { 'X-Role': 'admin' } });
    const post = (body) => t.request({ method: 'POST', path: '/users', headers: { 'Content-Type': 'application/json' }, body });
    await post('{"name":"Ann","email":"ann@test.test"}');
    await post('{"name":"A","email":"not an address"}');
    await post('{"name":"Ann"');
    await t.request({ method: 'DELETE', path: '/users/1' });
    const { contentType, body } = t.multipart([{ name: 'file', filename: 'a.txt', type: 'text/plain', data: 'picture' }]);
    await t.request({ method: 'POST', path: '/users/avatar', headers: { 'Content-Type': contentType }, body });
};
