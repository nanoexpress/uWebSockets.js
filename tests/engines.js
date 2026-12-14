/* What an app sees of a request, a response and a WebSocket has to be the same with the addon on
 * Node.js and with src/bun.js on Bun. Run with both: node engines.js, bun engines.js */
const uWS = require('../dist/index.js');
const http = require('http');
const WebSocket = require('ws');

const port = 9006;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

function request(method, path, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, rawHeaders: response.rawHeaders, body: Buffer.concat(chunks) }));
        }).on('error', reject);
        if (Array.isArray(body)) {
            /* chunked, no content-length */
            for (const chunk of body) req.write(chunk);
            req.end();
        } else {
            req.end(body);
        }
    });
}

const big = Buffer.alloc(3 * 1024 * 1024);
for (let i = 0; i < big.length; i++) big[i] = i % 251;

let aborted = 0;
let wsClosed;
const decoder = new TextDecoder();

/* the body of a request, as its chunks come */
function readBody(res, cb) {
    const chunks = [];
    res.onData((chunk, isLast) => {
        chunks.push(Buffer.from(chunk.slice(0)));
        if (isLast) cb(Buffer.concat(chunks));
    });
}

/* Routing: which handlers a url gets and in which order. On Bun some patterns are matched by Bun and
 * some by the router of src/bun.js, the answer has to be that of the addon either way */
const routed = (name) => (res, req) => {
    res.end(JSON.stringify([...(req.trail || []), name, req.getUrl(), req.getParameter(0), req.getQuery() ?? 'no query']));
};
const passing = (name) => (res, req) => {
    (req.trail ??= []).push(`${name}(${req.getParameter(0)})`);
    req.setYield(true);
};

const app = uWS.App().use('/r/*', (res, req) => {
    (req.trail ??= []).push('use');
}).use('/r/:kind/*', (res, req) => {
    req.trail.push(`use:${req.getParameter(0)}`);
}).use('/r/admin/*', (res, req) => {
    req.trail.push('use admin');
}).get('/r/static', routed('static'))
    .get('/r/users/me', routed('me'))
    .get('/r/users/:id', routed('user'))
    .get('/r/items/:id', routed('item'))
    .get('/r/items/:id/parts/:part', (res, req) => res.end(`${req.getParameter(0)} ${req.getParameter('part')} ${req.getParameter(1)}`))
    .get('/r/files/*', routed('files'))
    .get('/pass/:id', passing('first'))
    .get('/pass/*', passing('second'))
    .any('/pass/:id', routed('any after pass'))
    .get('/r/*', routed('get wildcard'))
    .any('/r/any', routed('any'))
    .post('/r/static', routed('post static'))
    .get('/request/:first/:second', (res, req) => {
    const headers = [];
    req.forEach((key, value) => { if (key.startsWith('x-')) headers.push(`${key}=${value}`); });
    res.end(JSON.stringify({
        url: req.getUrl(), caseSensitive: req.getCaseSensitiveMethod(), method: req.getMethod(), query: req.getQuery(),
        a: req.getQuery('a'), none: req.getQuery('none'), byIndex: req.getParameter(1), byName: req.getParameter('first'),
        noParameter: req.getParameter(5), header: req.getHeader('x-one'), noHeader: req.getHeader('x-none'), headers,
    }));
}).get('/response', (res) => {
    res.writeStatus('418 I am a teapot').writeHeader('set-cookie', 'a=1').writeHeader('set-cookie', 'b=2')
        .writeHeader('content-type', 'application/json').end(new TextEncoder().encode('{"ok":true}'));
}).get('/empty', (res) => {
    res.writeStatus('204 No Content').end();
}).get('/later', (res) => {
    res.onAborted(() => {});
    setTimeout(() => res.cork(() => res.writeHeader('x-late', 'yes').end('later')), 10);
}).get('/address', (res) => {
    res.end(decoder.decode(res.getRemoteAddressAsText()));
}).post('/echo', (res) => {
    res.onAborted(() => {});
    readBody(res, (body) => res.cork(() => res.end(body)));
}).post('/collect', (res) => {
    res.onAborted(() => {});
    res.collectBody(1024, (body) => res.cork(() => res.end(body === null ? 'too large' : body)));
}).get('/write', (res) => {
    res.write('one ');
    res.write(new TextEncoder().encode('two '));
    res.end('three');
}).get('/try-end', (res) => {
    /* a file sent the way the examples do it: try, and go on from the offset when it is writable again */
    res.onAborted(() => {});
    const step = 64 * 1024;
    const send = () => {
        for (;;) {
            const offset = res.getWriteOffset();
            const [ok, done] = res.tryEnd(big.subarray(offset, offset + step), big.length);
            if (done) return true;
            if (!ok) return false;
        }
    };
    if (!send()) {
        res.onWritable(() => send());
    }
}).get('/try-end-whole', (res) => {
    res.tryEnd('whole', 5);
}).get('/abort', (res) => {
    res.onAborted(() => { aborted++; });
}).ws('/ws', {
    open: (ws) => {
        ws.subscribe('room');
        ws.send(JSON.stringify({ subscribed: ws.isSubscribed('room'), topics: ws.getTopics(), userData: ws.getUserData() === ws }));
    },
    message: (ws, message, isBinary) => {
        const said = decoder.decode(message);
        if (said === 'publish') {
            app.publish('room', 'published', false);
        } else if (said === 'end') {
            ws.end(4000, 'bye');
        } else {
            ws.send(message, isBinary);
        }
    },
    close: (ws, code, message) => {
        let after = 'no throw';
        try {
            ws.send('x');
        } catch (e) {
            after = e.message;
        }
        wsClosed = `${code} ${decoder.decode(message)} ${after}`;
    },
});

