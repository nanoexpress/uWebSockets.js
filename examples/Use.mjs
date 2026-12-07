/* Handlers that run before the routes, for any method: what a wildcard route with setYield was
 * expected to do in #165. The same code runs on Node.js and on Bun */

import uWS from '../dist/index.mjs';
const port = 9001;

const app = uWS./*SSL*/App({
  key_file_name: 'misc/key.pem',
  cert_file_name: 'misc/cert.pem',
  passphrase: '1234'
}).use('/*', (res, req) => {
  /* Runs first, for every request. What it puts on res and req is there for the handlers after it.
   * It does not respond, so the request goes on by itself: no setYield, no next() */
  req.startedAt = Date.now();
  res.locals = { requestId: Math.random().toString(36).slice(2) };
}).use('/api/*', (res, req) => {
  /* The widest pattern runs first, so this one comes after '/*'.
   * Several handlers of one pattern run in the order they were added */
  req.user = req.getHeader('x-user') || 'guest';
}).use('/api/admin/*', (res, req) => {
  /* A handler that responds keeps the request: nothing after it runs */
  if (req.user !== 'admin') {
    res.writeStatus('403 Forbidden').end('Admins only');
  }
}).use('/api/slow/*', (res, req) => {
  /* One that has to wait attaches an abort handler, which keeps the request too, and responds
   * later itself. It cannot let the request go on to the route once it has returned */
  res.onAborted(() => {
    res.aborted = true;
  });
  setTimeout(() => {
    if (!res.aborted) {
      res.cork(() => res.writeStatus('503 Service Unavailable').end('Try again later'));
    }
  }, 100);
}).get('/api/me', (res, req) => {
  /* The route gets the same res and req objects */
  res.end(JSON.stringify({ user: req.user, requestId: res.locals.requestId, tookMs: Date.now() - req.startedAt }));
}).get('/api/admin/stats', (res, req) => {
  res.end('Secret statistics for ' + req.user);
}).get('/api/users/:id', (res, req) => {
  res.end('User ' + req.getParameter(0) + ', asked for by ' + req.user);
}).get('/*', (res, req) => {
  res.end('Request ' + res.locals.requestId);
}).listen(port, (token) => {
  if (token) {
    console.log('Listening to port ' + port);
  } else {
    console.log('Failed to listen to port ' + port);
  }
});
