'use strict';

// The Express application of the benchmark, an app of its own for each scenario so that one scenario's routes do
// not stand in the way of another's. It requires express: server.js decides which package that is (this package,
// Express 5.3.0 or ultimate-express), the code is the same for all three.

const express = require('express');
const cookieParser = require('cookie-parser');
const data = require('./data');

// BENCH_CACHE=immutable (or '1h'): files with the option `cache` of this package, which the other packages do not have
const cache = process.env.BENCH_CACHE || undefined;

const scenarios = {
  text(app) {
    app.get('/text', (req, res) => {
      res.type('text/plain').send('Hello, World!');
    });
  },

  json(app) {
    app.get('/json', (req, res) => {
      res.json(data.user);
    });
  },

  params(app) {
    app.get('/users/:id/posts/:post', (req, res) => {
      res.json({ user: req.params.id, post: req.params.post });
    });
  },

  query(app) {
    app.get('/search', (req, res) => {
      res.json({ q: req.query.q, page: req.query.page, limit: req.query.limit });
    });
  },

  headers(app) {
    app.get('/headers', (req, res) => {
      res.set('X-Request-Id', req.get('X-Request-Id'));
      res.set('Cache-Control', 'no-store');
      res.set('X-Frame-Options', 'DENY');
      res.json({ agent: req.get('User-Agent'), accept: req.get('Accept') });
    });
  },

  middleware(app) {
    app.use(function requestId(req, res, next) {
      next();
    });
    app.use(function logger(req, res, next) {
      next();
    });
    app.use(function cors(req, res, next) {
      next();
    });
    app.use(function auth(req, res, next) {
      next();
    });
    app.use(function timing(req, res, next) {
      next();
    });
    app.get('/middleware', (req, res) => {
      res.type('text/plain').send('Hello, World!');
    });
  },

  router(app) {
    const v1 = express.Router();
    for (let i = 0; i < 50; i++) {
      v1.get(`/items${i}`, (req, res) => {
        res.json({ route: i });
      });
    }
    const api = express.Router();
    api.use('/v1', v1);
    app.use('/api', api);
  },

  cookies(app) {
    app.use(cookieParser());
    app.get('/cookies', (req, res) => {
      res.cookie('visited', '1', { httpOnly: true });
      res.json({ session: req.cookies.session, theme: req.cookies.theme });
    });
  },

  'post-json'(app) {
    app.use(express.json());
    app.post('/echo', (req, res) => {
      res.json({ name: req.body.name });
    });
  },

  static(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  'static-304'(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  'static-64k'(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  'static-1m'(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  'static-32m'(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  'static-range'(app) {
    app.use('/static', express.static(data.staticDir, { cache }));
  },

  sendfile(app) {
    app.get('/sendfile', (req, res) => {
      res.sendFile(data.staticName, cache === undefined ? { root: data.staticDir } : { root: data.staticDir, cache });
    });
  },

  buffer(app) {
    app.get('/buffer', (req, res) => {
      res.send(data.buffer8k);
    });
  },

  conditional(app) {
    // The shared request carries Express's weak SHA-1 tag and must hit 304 on every subject.
    app.set('etag', 'weak');
    app.get('/conditional', (req, res) => {
      res.json(data.user);
    });
  },

  'not-found'(app) {
    app.get('/', (req, res) => {
      res.send('home');
    });
    app.get('/users/:id', (req, res) => {
      res.json({ id: req.params.id });
    });
    app.post('/users', (req, res) => {
      res.status(201).end();
    });
    app.get('/about', (req, res) => {
      res.send('about');
    });
  },

  write(app) {
    app.get('/write', (req, res) => {
      res.type('text/plain');
      res.write(data.chunks[0]);
      res.write(data.chunks[1]);
      res.write(data.chunks[2]);
      res.write(data.chunks[3]);
      res.end();
    });
  },

  'json-100k'(app) {
    app.get('/catalog', (req, res) => {
      res.json(data.catalog);
    });
  },
};

module.exports = function createApp(scenario) {
  const app = express();
  if (process.env.BENCH_CLASSIC && express.fastETag) {
    app.enable('x-powered-by');
    app.set('etag', 'weak');
  }
  // BENCH_NO_ETAG=1: as an application that turns the ETag of res.send() off, which Express puts on every answer
  if (process.env.BENCH_NO_ETAG) app.disable('etag');
  // BENCH_FAST_ETAG=1: as one that chooses the faster ETag of this package, which the other packages do not have
  if (process.env.BENCH_FAST_ETAG) app.set('etag', express.fastETag);
  scenarios[scenario](app);
  return app;
};
