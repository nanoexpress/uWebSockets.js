'use strict';

// The floor: every scenario written by hand on the uWS API of this fork. It answers with what the Express
// application (app.js) answers, for the status, the headers that matter (scenarios.js) and the body, and does no
// more work than that takes: no ETag where the scenario does not ask for one, the five middlewares as plain calls.

const uWS = require('uWebSockets.js');
const data = require('./data');

const TEXT = 'text/plain; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';

// the value of one cookie of a Cookie header, decoded as cookie-parser decodes it
function cookie(header, name) {
  let at = header.startsWith(name + '=') ? 0 : header.indexOf('; ' + name + '=') + 2;
  if (at === 1) return undefined;
  at += name.length + 1;
  const end = header.indexOf(';', at);
  const value = end === -1 ? header.slice(at) : header.slice(at, end);
  return value.includes('%') ? decodeURIComponent(value) : value;
}

function notFound(res, req) {
  res.writeStatus('404 Not Found')
    .writeHeader('Content-Security-Policy', "default-src 'none'")
    .writeHeader('X-Content-Type-Options', 'nosniff')
    .writeHeader('Content-Type', 'text/html; charset=utf-8')
    .end(data.notFoundPage(req.getCaseSensitiveMethod(), req.getUrl()));
}

// a file of the static folder as express.static() and res.sendFile() answer it
function sendStatic(res, req, name) {
  const file = data.staticFile(data.staticDir, name, req.getHeader('if-none-match'), req.getHeader('range'));
  if (file === null) {
    notFound(res, req);
    return;
  }
  if (file.fresh) res.writeStatus('304 Not Modified');
  else if (file.range !== null) res.writeStatus('206 Partial Content').writeHeader('Content-Range', file.range);
  res.writeHeader('Accept-Ranges', 'bytes')
    .writeHeader('Cache-Control', 'public, max-age=0')
    .writeHeader('Last-Modified', file.lastModified)
    .writeHeader('ETag', file.etag);
  if (file.fresh) {
    res.endWithoutBody();
    return;
  }
  res.writeHeader('Content-Type', file.type);
  // the kernel sends what is large where it can (not on Windows, nor on Bun for this type), else it is read
  if (file.length <= data.WHOLE_MAX || !res.respondWithFile?.(undefined, undefined, file.path, file.start, file.length, false, () => {})) {
    res.end(data.readStatic(file));
  }
}

const scenarios = {
  text(app) {
    app.get('/text', (res) => {
      res.writeHeader('Content-Type', TEXT).end('Hello, World!');
    });
  },

  json(app) {
    app.get('/json', (res) => {
      res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify(data.user));
    });
  },

  params(app) {
    app.get('/users/:id/posts/:post', (res, req) => {
      res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify({ user: req.getParameter(0), post: req.getParameter(1) }));
    });
  },

  query(app) {
    app.get('/search', (res, req) => {
      const body = JSON.stringify({ q: req.getQuery('q'), page: req.getQuery('page'), limit: req.getQuery('limit') });
      res.writeHeader('Content-Type', JSON_TYPE).end(body);
    });
  },

  headers(app) {
    app.get('/headers', (res, req) => {
      const body = JSON.stringify({ agent: req.getHeader('user-agent'), accept: req.getHeader('accept') });
      res.writeHeader('X-Request-Id', req.getHeader('x-request-id'))
        .writeHeader('Cache-Control', 'no-store')
        .writeHeader('X-Frame-Options', 'DENY')
        .writeHeader('Content-Type', JSON_TYPE)
        .end(body);
    });
  },

  middleware(app) {
    const requestId = () => {};
    const logger = () => {};
    const cors = () => {};
    const auth = () => {};
    const timing = () => {};
    app.get('/middleware', (res, req) => {
      requestId(res, req);
      logger(res, req);
      cors(res, req);
      auth(res, req);
      timing(res, req);
      res.writeHeader('Content-Type', TEXT).end('Hello, World!');
    });
  },

  router(app) {
    for (let i = 0; i < 50; i++) {
      app.get(`/api/v1/items${i}`, (res) => {
        res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify({ route: i }));
      });
    }
  },

  cookies(app) {
    app.get('/cookies', (res, req) => {
      const header = req.getHeader('cookie');
      const body = JSON.stringify({ session: cookie(header, 'session'), theme: cookie(header, 'theme') });
      res.writeHeader('Set-Cookie', 'visited=1; Path=/; HttpOnly').writeHeader('Content-Type', JSON_TYPE).end(body);
    });
  },

  'post-json'(app) {
    app.post('/echo', (res, req) => {
      if (!req.getHeader('content-type').startsWith('application/json')) {
        res.writeStatus('415 Unsupported Media Type').end();
        return;
      }
      res.onAborted(() => {
        res.aborted = true;
      });
      res.collectBody(100 * 1024, (body) => {
        if (res.aborted) return;
        let name;
        try {
          name = body && JSON.parse(Buffer.from(body).toString()).name;
        } catch {
          body = null;
        }
        res.cork(() => {
          if (body === null) res.writeStatus('400 Bad Request').end();
          else res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify({ name }));
        });
      });
    });
  },

  static(app) {
    app.get('/static/*', (res, req) => {
      sendStatic(res, req, req.getUrl().slice('/static/'.length));
    });
  },

  'static-304'(app) {
    scenarios.static(app);
  },

  'static-64k'(app) {
    scenarios.static(app);
  },

  'static-1m'(app) {
    scenarios.static(app);
  },

  'static-32m'(app) {
    scenarios.static(app);
  },

  'static-range'(app) {
    scenarios.static(app);
  },

  sendfile(app) {
    app.get('/sendfile', (res, req) => {
      sendStatic(res, req, data.staticName);
    });
  },

  buffer(app) {
    app.get('/buffer', (res) => {
      res.writeHeader('Content-Type', 'application/octet-stream').end(data.buffer8k);
    });
  },

  conditional(app) {
    app.get('/conditional', (res, req) => {
      const body = JSON.stringify(data.user);
      const etag = data.weakEtag(body);
      const tags = req.getHeader('if-none-match');
      if (tags === etag || (tags !== '' && tags.includes(etag))) {
        res.writeStatus('304 Not Modified').writeHeader('ETag', etag).endWithoutBody();
      } else {
        res.writeHeader('ETag', etag).writeHeader('Content-Type', JSON_TYPE).end(body);
      }
    });
  },

  'not-found'(app) {
    app.get('/', (res) => {
      res.writeHeader('Content-Type', 'text/html; charset=utf-8').end('home');
    });
    app.get('/users/:id', (res, req) => {
      res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify({ id: req.getParameter(0) }));
    });
    app.post('/users', (res) => {
      res.writeStatus('201 Created').end();
    });
    app.get('/about', (res) => {
      res.writeHeader('Content-Type', 'text/html; charset=utf-8').end('about');
    });
  },

  write(app) {
    app.get('/write', (res) => {
      res.writeHeader('Content-Type', TEXT);
      res.write(data.chunks[0]);
      res.write(data.chunks[1]);
      res.write(data.chunks[2]);
      res.write(data.chunks[3]);
      res.end();
    });
  },

  'json-100k'(app) {
    app.get('/catalog', (res) => {
      res.writeHeader('Content-Type', JSON_TYPE).end(JSON.stringify(data.catalog));
    });
  },
};

module.exports = function createApp(scenario) {
  const app = uWS.App();
  scenarios[scenario](app);
  app.any('/*', notFound);
  return app;
};
