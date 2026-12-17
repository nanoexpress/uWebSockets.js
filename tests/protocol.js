/* The HTTP/1.1 core against node:http. The same bytes go to a uWS app and to a node:http server that does the same,
 * and what comes back is compared byte for byte, with Date, Connection and Keep-Alive taken out, and so is whether
 * the connection stays open. Every case also says what is answered: the status codes and the fate of the connection.
 * Where uWS differs on purpose, the case says why and only that is checked. Bun serves with Bun.serve: there only
 * what is answered is checked, of the cases that hold there.
 * Run with: node protocol.js, bun protocol.js */
const uWS = require('../dist/index.js');
const http = require('http');
const net = require('net');

const isBun = process.versions.bun !== undefined;
let failures = 0;

/* ---- the apps: the same for each path on both ---- */

/* method, the target as it came, the path, the version, Host, the body and the trailer fields, as JSON */
const echo = (m, u, p, v, h, b, t) => JSON.stringify({ m, u, p, v, h: h || null, b, t });

/* the trailers of the responses, the same for both */
const TRAILERS = 'X-Sum: 1\r\nx-sum: caf\xe9\r\nEmpty: \r\n';
const nodeTrailers = [['X-Sum', '1'], ['x-sum', 'caf\xe9'], ['Empty', '']];

function uwsApp(served) {
    const app = uWS.App();
    app.any('/*', (res, req) => {
        served.count++;
        const path = req.getUrl();
        if (path === '/early') return res.end('early');
        const info = [req.getCaseSensitiveMethod(), req.getFullUrl(), path, req.isAncient() ? '1.0' : '1.1', req.getHeader('host')];
        const chunks = [];
        let aborted = false;
        res.onAborted(() => { aborted = true; });
        res.onData((chunk, isLast, trailers = []) => {
            chunks.push(Buffer.from(chunk.slice(0)));
            if (!isLast) return;
            const respond = () => !aborted && res.cork(() => answer(res, path, info, Buffer.concat(chunks).toString('latin1'), trailers));
            if (path.startsWith('/slow')) setTimeout(respond, 20);
            else respond();
        });
    });
    return app;
}

function answer(res, path, info, body, trailers) {
    switch (path) {
        case '/stream': res.write('one'); return res.end('two');
        case '/te': res.writeHeader('Transfer-Encoding', 'chunked'); return res.end('hello');
        case '/cl': res.writeHeader('Content-Length', '5'); return res.end('hello');
        case '/cl-write': res.writeHeader('Content-Length', '5'); res.write('he'); return res.end('llo');
        case '/204': res.writeStatus('204 No Content'); return res.end('ignored');
        case '/304': res.writeStatus('304 Not Modified'); return res.end('ignored');
        case '/304-length': res.writeStatus('304 Not Modified'); return res.endWithoutBody(1234);
        case '/head-write': res.write('he'); return res.end('llo');
        case '/big': return res.end('x'.repeat(5000));
        case '/trailers': return res.endWithTrailers('hello', TRAILERS);
        case '/trailers-alone': return res.endWithTrailers(undefined, TRAILERS);
        case '/trailers-length': res.writeHeader('Content-Length', '5'); return res.endWithTrailers('hello', TRAILERS);
        case '/trailers-204': res.writeStatus('204 No Content'); return res.endWithTrailers('ignored', TRAILERS);
        case '/trailers-none': return res.endWithTrailers('hello');
    }
    res.end(echo(...info, body, trailers));
}

