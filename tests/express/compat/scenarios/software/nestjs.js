/* NestJS, its decorators applied by hand, on the server that its adapter makes with http.createServer(app): parameters, bodies, uploads, streams and events, a pipe, a guard, an interceptor, an exception filter and a middleware; its shutdown hooks with connections that are open, unused, idle and waiting, and with forceCloseConnections */
require('reflect-metadata');
const { Readable } = require('stream');
const { from, map } = require('rxjs');

/* As TypeScript compiles them: the decorators of a method and of its parameters, and the types it emits for them */
const decorate = (Class, name, types, ...decorators) => {
    Reflect.defineMetadata('design:paramtypes', types, Class.prototype, name);
    const descriptor = Object.getOwnPropertyDescriptor(Class.prototype, name);
    for (const decorator of decorators.reverse()) decorator(Class.prototype, name, descriptor);
};
const param = (index, decorator) => (proto, name) => decorator(proto, name, index);

module.exports = async (t) => {
    const nest = await import('@nestjs/common');
    const { NestFactory } = await import('@nestjs/core');
    const { FileInterceptor } = await import('@nestjs/platform-express');

    class NameTaken extends Error {}
    class NamePipe {
        transform(value, { type, data }) {
            if (typeof value.name !== 'string') throw new nest.BadRequestException(['name must be a string'], { description: `${type} ${data}` });
            return { ...value, name: value.name.trim() };
        }
    }
    class RoleGuard {
        canActivate(context) {
            const { headers } = context.switchToHttp().getRequest();
            if (headers['x-role'] === undefined) throw new nest.UnauthorizedException();
            return headers['x-role'] === 'admin';
        }
    }
    class Envelope {
        intercept(context, next) {
            const { req, res } = { req: context.switchToHttp().getRequest(), res: context.switchToHttp().getResponse() };
            res.setHeader('X-Handler', `${context.getClass().name}.${context.getHandler().name}`);
            return next.handle().pipe(map((data) => ({ data, path: req.path })));
        }
    }
    class NameTakenFilter {
        catch(err, host) {
            const http = host.switchToHttp();
            http.getResponse().status(409).json({ taken: err.message, url: http.getRequest().originalUrl });
        }
    }
    nest.Catch(NameTaken)(NameTakenFilter);

    class CatsController {
        all(query, agent, ip) {
            return { query, agent, ip };
        }

        create(cat) {
            if (cat.name === 'Tom') throw new NameTaken(cat.name);
            return cat;
        }

        remove(id) {
            return { removed: id };
        }

        async slow() {
            t.record('slow started');
            await t.sleep(100);
            return 'slow';
        }

        never() {
            t.record('never started');
            return new Promise(() => {});
        }

        file() {
            return new nest.StreamableFile(Readable.from([Buffer.from('a;b\n'), Buffer.from('1;2\n')]), { type: 'text/csv', disposition: 'attachment; filename="cats.csv"' });
        }

        events() {
            return from([{ data: { n: 1 } }, { id: '7', event: 'cat', data: 'two' }]);
        }

        old() {}

        own(req, res) {
            res.status(202).type('txt').send(`${req.method} ${req.url} ${req.res === res}`);
        }

        picture(file, body) {
            return { name: file.originalname, text: file.buffer.toString(), body: { ...body } };
        }

        fails() {
            throw new Error('not for the client');
        }

        /* (the last one: the routes are tried in this order) */
        one(id, full) {
            if (id === 13) throw new nest.NotFoundException(`no cat ${id}`);
            return { id, type: typeof id, full };
        }
    }
    decorate(CatsController, 'all', [Object, String, String], nest.Get(), param(0, nest.Query()), param(1, nest.Headers('user-agent')), param(2, nest.Ip()));
    decorate(CatsController, 'slow', [], nest.Get('slow'));
    decorate(CatsController, 'never', [], nest.Get('never'));
    decorate(CatsController, 'file', [], nest.Get('file'));
    decorate(CatsController, 'events', [], nest.Sse('events'));
    decorate(CatsController, 'old', [], nest.Get('old'), nest.Redirect('/cats/1', 301));
    decorate(CatsController, 'own', [Object, Object], nest.Get('own'), param(0, nest.Req()), param(1, nest.Res()));
    decorate(CatsController, 'fails', [], nest.Get('fails'));
    decorate(CatsController, 'one', [Number, Boolean], nest.Get(':id'), nest.UseInterceptors(Envelope),
        param(0, nest.Param('id', nest.ParseIntPipe)), param(1, nest.Query('full', new nest.DefaultValuePipe(false), nest.ParseBoolPipe)));
    decorate(CatsController, 'create', [Object], nest.Post(), nest.Header('X-Created', 'yes'), nest.UseFilters(NameTakenFilter), param(0, nest.Body(NamePipe)));
    decorate(CatsController, 'remove', [String], nest.Delete(':id'), nest.HttpCode(200), nest.UseGuards(RoleGuard), param(0, nest.Param('id', new nest.ParseUUIDPipe())));
    decorate(CatsController, 'picture', [Object, Object], nest.Post('picture'), nest.UseInterceptors(FileInterceptor('file')), param(0, nest.UploadedFile()), param(1, nest.Body()));
    nest.Controller('cats')(CatsController);

    class CatsModule {
        configure(consumer) {
            consumer.apply((req, res, next) => {
                res.setHeader('X-Middleware', req.originalUrl);
                next();
            }).exclude('cats/own').forRoutes(CatsController);
        }

        onModuleDestroy() {
            t.record('module destroyed');
        }

        async beforeApplicationShutdown(signal) {
            t.record('before shutdown', signal);
            await t.sleep(20);
        }

        onApplicationShutdown(signal) {
            t.record('shut down', signal);
        }
    }
    nest.Module({ controllers: [CatsController] })(CatsModule);

    const start = async (options) => {
        const app = await NestFactory.create(CatsModule, { logger: false, abortOnError: false, ...options });
        await app.listen(0, '127.0.0.1');
        t.port = app.getHttpServer().address().port;
        t.ports.server.push(t.port);
        return app;
    };
    const connected = async () => {
        const connection = t.connect();
        await t.sleep(20);
        return connection;
    };

    const app = await start({ cors: true });
    const server = app.getHttpServer();
    t.record('the server', { listening: server.listening, requestListeners: server.listenerCount('request'), applications: server.listeners('request')[0] === app.getHttpAdapter().getInstance() });
    const headers = { 'User-Agent': 'test' };
    for (const path of ['/cats', '/cats?a=1&b[]=2', '/cats/1', '/cats/7?full=true', '/cats/7?full=maybe', '/cats/seven', '/cats/13', '/cats/file', '/cats/events', '/cats/old', '/cats/own', '/cats/fails', '/dogs']) await t.request({ path, headers });
    await t.request({ method: 'HEAD', path: '/cats', headers });
    await t.request({ method: 'OPTIONS', path: '/cats', headers: { Origin: 'http://other.test', 'Access-Control-Request-Method': 'POST' } });
    const post = (body, type = 'application/json') => t.request({ method: 'POST', path: '/cats', headers: { 'Content-Type': type }, body });
    await post('{"name":" Kitty "}');
    await post('{"name":"Tom"}');
    await post('{"age":3}');
    await post('{"name":');
    await post('name=Felix&age=3', 'application/x-www-form-urlencoded');
    const id = '0af76519-16cd-43dd-8448-eb211c80319c';
    for (const [path, role] of [[`/cats/${id}`], [`/cats/${id}`, 'user'], [`/cats/${id}`, 'admin'], ['/cats/1', 'admin']]) {
        await t.request({ method: 'DELETE', path, headers: role ? { 'X-Role': role } : {} });
    }
    const { contentType, body } = t.multipart([{ name: 'of', value: 'Kitty' }, { name: 'file', filename: 'a.txt', type: 'text/plain', data: 'picture' }]);
    await t.request({ method: 'POST', path: '/cats/picture', headers: { 'Content-Type': contentType }, body });

    /* a signal, with a connection that waits for its answer and one that has had it */
    app.enableShutdownHooks(['SIGTERM']);
    const kill = process.kill;
    process.kill = (pid, signal) => t.record('killed', signal);
    const idle = await connected();
    idle.send({ path: '/cats/1' });
    await idle.response();
    const busy = await connected();
    busy.send({ path: '/cats/slow' });
    await t.waitFor('slow started');
    server.on('close', () => t.record('server closed'));
    process.emit('SIGTERM', 'SIGTERM');
    await busy.response();
    await busy.closed(500);
    await idle.closed(500);
    await t.waitFor('killed');
    t.record('listening', server.listening);
    process.kill = kill;

    /* all connections closed with the server, also one that waits for its answer and one that has not asked */
    const forced = await start({ forceCloseConnections: true });
    const unused = await connected();
    const stuck = await connected();
    stuck.send({ path: '/cats/never' });
    await t.waitFor('never started');
    await forced.close();
    await stuck.closed(500);
    await unused.closed(500);
    t.record('closed', forced.getHttpServer().listening);
};
