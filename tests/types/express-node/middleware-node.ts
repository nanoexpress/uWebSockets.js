/* Middleware whose typings are written against Node's http types rather than those of express: morgan, cors and helmet. */
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

const app = express();

morgan.token('id', (req) => String(req.headers['x-request-id'] ?? '-'));
app.use(morgan('dev'));
app.use(morgan(':id :method :url :status :response-time ms', { skip: (_req, res) => res.statusCode < 400 }));
app.use(cors());
app.use('/api', cors({ origin: ['https://example.com'], credentials: true, methods: ['GET', 'POST'], maxAge: 600 }));
app.options('/api/*splat', cors());
app.use(helmet());
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"] } }, hsts: false }));
app.use(helmet.noSniff(), helmet.frameguard({ action: 'deny' }));

app.get('/', (_req, res) => res.send('secured'));

export default app;