function nodeServer() {
    return http.createServer((req, res) => {
        const url = req.url;
        /* the path of an absolute URL is behind its host, and / when empty */
        const target = url.split('?')[0];
        const path = target[0] === '/' || target === '*' ? target : target.slice(target.indexOf('/', target.indexOf('://') + 3) >>> 0) || '/';
        if (path === '/early') return res.end('early');
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const respond = () => {
                switch (path) {
                    case '/stream': res.write('one'); return res.end('two');
                    case '/te': res.setHeader('Transfer-Encoding', 'chunked'); return res.end('hello');
                    case '/cl': res.setHeader('Content-Length', '5'); return res.end('hello');
                    case '/cl-write': res.setHeader('Content-Length', '5'); res.write('he'); return res.end('llo');
                    case '/204': res.statusCode = 204; return res.end('ignored');
                    case '/304': res.statusCode = 304; return res.end('ignored');
                    case '/304-length': res.statusCode = 304; res.setHeader('Content-Length', '1234'); return res.end();
                    case '/head-write': res.write('he'); return res.end('llo');
                    /* in chunks, as the head is sent before the length of the body is known */
                    case '/trailers': res.writeHead(200); res.addTrailers(nodeTrailers); return res.end('hello');
                    case '/trailers-alone': res.writeHead(200); res.addTrailers(nodeTrailers); return res.end();
                    case '/trailers-length': res.setHeader('Content-Length', '5'); res.addTrailers(nodeTrailers); return res.end('hello');
                    case '/trailers-204': res.statusCode = 204; res.addTrailers(nodeTrailers); return res.end('ignored');
                    case '/trailers-none': res.writeHead(200); res.addTrailers({}); return res.end('hello');
                }
                res.end(echo(req.method, url, path, req.httpVersion, req.headers.host, Buffer.concat(chunks).toString('latin1'), req.rawTrailers));
            };
            if (path.startsWith('/slow')) setTimeout(respond, 20);
            else respond();
        });
    });
}

/* ---- the cases ---- */

const H = 'Host: x\r\n';
const get = (path, more = '', version = '1.1') => `GET ${path} HTTP/${version}\r\n${H}${more}\r\n`;
const post = (path, more, body) => `POST ${path} HTTP/1.1\r\n${H}${more}\r\n${body}`;
const chunked = (body, path = '/echo') => post(path, 'Transfer-Encoding: chunked\r\n', body);
const headers = (n) => Array.from({ length: n }, (_, i) => `x${i}: ${i}\r\n`).join('');
const sized = (total) => { const start = `GET /echo HTTP/1.1\r\n${H}X: `; return start + 'v'.repeat(total - start.length - 4) + '\r\n\r\n'; };

/* A part of a request that stands for the end of what the client sends: it shuts its side down */
const END = null;

/* The cases: [name, the request (or its parts, sent one by one), what is answered: the status codes ("200*3" for three) and
 * "open" or "closed", and why, where uWS differs from Node.js on purpose] */
const cases = [];
/* What Bun.serve answers otherwise, for the cases that do not hold there */
const notOnBun = new Map();
/* Checks of what is not a request: [name, a function of the uWS app, its port and its count of requests served that
 * gives what failed] */
const checks = [];

/* the end of a request */
cases.push(
    ['a head in pieces, Content-Length: 0', ['POST /echo HTTP/1.1\r\nHost: x\r\nContent-Le', 'ngth: 0\r\n\r\n'], '200 open'],
    ['a chunked body with a trailer', chunked('3\r\nabc\r\n0\r\nX-Trailer: 1\r\n\r\n') + get('/echo'), '200 200 open'],
    ['a chunked body in pieces', [chunked('3\r\nab'), 'c\r\n0\r', '\n\r', '\n' + get('/echo')], '200 200 open'],
    ['quick, then Connection: close, then one more', get('/echo') + get('/echo', 'Connection: close\r\n') + get('/echo'), '200 200 closed',
        'nothing behind Connection: close is read (RFC 9112 9.6); Node.js answers 400 to it in place of the responses in front'],
);
notOnBun.set('a chunked body with a trailer', 'reads the trailer as the next request, and answers 400 to it');

/* pipelining */
cases.push(
    ['3 in one packet', get('/echo?1') + get('/echo?2') + get('/echo?3'), '200*3 open'],
    ['3 slow ones in one packet', get('/slow?1') + get('/slow?2') + get('/slow?3'), '200*3 open'],
    ['slow, then quick', get('/slow') + get('/echo') + get('/slow') + get('/echo'), '200*4 open'],
    ['slow ones with bodies', post('/slow', 'Content-Length: 3\r\n', 'abc') + chunked('3\r\ndef\r\n0\r\nX-Trailer: 1\r\n\r\n', '/slow') + get('/echo'), '200*3 open'],
    ['slow, then Connection: close, then one more', get('/slow') + get('/echo', 'Connection: close\r\n') + get('/echo'), '200 200 closed',
        'nothing behind Connection: close is read (RFC 9112 9.6); Node.js answers 400 to it in place of the responses in front'],
    ['a head split behind a slow one', [get('/slow') + 'GET /echo HT', 'TP/1.1\r\nHost: x\r\n\r\n'], '200 200 open'],
    ['a bad one behind a quick one', get('/echo') + 'GET /a b HTTP/1.1\r\n\r\n', '200 400 closed',
        'the request in front is answered first; Node.js answers 400 alone while the response in front has not begun'],
    ['a bad one behind a slow one', get('/slow') + 'GET /a b HTTP/1.1\r\n\r\n', '200 400 closed',
        'the request in front is answered first; Node.js answers 400 alone while the response in front has not begun'],
    ['100 behind a slow one', get('/slow') + get('/echo').repeat(100), '200*101 open'],
);
for (const name of ['3 slow ones in one packet', 'slow, then quick', 'slow ones with bodies', 'slow, then Connection: close, then one more',
    'a head split behind a slow one', 'a bad one behind a slow one', '100 behind a slow one']) {
    notOnBun.set(name, 'closes the connection, without an answer, when a request comes in behind one that is not answered yet');
}
notOnBun.set('a bad one behind a quick one', 'answers 505');

