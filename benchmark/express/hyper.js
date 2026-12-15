'use strict';

// The scenarios on hyper-express, in its own API (it is not Express compatible), with the responses of the
// Express application (app.js). What it has no feature for (static files, conditional requests) is written as in
// uws.js.

const HyperExpress = require('hyper-express');
const data = require('./data');

// a file of the static folder as express.static() and res.sendFile() answer it
function sendStatic(request, response, name) {
  const file = data.staticFile(data.staticDir, name, request.headers['if-none-match'], request.headers.range);
  if (file === null) {
    notFound(request, response);
    return;
  }
  response.header('Accept-Ranges', 'bytes');
  response.header('Cache-Control', 'public, max-age=0');
  response.header('Last-Modified', file.lastModified);
  response.header('ETag', file.etag);
  if (file.fresh) {
    response.status(304).send();
  } else {
    if (file.range !== null) response.status(206).header('Content-Range', file.range);
    response.header('Content-Type', file.type);
    response.send(data.readStatic(file));
  }
}

const scenarios = {
  text(server) {
    server.get('/text', (request, response) => {
      response.type('text').send('Hello, World!');
    });
  },

  json(server) {
    server.get('/json', (request, response) => {
      response.json(data.user);
    });
  },

  params(server) {
    server.get('/users/:id/posts/:post', (request, response) => {
      response.json({ user: request.path_parameters.id, post: request.path_parameters.post });
    });
  },

  query(server) {
    server.get('/search', (request, response) => {
      const query = request.query_parameters;
      response.json({ q: query.q, page: query.page, limit: query.limit });
    });
  },

  headers(server) {
    server.get('/headers', (request, response) => {
      response.header('X-Request-Id', request.headers['x-request-id']);
      response.header('Cache-Control', 'no-store');
      response.header('X-Frame-Options', 'DENY');
      response.json({ agent: request.headers['user-agent'], accept: request.headers.accept });
    });
  },

  middleware(server) {
    server.use(function requestId(request, response, next) {
      next();
    });
    server.use(function logger(request, response, next) {
      next();
    });
    server.use(function cors(request, response, next) {
      next();
    });
    server.use(function auth(request, response, next) {
      next();
    });
    server.use(function timing(request, response, next) {
      next();
    });
    server.get('/middleware', (request, response) => {
      response.type('text').send('Hello, World!');
    });
  },

  router(server) {
    const v1 = new HyperExpress.Router();
    for (let i = 0; i < 50; i++) {
      v1.get(`/items${i}`, (request, response) => {
        response.json({ route: i });
      });
    }
    const api = new HyperExpress.Router();
    api.use('/v1', v1);
    server.use('/api', api);
  },

  cookies(server) {
    server.get('/cookies', (request, response) => {
      response.cookie('visited', '1', undefined, { path: '/', httpOnly: true });
      response.json({ session: request.cookies.session, theme: request.cookies.theme });
    });
  },

  'post-json'(server) {
    server.post('/echo', async (request, response) => {
      const body = await request.json();
      response.json({ name: body.name });
    });
  },

  static(server) {
    server.get('/static/*', (request, response) => {
      sendStatic(request, response, request.path.slice('/static/'.length));
    });
  },

  'static-304'(server) {
    scenarios.static(server);
  },

  'static-64k'(server) {
    scenarios.static(server);
  },

  'static-1m'(server) {
    scenarios.static(server);
  },

  'static-32m'(server) {
    scenarios.static(server);
  },

  'static-range'(server) {
    scenarios.static(server);
  },

  sendfile(server) {
    server.get('/sendfile', (request, response) => {
      sendStatic(request, response, data.staticName);
    });
  },

  buffer(server) {
    server.get('/buffer', (request, response) => {
      response.header('Content-Type', 'application/octet-stream');
      response.send(data.buffer8k);
    });
  },

  conditional(server) {
    server.get('/conditional', (request, response) => {
      const body = JSON.stringify(data.user);
      const etag = data.weakEtag(body);
      const tags = request.headers['if-none-match'];
      response.header('ETag', etag);
      if (tags !== undefined && (tags === etag || tags.includes(etag))) {
        response.status(304).send();
      } else {
        response.type('json').send(body);
      }
    });
  },

  'not-found'(server) {
    server.get('/', (request, response) => {
      response.type('html').send('home');
    });
    server.get('/users/:id', (request, response) => {
      response.json({ id: request.path_parameters.id });
    });
    server.post('/users', (request, response) => {
      response.status(201).send();
    });
    server.get('/about', (request, response) => {
      response.type('html').send('about');
    });
  },

  write(server) {
    server.get('/write', (request, response) => {
      response.type('text');
      response.write(data.chunks[0]);
      response.write(data.chunks[1]);
      response.write(data.chunks[2]);
      response.write(data.chunks[3]);
      response.send();
    });
  },

  'json-100k'(server) {
    server.get('/catalog', (request, response) => {
      response.json(data.catalog);
    });
  },
};

function notFound(request, response) {
  response.status(404);
  response.header('Content-Security-Policy', "default-src 'none'");
  response.header('X-Content-Type-Options', 'nosniff');
  response.header('Content-Type', 'text/html; charset=utf-8');
  response.send(data.notFoundPage(request.method, request.path));
}

module.exports = function createServer(scenario) {
  const server = new HyperExpress.Server();
  scenarios[scenario](server);
  server.set_not_found_handler(notFound);
  return server;
};