/* Parity: what the addon does where Bun on its own would do otherwise */
app.get('/parity/:first/:second', (res, req) => {
    res.end(JSON.stringify([req.getHeader('X-One'), req.getHeader('x one'), req.getParameter(1.5), req.getParameter(NaN)]));
}).get('/parity-walked/:a/:a', (res, req) => {
    res.end(JSON.stringify([req.getParameter(1.5), req.getParameter(0)]));
}).get('/parity-head/:id', (res) => res.end('get')).head('/parity-head/me', (res) => res.end());

/* the status line only: the addon sends a body with an answer to HEAD, which http.request() takes for an error */
function statusLine(method, path) {
    return new Promise((resolve, reject) => {
        let answer = '';
        const socket = require('net').connect(port, '127.0.0.1', () => socket.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
        socket.on('data', (chunk) => { answer += chunk.toString('latin1'); });
        socket.on('close', () => resolve(answer.slice(0, answer.indexOf('\r\n')))).on('error', reject);
    });
}

async function parity() {
    /* no HEAD route for the url: Bun would answer with the GET one */
    check('parity: HEAD where only GET has a route', (await statusLine('HEAD', '/parity-head/x')).split(' ')[1], '404');
    check('parity: HEAD where it has a route', (await statusLine('HEAD', '/parity-head/me')).split(' ')[1], '200');
    const read = async (path) => (await request('GET', path, undefined, { 'X-One': '1' })).body.toString();
    check('parity: getHeader() with a key not in lower case, or no header name; getParameter() of a fraction, of NaN',
        await read('/parity/one/two'), '["","","two","one"]');
    check('parity: getParameter() of a fraction, on a pattern Bun does not match', await read('/parity-walked/one/two'), '["two","one"]');
}

async function routing() {
    const at = async (path, method = 'GET') => {
        const response = await request(method, path);
        return response.status === 200 ? response.body.toString() : String(response.status);
    };
    const expected = [
        ['/r/static', '["use","static","/r/static","","no query"]'],
        ['/r/static?a=1', '["use","static","/r/static","","a=1"]'],
        ['/r/static?', '["use","static","/r/static","",""]'],
        ['/r/static/', '["use","use:static","get wildcard","/r/static/","","no query"]'],
        ['/r/static', '["use","post static","/r/static","","no query"]', 'POST'],
        ['/r/users/me', '["use","use:users","me","/r/users/me","","no query"]'],
        ['/r/users/7', '["use","use:users","user","/r/users/7","7","no query"]'],
        ['/r/users/x%20y?q', '["use","use:users","user","/r/users/x%20y","x%20y","q"]'],
        ['/r/users/', '["use","use:users","get wildcard","/r/users/","","no query"]'],
        ['/r/items/9', '["use","use:items","item","/r/items/9","9","no query"]'],
        ['/r/items/9/parts/3', '9 3 3'],
        ['/r/files/a/b/c.txt', '["use","use:files","files","/r/files/a/b/c.txt","","no query"]'],
        ['/r/admin/x', '["use","use:admin","use admin","get wildcard","/r/admin/x","","no query"]'],
        /* handlers that yield: the next one of the method, then those of any() */
        ['/pass/5', '["first(5)","second()","any after pass","/pass/5","5","no query"]'],
        /* a method route before an any route, however specific that is */
        ['/r/any', '["use","get wildcard","/r/any","","no query"]'],
        ['/r/any', '["use","any","/r/any","","no query"]', 'POST'],
        ['/r/static', '404', 'PUT'],
        ['/r', '404'],
    ];
    for (const [path, answer, method] of expected) {
        check(`routing: ${method || 'GET'} ${path}`, await at(path, method), answer);
    }

    /* a route added while it listens, more specific than what answered before */
    app.get('/r/late/:id', routed('late'));
    check('routing: a route added later', await at('/r/late/1'), '["use","use:late","late","/r/late/1","1","no query"]');
    app.use('/r/late/*', (res, req) => {
        req.trail.push('use late');
    });
    check('routing: a use() added later', await at('/r/late/1'), '["use","use:late","use late","late","/r/late/1","1","no query"]');
}

async function run() {
    await routing();

    const r = JSON.parse((await request('GET', '/request/one/two?a=1&b=%20x', undefined, { 'X-One': '1', 'X-Two': '2' })).body);
    check('request', JSON.stringify(r), JSON.stringify({
        url: '/request/one/two', caseSensitive: 'GET', method: 'get', query: 'a=1&b=%20x', a: '1', byIndex: 'two', byName: 'one',
        noParameter: '', header: '1', noHeader: '', headers: ['x-one=1', 'x-two=2'],
    }));

    const response = await request('GET', '/response');
    check('response: status, body', `${response.status} ${response.body}`, '418 {"ok":true}');
    check('response: a header written twice is sent twice', JSON.stringify(response.headers['set-cookie']), '["a=1","b=2"]');
    check('response: content-type', response.headers['content-type'], 'application/json');
    check('response: no body', (await request('GET', '/empty')).status, 204);

    const later = await request('GET', '/later');
    check('response: after the handler returned', `${later.body} ${later.headers['x-late']}`, 'later yes');
    check('response: remote address', (await request('GET', '/address')).body.toString(), '0000:0000:0000:0000:0000:ffff:7f00:0001');

    check('body: none', (await request('POST', '/echo')).body.length, 0);
    check('body: small', (await request('POST', '/echo', 'hello')).body.toString(), 'hello');
    check('body: large', (await request('POST', '/echo', big)).body.equals(big), true);
    check('body: chunked', (await request('POST', '/echo', ['one ', 'two ', 'three'])).body.toString(), 'one two three');
    check('body: collected', (await request('POST', '/collect', 'hello')).body.toString(), 'hello');
    check('body: collected, over the limit', (await request('POST', '/collect', Buffer.alloc(2048))).body.toString(), 'too large');

    check('write: chunks', (await request('GET', '/write')).body.toString(), 'one two three');
    const sent = await request('GET', '/try-end');
    check('tryEnd: all of it, in order', sent.body.equals(big), true);
    /* Bun sends a body that comes in pieces chunked */
    check('tryEnd: content-length', sent.headers['content-length'], process.versions.bun ? undefined : String(big.length));
    const whole = await request('GET', '/try-end-whole');
    check('tryEnd: the whole body at once', `${whole.body} ${whole.headers['content-length']}`, 'whole 5');

    /* a client that reads slowly: backpressure, onWritable */
    const slow = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/try-end', agent: false }, (response) => {
            const chunks = [];
            response.pause();
            setTimeout(() => response.resume(), 300);
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks)));
        }).on('error', reject);
    });
    check('tryEnd: to a slow client', slow.equals(big), true);

    await new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/abort', agent: false }, () => {});
        req.on('error', resolve);
        setTimeout(() => req.destroy(), 50);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    check('onAborted: called once when the client goes', aborted, 1);

    const messages = [];
    await new Promise((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        client.on('message', (data, isBinary) => {
            messages.push(`${isBinary ? 'binary' : 'text'}:${data}`);
            if (messages.length === 1) client.send('echo');
            if (messages.length === 2) client.send(Buffer.from('bytes'));
            if (messages.length === 3) client.send('publish');
            if (messages.length === 4) client.send('end');
        });
        client.on('close', (code, reason) => {
            messages.push(`closed:${code} ${reason}`);
            setTimeout(resolve, 50);
        });
        client.on('error', reject);
    });
    check('ws: messages', messages.join(' | '),
        'text:{"subscribed":true,"topics":["room"],"userData":true} | text:echo | binary:bytes | text:published | closed:4000 bye');
    check('ws: close handler', wsClosed, '4000 bye Invalid access of closed uWS.WebSocket/SSLWebSocket.');

    await parity();
}

app.listen(port, async (token) => {
    if (!token) {
        console.error('Failed to listen to port', port);
        process.exit(1);
    }
    check('listen: port', uWS.us_socket_local_port(token), port);
    await run();
    uWS.us_listen_socket_close(token);

    if (failures) {
        console.error(`\n${failures} engine test(s) failed`);
        process.exit(1);
    }
    console.log('\nAll engine tests passed');
    process.exit(0);
});