/* HTTP/1.0 */
cases.push(
    ['1.0 without Host', 'GET /echo HTTP/1.0\r\n\r\n', '200 closed', 'the length is said, Node.js ends the body by closing'],
    ['1.0 with Host', get('/echo', '', '1.0'), '200 closed', 'the length is said, Node.js ends the body by closing'],
    ['1.0 keep-alive, length known', get('/echo', 'Connection: keep-alive\r\n', '1.0') + get('/echo', 'Connection: keep-alive\r\n', '1.0'), '200 200 open',
        'uWS knows the length of what end() is given and keeps the connection; Node.js keeps it only for a length the app set'],
    ['1.0 body of unknown length', get('/stream', '', '1.0'), '200 closed'],
    ['1.0 keep-alive, body of unknown length', get('/stream', 'Connection: keep-alive\r\n', '1.0'), '200 closed'],
    ['1.0 chunked request body', `POST /echo HTTP/1.0\r\n${H}Connection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n`, '200 closed',
        'the length is said; the connection closes as with Node.js, so that nothing behind a chunked body of HTTP/1.0 is read (RFC 9112 6.1)'],
    ['1.0 HEAD', 'HEAD /echo HTTP/1.0\r\n\r\n', '200 closed', 'the length is said'],
    ['1.0 Expect: 100-continue', `POST /echo HTTP/1.0\r\n${H}Expect: 100-continue\r\nContent-Length: 3\r\n\r\nabc`, '200 closed',
        'the length is said; no 100 Continue goes to HTTP/1.0 (RFC 9110 10.1.1), as with Node.js'],
    ['1.0 with a field line without a colon', 'GET /echo HTTP/1.0\r\nHost\r\n\r\n', '400 closed'],
    ['HTTP/1.2', get('/echo', '', '1.2'), '400 closed'],
    ['HTTP/2.0', get('/echo', '', '2.0'), '400 closed', 'versions other than 1.0 and 1.1 are refused, as before; Node.js takes 2.0 and closes'],
);
notOnBun.set('1.0 keep-alive, length known', 'closes the connection after any answer to HTTP/1.0');
notOnBun.set('1.0 chunked request body', 'answers 400');
notOnBun.set('1.0 Expect: 100-continue', 'sends 100 Continue to HTTP/1.0');
for (const name of ['HTTP/1.2', 'HTTP/2.0']) notOnBun.set(name, 'answers 505');

/* the size of the head */
cases.push(
    ['head of 16384 bytes', sized(16384), '200 open'],
    ['head of 16400 bytes', sized(16400), '431 closed', 'uWS counts every byte of the head, Node.js only the URL, the names and the values'],
    ['head of 16420 bytes', sized(16420), '431 closed'],
    ['head of 70000 bytes', sized(70000), '431 closed'],
    ['URL of 16000 bytes', get('/' + 'u'.repeat(16000)), '200 open'],
    ['URL of 17000 bytes', get('/' + 'u'.repeat(17000)), '431 closed'],
    ['1000 headers', get('/echo', headers(999)), '200 open'],
    ['1001 headers', get('/echo', headers(1000)), '431 closed'],
    ['Host behind 900 headers', `GET /echo HTTP/1.1\r\n${headers(900)}${H}\r\n`, '200 open'],
    ['head over the limit in pieces', [`GET /echo HTTP/1.1\r\n${H}X: `, 'v'.repeat(9000), 'v'.repeat(9000), '\r\n\r\n'], '431 closed'],
);
for (const name of ['1000 headers', 'Host behind 900 headers']) notOnBun.set(name, 'answers 431');

