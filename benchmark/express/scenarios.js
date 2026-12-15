'use strict';

// The scenarios: the request each one sends, the status it is answered with, and the response headers that have
// to be the same for every subject, with the status and the body. connections is the most of them that ask at the
// same time, where the 100 of run.js are too many. The routes are in app.js, uws.js and hyper.js.

const data = require('./data');

// what every request carries, as a browser's fetch() would
const COMMON_HEADERS = [
  'Host: localhost',
  'User-Agent: Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  'Accept: application/json, text/plain, */*',
  'Accept-Language: en-US,en;q=0.5',
  'Accept-Encoding: gzip, deflate, br',
];

const scenarios = [
  { name: 'text', what: 'res.type().send() of 13 bytes of text', path: '/text', compare: ['content-type'] },
  { name: 'json', what: 'res.json() of a 98-byte object', path: '/json', compare: ['content-type'] },
  { name: 'params', what: 'route /users/:id/posts/:post, both parameters echoed', path: '/users/42/posts/7', compare: ['content-type'] },
  { name: 'query', what: 'three query parameters read from req.query', path: '/search?q=express&page=2&limit=20', compare: ['content-type'] },
  {
    name: 'headers',
    what: 'three request headers read with req.get(), three response headers set with res.set()',
    path: '/headers',
    headers: ['X-Request-Id: 7f3c2a9e-1b4d-4c8a-9e2f-5d6b7a8c9d0e'],
    compare: ['content-type', 'x-request-id', 'cache-control', 'x-frame-options'],
  },
  { name: 'middleware', what: 'five pass-through app.use() middlewares before the route', path: '/middleware', compare: ['content-type'] },
  { name: 'router', what: 'a router mounted in a router, 50 routes, the last one hit', path: '/api/v1/items49', compare: ['content-type'] },
  {
    name: 'cookies',
    what: 'cookie-parser, two cookies read, one set with res.cookie()',
    path: '/cookies',
    headers: ['Cookie: session=4f2a9c1e7b3d; theme=dark; lang=en'],
    compare: ['content-type', 'set-cookie'],
  },
  {
    name: 'post-json',
    what: 'POST of 200 bytes of JSON through express.json(), one field echoed',
    method: 'POST',
    path: '/echo',
    headers: ['Content-Type: application/json'],
    body: data.postBody,
    compare: ['content-type'],
  },
  {
    name: 'static',
    what: 'a 1 kB file through express.static()',
    path: `/static/${data.staticName}`,
    compare: ['content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'static-304',
    what: 'the 1 kB file through express.static() with a matching If-None-Match, answered 304',
    path: `/static/${data.staticName}`,
    headers: [`If-None-Match: ${data.staticTag}`],
    status: 304,
    compare: ['etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'static-64k',
    what: 'a 64 kB file through express.static()',
    path: '/static/file-64k.bin',
    compare: ['content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'static-1m',
    what: 'a 1 MB file through express.static()',
    path: '/static/file-1m.bin',
    compare: ['content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'static-32m',
    what: 'a 32 MB file through express.static(), 8 connections',
    path: '/static/file-32m.bin',
    connections: 8,
    compare: ['content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'static-range',
    what: '1 MB out of the middle of the 32 MB file through express.static()',
    path: '/static/file-32m.bin',
    headers: [`Range: bytes=${data.range.start}-${data.range.end}`],
    status: 206,
    compare: ['content-type', 'content-range', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  {
    name: 'sendfile',
    what: 'the 1 kB file through res.sendFile()',
    path: '/sendfile',
    compare: ['content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'],
  },
  { name: 'buffer', what: 'res.send() of an 8 kB Buffer', path: '/buffer', compare: ['content-type'] },
  {
    name: 'conditional',
    what: 'a GET of a res.json() with a matching If-None-Match, answered 304',
    path: '/conditional',
    headers: [`If-None-Match: ${data.weakEtag(JSON.stringify(data.user))}`],
    status: 304,
    compare: ['etag'],
  },
  {
    name: 'not-found',
    what: 'a miss in an app of four routes, answered 404 by the final handler',
    path: '/missing/page',
    status: 404,
    compare: ['content-type', 'content-security-policy', 'x-content-type-options'],
  },
  { name: 'write', what: 'a response written with four res.write() calls and res.end()', path: '/write', compare: ['content-type'] },
  { name: 'json-100k', what: 'res.json() of 100 kB', path: '/catalog', compare: ['content-type'] },
].map((scenario) => ({ method: 'GET', headers: [], status: 200, ...scenario }));

// the bytes of the request, as the load generator sends them again and again
function requestBytes(scenario) {
  const lines = [`${scenario.method} ${scenario.path} HTTP/1.1`, ...COMMON_HEADERS, ...scenario.headers];
  if (scenario.body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(scenario.body)}`);
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${scenario.body ?? ''}`);
}

module.exports = { scenarios, requestBytes };
