/* Settings, locals, view engines, rendering and sub-applications. */
import express from 'express';
import type { Express } from 'express';
import type { Equal, Expect } from '../assert.js';

const app: Express = express();

app.set('views', '/srv/views');
app.set('view engine', 'html');
app.set('json spaces', 2);
app.set('query parser', 'extended');
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
app.enable('case sensitive routing');
app.disable('etag');
const viewEngine = app.get('view engine');
type Setting = Expect<Equal<typeof viewEngine, any>>;
const strict: boolean = app.enabled('strict routing') || app.disabled('x-powered-by');
const env: string = app.settings.env;

app.engine('html', (path, options, callback) => {
    callback(null, `<!-- ${path} ${JSON.stringify(options)} -->`);
});

app.locals.title = 'My App';
app.locals.strftime = (date: Date) => date.toISOString();
app.render('email', { name: 'Tobi' }, (err, html) => {
    if (err) return console.error(err);
    console.log(html);
});
/* with @types/express, a callback given in place of the options needs its parameter types */
app.render('email', (err: Error, html: string) => console.log(err, html));

const blog = express();
blog.get('/', (_req, res) => res.send('blog'));
app.use('/blog', blog);
const mountpath = blog.mountpath;

app.init();
export { env, mountpath, strict };