/* the request target */
cases.push(
    ['absolute URL', get('http://example.com/path?x=1'), '200 open'],
    ['absolute URL without a path', get('http://example.com'), '200 open'],
    ['absolute URL with a query only', get('http://example.com?x=1'), '200 open'],
    ['absolute URL, https, upper case', get('HTTPS://example.com/p'), '200 open'],
    ['absolute URL with userinfo and port', get('http://u:p@example.com:8080/p'), '200 open'],
    ['absolute URL in pieces', ['GET http:', '//example.com/p HTTP/1.1\r\nHost: x\r\n\r\n'], '200 open'],
    ['absolute URL, empty Host', 'GET http://example.com/p HTTP/1.1\r\nHost:\r\n\r\n', '200 open'],
    ['absolute URL without Host', 'GET http://example.com/p HTTP/1.1\r\n\r\n', '400 closed'],
    ['OPTIONS *', 'OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n', '200 open'],
    ['OPTIONS * in pieces', ['OPTIONS *', ' HTTP/1.1\r\nHost: x\r\n\r\n'], '200 open'],
    ['GET *', get('*'), '400 closed', '* is the target of OPTIONS alone (RFC 9112 3.2.4); Node.js takes it'],
    ['scheme with a hyphen', get('ht-tp://example.com/p'), '400 closed'],
    ['one slash', get('http:/example.com/p'), '400 closed'],
    ['absolute URL with < in its host', get('http://exa<mple.com/p'), '400 closed'],
    ['no slash', get('noslash'), '400 closed'],
    ['empty Host', 'GET /echo HTTP/1.1\r\nHost:\r\n\r\n', '200 open'],
    ['no Host', 'GET /echo HTTP/1.1\r\n\r\n', '400 closed'],
    ['no Host, HEAD', 'HEAD /echo HTTP/1.1\r\n\r\n', '400 closed'],
    ['no Host, a body', 'POST /echo HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello', '400 closed'],
    ['no Host behind an answer', get('/echo') + 'GET /echo HTTP/1.1\r\n\r\n', '200 400 closed'],
    ['two Host', 'GET /echo HTTP/1.1\r\nHost: x\r\nHost: y\r\n\r\n', '400 closed', 'a repeated Host is refused, as before (RFC 9112 3.2); Node.js takes the first'],
);
for (const name of ['OPTIONS *', 'OPTIONS * in pieces']) notOnBun.set(name, 'answers 400');
notOnBun.set('absolute URL with < in its host', 'takes it');
notOnBun.set('two Host', 'takes the first');

/* any value of Host */
cases.push(
    ['Host with a URL', 'GET /echo HTTP/1.1\r\nHost: http://example.com\r\n\r\n', '200 open'],
    ['Host with spaces and , @ ? #', 'GET /echo HTTP/1.1\r\nHost: a b,c@d?e#f\r\n\r\n', '200 open'],
);

/* the framing of responses */
cases.push(
    ['Transfer-Encoding of the app', get('/te'), '200 open'],
    ['Content-Length of the app', get('/cl'), '200 open'],
    ['Content-Length of the app, then write', get('/cl-write'), '200 open'],
    ['204 with a body', get('/204') + get('/echo'), '204 200 open'],
    ['304 with a body', get('/304') + get('/echo'), '304 200 open'],
    ['304 with the length of the 200', get('/304-length'), '304 open'],
    ['HEAD', 'HEAD /echo HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open', 'the length of the body is said, as for GET (RFC 9110 9.3.2)'],
    ['HEAD, written in parts', 'HEAD /head-write HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['HEAD, Transfer-Encoding of the app', 'HEAD /te HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['1.0 keep-alive, length set', get('/cl', 'Connection: keep-alive\r\n', '1.0'), '200 open'],
    ['1.0 Transfer-Encoding of the app', get('/te', 'Connection: keep-alive\r\n', '1.0'), '200 open',
        'HTTP/1.0 has no chunked coding: the header of the app is left out and the length is said; Node.js sends chunks'],
);
for (const name of ['1.0 keep-alive, length set', '1.0 Transfer-Encoding of the app']) notOnBun.set(name, 'closes the connection after any answer to HTTP/1.0');

/* the trailers of a response: behind chunks alone */
cases.push(
    ['trailers of the app', get('/trailers') + get('/echo'), '200 200 open'],
    ['trailers of the app behind no body', get('/trailers-alone') + get('/echo'), '200 200 open'],
    ['trailers of the app, none after all', get('/trailers-none') + get('/echo'), '200 200 open'],
    ['trailers of the app, Content-Length of the app', get('/trailers-length') + get('/echo'), '200 200 open'],
    ['trailers of the app in a 204', get('/trailers-204') + get('/echo'), '204 200 open'],
    ['trailers of the app to HEAD', 'HEAD /trailers HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['trailers of the app to HEAD, behind no body', 'HEAD /trailers-alone HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['trailers of the app, then closed', get('/trailers', 'Connection: close\r\n'), '200 closed'],
    ['1.0 trailers of the app', get('/trailers', '', '1.0'), '200 closed', 'the length is said, Node.js ends the body by closing'],
);

/* the raw API: a listen socket closed twice, after a turn of the loop, and after its app was closed; an HTTP/3 app
 * without the options it does not need */
checks.push(['a listen socket closed twice', ({ app }) => new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => {
    uWS.us_listen_socket_close(token);
    uWS.us_listen_socket_close(token);
    setImmediate(() => {
        uWS.us_listen_socket_close(token);
        resolve(uWS.us_socket_local_port(token) === -1 ? '' : '  it still has a port');
    });
}))]);
checks.push(['a listen socket closed after its app', () => {
    const app = uWS.App();
    return new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => {
        app.close();
        setImmediate(() => {
            uWS.us_listen_socket_close(token);
            resolve('');
        });
    }));
}]);
checks.push(['an HTTP/3 app without the options it does not need', () => (typeof uWS.H3App() === 'object' ? '' : '  no app')]);
notOnBun.set('an HTTP/3 app without the options it does not need', 'src/bun.js has no H3App');

/* answers that a client does not read: a request waits for the answer in front of it to be sent */
checks.push(['answers that are not read are not kept', async ({ uwsPort, served }) => {
    const requests = 40000;
    const socket = net.connect(uwsPort, '127.0.0.1').on('error', () => {});
    socket.pause();
    await new Promise((resolve) => socket.on('connect', resolve));
    served.count = 0;
    socket.write(get('/big').repeat(requests));
    for (let last = -1; last !== served.count; await new Promise((resolve) => setTimeout(resolve, 200))) last = served.count;
    socket.destroy();
    return served.count < requests / 4 ? '' : `  ${served.count} of ${requests} served`;
}]);

/* the framing of requests, checked before a handler sees the request */
cases.push(
    ['Content-Length: 5a', post('/early', 'Content-Length: 5a\r\n', 'hello'), '400 closed'],
    ['Content-Length: +5', post('/early', 'Content-Length: +5\r\n', 'hello'), '400 closed'],
    ['Content-Length: 5,5', post('/early', 'Content-Length: 5,5\r\n', 'hello'), '400 closed'],
    ['two different Content-Length', post('/early', 'Content-Length: 5\r\nContent-Length: 6\r\n', 'hello!'), '400 closed'],
    ['Content-Length and Transfer-Encoding', post('/echo', 'Content-Length: 3\r\nTransfer-Encoding: chunked\r\n', '0\r\n\r\n'), '400 closed'],
    ['Transfer-Encoding: xchunked', post('/early', 'Transfer-Encoding: xchunked\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed',
        'refused before a handler sees it (RFC 9112 6.3); Node.js answers from the handler, then refuses the body'],
    ['Transfer-Encoding: chunked, chunked', post('/early', 'Transfer-Encoding: chunked, chunked\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed',
        'chunked is applied once (RFC 9112 6.1); Node.js takes it'],
    ['Transfer-Encoding: chunked, identity', post('/early', 'Transfer-Encoding: chunked, identity\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed',
        'refused before a handler sees it (RFC 9112 6.3); Node.js answers from the handler, then refuses the body'],
    ['two Transfer-Encoding', post('/early', 'Transfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed',
        'refused before a handler sees it (RFC 9112 6.3); Node.js answers from the handler, then refuses the body'],
    ['Transfer-Encoding: gzip, CHUNKED', post('/echo', 'Transfer-Encoding: gzip, CHUNKED\r\n', '5\r\nhello\r\n0\r\n\r\n'), '200 open'],
    ['Transfer-Encoding: gzip', post('/echo', 'Transfer-Encoding: gzip\r\n', 'abc'), '400 closed'],
    ['a LF alone behind a chunk size', chunked('5\nhello\r\n0\r\n\r\n'), '400 closed'],
    ['a LF alone behind a chunk', chunked('5\r\nhello\n0\r\n\r\n'), '400 closed'],
    ['a LF alone behind the last chunk', chunked('0\n\n'), '400 closed'],
    ['a chunk without a size', chunked('\r\n\r\n'), '400 closed'],
    ['a chunk extension without a size', chunked(';a=b\r\n\r\n'), '400 closed'],
    ['a chunk size in hexadecimal letters', chunked('A\r\n0123456789\r\n0\r\n\r\n'), '200 open'],
    ['a chunk size that is no number', chunked('g\r\nhello\r\n0\r\n\r\n'), '400 closed'],
    ['a chunk extension', chunked('5;name="va;lue"\r\nhello\r\n0\r\n\r\n'), '200 open'],
    ['a trailer without a colon', chunked('0\r\nno colon\r\n\r\n'), '400 closed'],
    ['a trailer with a space in its name', chunked('0\r\na b: c\r\n\r\n'), '400 closed'],
    ['a trailer with a NUL', chunked('0\r\na: \0\r\n\r\n'), '400 closed'],
    ['a trailer folded', chunked('0\r\na: b\r\n c\r\n\r\n'), '400 closed'],
    ['a CR alone in a value', `GET /echo HTTP/1.1\r\n${H}X: a\rb\r\n\r\n`, '400 closed'],
    ['trailers', chunked('3\r\nabc\r\n0\r\nX-Sum: 1 \r\nx-sum:\t2\r\nEmpty:\r\nHost: other\r\n\r\n') + get('/echo'), '200 200 open'],
    ['trailers in pieces', [chunked('3\r\nabc\r\n0\r'), '\nX-Su', 'm: 1', '\r', '\na: ', 'b\r\n\r', '\n' + get('/echo')], '200 200 open'],
    ['trailers behind a slow one', get('/slow') + chunked('0\r\na: b\r\n\r\n') + get('/echo'), '200*3 open'],
    ['1000 trailers', chunked(`0\r\n${headers(1000)}\r\n`), '200 open'],
    ['1001 trailers', chunked(`0\r\n${headers(1001)}\r\n`), '431 closed'],
    ['trailers of 16 kB', chunked(`0\r\na: ${'b'.repeat(16384 - 7)}\r\n\r\n`), '200 open'],
    ['trailers of more than that', chunked(`0\r\na: ${'b'.repeat(16384)}\r\n\r\n`), '431 closed'],
    ['trailers of more than that in pieces', [chunked(`0\r\na: ${'b'.repeat(9000)}`), 'b'.repeat(9000), 'b\r\n\r\n'], '431 closed'],
    ['Content-Length in the trailers', chunked('0\r\nContent-Length: 3\r\n\r\n') + get('/echo'), '400 closed'],
    ['Transfer-Encoding in the trailers', chunked('0\r\nTransfer-Encoding: chunked\r\n\r\n'), '400 closed'],
    ['DEL in a trailer', chunked('0\r\na: b\x7f\r\n\r\n'), '400 closed'],
);
for (const name of ['trailers', 'trailers in pieces', 'trailers behind a slow one', '1000 trailers', '1001 trailers', 'trailers of 16 kB', 'trailers of more than that',
    'trailers of more than that in pieces', 'Content-Length in the trailers', 'Transfer-Encoding in the trailers', 'DEL in a trailer']) {
    notOnBun.set(name, 'reads no trailers: they are the next request, which is refused');
}
for (const name of ['a trailer without a colon', 'a trailer with a space in its name', 'a trailer with a NUL', 'a trailer folded']) {
    notOnBun.set(name, 'answers the request before it reads the trailers, then refuses them');
}
notOnBun.set('Transfer-Encoding: gzip, CHUNKED', 'answers 400');

checks.push(['req.onData gives the trailers too, also behind the response, and no third argument without any', async ({ app, uwsPort }) => {
    const calls = [];
    app.post('/trailers', (res, req) => {
        res.end('early');
        req.onData((chunk, ...rest) => calls.push([chunk.byteLength, ...rest]));
    });
    await send(uwsPort, chunked('3\r\nabc\r\n0\r\nX-Sum: 1\r\n\r\n', '/trailers') + chunked('3\r\nabc\r\n0\r\n\r\n', '/trailers'));
    const actual = JSON.stringify(calls);
    return actual === '[[3,false],[0,true,["X-Sum","1"]],[3,false],[0,true]]' ? undefined : `  it gave ${actual}`;
}]);
notOnBun.set('req.onData gives the trailers too, also behind the response, and no third argument without any', 'reads no trailers');

/* a request line that cannot become one, and what a chunk may say in its extension */
cases.push(
    ['a request line of one word', 'GARBAGE\r\n\r\n', '400 closed'],
    ['a request line of one word, its LF in the next read', ['GARBAGE\r', '\n\r\n'], '400 closed'],
    ['a request line without a version', `GET /echo\r\n${H}\r\n`, '400 closed', 'HTTP/0.9 is refused as a version; Node.js takes it and closes'],
    ['a chunk extension of 16384 bytes', chunked(`5;${'a'.repeat(16384)}\r\nhello\r\n0\r\n\r\n`), '200 open'],
    ['a chunk extension of 16385 bytes', chunked(`5;${'a'.repeat(16385)}\r\nhello\r\n0\r\n\r\n`), '413 closed'],
    ['a chunk extension too long in pieces', [chunked(`5;${'a'.repeat(9000)}`), 'a'.repeat(9000), '\r\nhello\r\n0\r\n\r\n'], '413 closed'],
    ['a chunk extension too long on the last chunk', chunked(`5\r\nhello\r\n0;${'a'.repeat(17000)}\r\n\r\n`), '413 closed'],
    ['long chunk extensions, each below the limit', chunked(`5;${'a'.repeat(9000)}\r\nhello\r\n`.repeat(3) + '0\r\n\r\n'), '200 open'],
);
notOnBun.set('a request line without a version', 'answers 505');
notOnBun.set('a chunk extension of 16384 bytes', 'takes one byte less');

/* a client that shuts its side down: in the middle of a request it still reads the 400 */
cases.push(
    ['an end behind a whole request', [get('/echo'), END], '200 closed'],
    ['an end behind nothing', [END], 'closed'],
    ['an end behind empty lines', ['\r\n\r\n', END], 'closed'],
    ['an end in a head', ['GET /echo HT', END], '400 closed'],
    ['an end in a head behind an answer', [get('/echo') + 'GET /echo HTTP/1.1\r\nHo', END], '200 400 closed'],
    ['an end in a body', [post('/echo', 'Content-Length: 50\r\n', 'short'), END], '400 closed'],
    ['an end in a body answered before it came', [post('/early', 'Content-Length: 50\r\n', 'short'), END], '200 400 closed'],
    ['an end in a chunk', [chunked('5\r\nhel'), END], '400 closed'],
    ['an end in a trailer section', [chunked('5\r\nhello\r\n0\r\nX-A: b\r\n'), END], '400 closed'],
    ['an end in front of the last chunk', [chunked('5\r\nhello\r\n'), END], '400 closed'],
);
for (const name of ['an end in a head', 'an end in a head behind an answer', 'an end in a body', 'an end in a body answered before it came',
    'an end in a chunk', 'an end in a trailer section', 'an end in front of the last chunk']) {
    notOnBun.set(name, 'closes the connection');
}
notOnBun.set('an end behind empty lines', 'answers 400');

/* what stays refused */
cases.push(
    ['Transfer-Encoding not ending with chunked', post('/echo', 'Transfer-Encoding: chunked, gzip\r\n', 'abc'), '400 closed'],
    ['bare LF', `GET /echo HTTP/1.1\n${H}\r\n`, '400 closed'],
    ['space before the colon', `GET /echo HTTP/1.1\r\n${H}X : y\r\n\r\n`, '400 closed'],
    ['obs-fold', `GET /echo HTTP/1.1\r\n${H}X: y\r\n z\r\n\r\n`, '400 closed'],
    ['control character in a value', `GET /echo HTTP/1.1\r\n${H}X: a\x01b\r\n\r\n`, '400 closed'],
);
notOnBun.set('bare LF', 'answers 505');

/* empty lines in front of a request line, the method, DEL in a field value */
cases.push(
    ['empty lines before the request line', '\r\n\r\n' + get('/echo'), '200 open'],
    ['an empty line in a packet of its own before the request line', ['\r\n', get('/echo')], '200 open'],
    ['a method that is no token', 'G(T /echo HTTP/1.1\r\nHost: x\r\n\r\n', '400 closed'],
    ['no method', ' /echo HTTP/1.1\r\nHost: x\r\n\r\n', '400 closed'],
    ['a method that is a token Node.js does not know', 'FOO /echo HTTP/1.1\r\nHost: x\r\n\r\n', '200 open',
        'any token is a method (RFC 9110 9.1); Node.js takes only the methods it knows'],
    ['DEL in a header value', 'GET /echo HTTP/1.1\r\nHost: x\r\nX: a\x7fb\r\n\r\n', '400 closed'],
    ['DEL in a long header value', `GET /echo HTTP/1.1\r\nHost: x\r\nX: ${'a'.repeat(40)}\x7f\r\n\r\n`, '400 closed'],
);

notOnBun.set('empty lines before the request line', 'answers 400');
notOnBun.set('an empty line in a packet of its own before the request line', 'answers 400');
notOnBun.set('a method that is a token Node.js does not know', 'closes the connection without an answer: it passes on only the methods it knows');
notOnBun.set('DEL in a header value', 'takes it');
notOnBun.set('DEL in a long header value', 'takes it');

/* ---- sending ---- */

/* What came back, and whether the connection was closed, once nothing more came for a while */
function send(port, request) {
    const parts = Array.isArray(request) ? request : [request];
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        socket.setNoDelay(true);
        let data = '';
        let idle = null;
        let done = false;
        const finish = (closed) => {
            if (done) return;
            done = true;
            clearTimeout(idle);
            socket.destroy();
            resolve({ data, closed });
        };
        const wait = () => {
            clearTimeout(idle);
            idle = setTimeout(() => finish(false), 200);
        };
        socket.on('data', (chunk) => {
            data += chunk.toString('latin1');
            wait();
        });
        socket.on('close', () => finish(true));
        socket.on('error', () => finish(true));
        socket.on('connect', async () => {
            for (const part of parts) {
                if (part === END) socket.end();
                else socket.write(part, 'latin1');
                await new Promise((r) => setTimeout(r, 5));
            }
            wait();
        });
    });
}

const tidy = (data) => data.replace(/^(Date|Connection|Keep-Alive): .*\r\n/gim, '');
const outcome = ({ data, closed }) => [...data.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => match[1]).concat(closed ? 'closed' : 'open').join(' ');
const expanded = (expect) => expect.replace(/(\d{3})\*(\d+)/g, (_, status, times) => Array(Number(times)).fill(status).join(' '));

function report(name, ok, message) {
    if (ok) return;
    failures++;
    console.error(`Test failed: ${name}\n${message}`);
}

async function main() {
    const served = { count: 0 };
    const app = uwsApp(served);
    const uwsPort = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
    const server = isBun ? null : nodeServer();
    const nodePort = server && await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

    let checked = 0;
    let same = 0;
    const batch = 16;
    for (let i = 0; i < cases.length; i += batch) {
        await Promise.all(cases.slice(i, i + batch).map(async ([name, request, expect, why]) => {
            if (isBun && notOnBun.has(name)) return;
            const u = await send(uwsPort, request);
            checked++;
            report(name, outcome(u) === expanded(expect), `  expected ${expect}${why ? ` (${why})` : ''}\n  actual   ${outcome(u)}`);
            /* on Windows node:http closes while the head still comes in, and the reset loses its 431 */
            if (why || isBun || (process.platform === 'win32' && name === 'head of 70000 bytes')) return;
            const n = await send(nodePort, request);
            const ok = tidy(u.data) === tidy(n.data) && u.closed === n.closed;
            if (ok) same++;
            report(name, ok, `  node:http ${JSON.stringify(tidy(n.data).slice(0, 400))} ${n.closed ? 'closed' : 'open'}\n  uWS       ${JSON.stringify(tidy(u.data).slice(0, 400))} ${u.closed ? 'closed' : 'open'}`);
        }));
    }

    for (const [name, check] of checks) {
        if (isBun && notOnBun.has(name)) continue;
        const failed = await check({ app, uwsPort, served });
        checked++;
        report(name, !failed, failed);
    }

    app.close();
    if (server) server.close();
    const differences = cases.filter((c) => c[3]).length;
    console.log(isBun
        ? `protocol (bun): ${checked} checked, ${notOnBun.size} left out as Bun.serve answers them otherwise, ${failures} failed`
        : `protocol: ${checked} checked, ${same} cases byte for byte as node:http, ${differences} different on purpose, ${failures} failed`);
    process.exit(failures ? 1 : 0);
}

main();
