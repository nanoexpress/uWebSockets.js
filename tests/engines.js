/* What an app sees of a request, a response and a WebSocket has to be the same with the addon on
 * Node.js and with src/bun.js on Bun. Run with both: node engines.js, bun engines.js */
const uWS = require('../dist/index.js');
const { AsyncLocalStorage } = require('async_hooks');
const http = require('http');
const net = require('net');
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

/* waits for what the server is to see, for 10 s at most */
async function eventually(seen) {
    for (const end = Date.now() + 10000; !seen() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
}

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
    await engineParity();
}

/* The wire: what a connection carries back for a request, until the server ends it */
function wire(request, toPort = port) {
    return new Promise((resolve) => {
        let received = '';
        const socket = net.connect(toPort, '127.0.0.1', () => socket.write(request));
        socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
        socket.on('error', () => {});
        socket.on('close', () => resolve(received));
        socket.setTimeout(20000, () => socket.destroy());
    });
}

async function ask(path, method = 'GET', headers = '', toPort = port) {
    const received = await wire(`${method} ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${headers}\r\n`, toPort);
    const end = received.indexOf('\r\n\r\n');
    const [status, ...lines] = received.slice(0, end).split('\r\n');
    const named = lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 2)]);
    return { status: status.split(' ')[1], headers: Object.fromEntries(named), body: received.slice(end + 4) };
}

/* what a call throws, or what it returns */
const outcome = (call) => {
    try {
        return call();
    } catch (e) {
        return e.message;
    }
};

const uncaught = () => new Promise((resolve) => process.once('uncaughtException', (e, origin) => resolve(`${origin}: ${e.message}`)));

let abortedInParts = 0;
const onServer = {};
const storage = new AsyncLocalStorage();
/* longer than what the kernel takes for a client that reads nothing */
const LONG = Buffer.alloc(16 * 1024 * 1024, 'long');
/* Windows takes the whole of a large write on loopback at once (its send buffer grows with what is written), so
 * nothing waits there for the client: what these check of a part that waits is not seen on Windows */
const KERNEL_HOLDS_BACK = process.platform !== 'win32';

app.any('/wire/status/:code', (res, req) => {
    res.writeStatus(`${req.getParameter(0)} Custom`).writeHeader('x-custom', 'yes').end('the body');
}).any('/wire/parts/:status', (res, req) => {
    const status = req.getParameter(0);
    res.onAborted(() => { abortedInParts++; });
    res.cork(() => res.writeStatus(`${status} Status`).write('one '));
    setTimeout(() => res.cork(() => res.end('two')), 20);
}).get('/wire/write', (res) => {
    res.write('one ');
    res.end('two');
}).get('/wire/begin', (res) => {
    res.beginWrite().end('one');
}).get('/wire/try-end', (res) => {
    res.onAborted(() => {});
    res.tryEnd('one ', 7);
    setTimeout(() => res.cork(() => res.tryEnd('two', 7)), 20);
}).get('/wire/total', (res) => {
    res.onAborted(() => {});
    res.tryEnd('one ', 100);
    res.tryEnd('two', 2000000);
}).get('/wire/last-part', (res) => {
    /* all that is left in one part, more than the kernel takes: the response waits for the client with it */
    const tried = onServer.lastPart = [];
    res.onAborted(() => { tried.push('aborted'); });
    const send = () => {
        const [ok, done] = res.tryEnd(LONG.subarray(res.getWriteOffset()), LONG.length);
        tried.push(done ? 'done' : 'waits');
        return ok;
    };
    res.onWritable(send);
    res.cork(() => {
        res.tryEnd(LONG.subarray(0, 1000), LONG.length);
        send();
    });
}).get('/wire/last-part-once', (res) => {
    /* as above, for an app whose onWritable() has nothing left to offer, as it never has on Node */
    res.onAborted(() => {});
    res.onWritable((offset) => (offset < LONG.length ? res.tryEnd(LONG.subarray(offset), LONG.length)[0] : true));
    res.cork(() => {
        res.tryEnd(LONG.subarray(0, 1000), LONG.length);
        res.tryEnd(LONG.subarray(res.getWriteOffset()), LONG.length);
    });
}).get('/wire/page', (res) => {
    res.end('\n<h1>page</h1>');
}).get('/wire/page-bytes', (res) => {
    res.end(new TextEncoder().encode('<h1>page</h1>'));
}).get('/wire/values', (res) => {
    res.writeHeader('x-text', 'café').writeHeader('x-bytes', new Uint8Array([0x63, 0xe9])).end();
}).get('/wire/lines', (res) => {
    outcome(() => res.writeHeader('x-lines', 'a\r\nx-more: b'));
    res.end('answered');
}).any('/wire/head', (res) => {
    res.endWithoutBody();
}).get('/wire/data', (res) => {
    const refused = outcome(() => res.end({}));
    res.end(refused);
}).get('/wire/shared', (res) => {
    const shared = new SharedArrayBuffer(2);
    new Uint8Array(shared).fill(120);
    res.writeHeader('x-none', undefined).writeHeader('x-shared', shared);
    res.tryEnd(shared, 4);
    res.tryEnd(shared, 4);
}).get('/wire/finished', (res) => {
    res.end();
    onServer.finished = ['close', 'cork', 'pause', 'resume', 'write', 'tryEnd', 'beginWrite', 'onData', 'onDataV2', 'getRemoteAddress', 'getRemotePort']
        .filter((method) => !String(outcome(() => res[method](() => {}, 1))).startsWith('uWS.HttpResponse must not be accessed'));
}).get('/wire/address', (res) => {
    res.end(JSON.stringify([res.getRemoteAddress(), res.getProxiedRemoteAddress()].map((address) => Buffer.from(address).toString('hex')).concat(res.getProxiedRemotePort())));
}).post('/wire/twice', (res) => {
    res.onAborted(() => {});
    res.onData(() => res.end('the first'));
    res.onData(() => res.end('the last'));
}).post('/wire/left', (res) => {
    const seen = [];
    res.onAborted(() => {});
    res.onDataV2((chunk, left) => {
        seen.push(`${chunk.byteLength}/${left}`);
        if (left === 0n) res.cork(() => res.end(seen.join(' ')));
    });
}).post('/wire/parts', (res) => {
    onServer.received = 0;
    res.onAborted(() => { onServer.received += ', aborted'; });
    res.onData((chunk, isLast) => {
        onServer.received += chunk.byteLength;
        if (isLast) res.cork(() => res.end(String(onServer.received)));
    });
}).post('/wire/whole', (res) => {
    res.onAborted(() => {});
    res.collectBody(1024, (body) => res.cork(() => res.end(body)));
}).post('/wire/store/:name', (res, req) => {
    const name = req.getParameter(0);
    res.onAborted(() => {});
    storage.run(name, () => res.onData(() => {
        const store = storage.getStore() ?? name;
        res.cork(() => res.end(store === name ? 'its own' : store));
    }));
}).post('/wire/throws', (res) => {
    res.onAborted(() => {});
    res.onData(() => { throw new Error('from onData'); });
}).post('/wire/limit', (res) => {
    res.onAborted(() => {});
    res.collectBody(1024, (body) => res.cork(() => res.end(String(body), true)));
}).get('/wire/upgrade', (res, req) => {
    res.end(outcome(() => res.upgrade({}, req.getHeader('sec-websocket-key'), '', '')));
}).any('/wire/late', (res) => {
    res.onAborted(() => {});
    setTimeout(() => res.cork(() => res.end('late')), 13000);
}).get('/wire/idle', (res) => {
    res.onAborted(() => {});
    res.cork(() => res.write('one '));
    setTimeout(() => res.cork(() => res.end('two')), 13000);
}).head('/wire/close', (res) => {
    res.close();
});

/* a WebSocket and its route, until it closes: what the client sends once open, what it gets, what the close handler is told */
function talk(path, behavior, first, toApp = app) {
    const seen = [];
    return new Promise((resolve, reject) => {
        toApp.ws(path, { ...behavior, close: (ws, code, reason) => { seen.push(`closed here:${code} ${decoder.decode(reason)}`.trim()); } });
        const client = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        client.on('open', () => first(client));
        client.on('message', (data, isBinary) => seen.push(`${isBinary ? 'binary' : 'text'}:${isBinary ? data.toString('hex') : data}`));
        client.on('close', (code) => setTimeout(() => resolve([...seen, `there:${code}`].join(' | ')), 50));
        client.on('error', () => {});
        setTimeout(() => reject(new Error(`${path} stays open`)), 10000).unref();
    });
}

/* src/bun.js has to do these itself: what Bun does by default is something else */
async function engineParity() {
    /* a connection that waits for the app is not closed, however long that takes */
    const slow = Promise.all([ask('/wire/late'), ask('/wire/idle'), wire('HEAD /wire/close HTTP/1.1\r\nHost: x\r\n\r\n')]);

    for (const code of ['600', '700', '999']) {
        const { status, headers, body } = await ask(`/wire/status/${code}`);
        check(`wire: the status ${code}`, `${status} ${headers['x-custom']} ${body}`, `${code} yes the body`);
    }

    const framing = async (path) => {
        const { headers, body } = await request('GET', path);
        return `${headers['content-length']} ${headers['transfer-encoding']} ${headers['content-type']} ${body}`.trim();
    };
    check('wire: write() and end()', await framing('/wire/write'), 'undefined chunked undefined one two');
    check('wire: beginWrite() and end()', await framing('/wire/begin'), 'undefined chunked undefined one');
    check('wire: tryEnd() in parts has the length', await framing('/wire/try-end'), '7 undefined undefined one two');
    const total = net.connect(port, '127.0.0.1', () => total.write('GET /wire/total HTTP/1.1\r\nHost: x\r\n\r\n'));
    check('wire: tryEnd() with another total has all parts', await new Promise((resolve) => {
        let received = '';
        total.on('data', (chunk) => {
            received += chunk;
            if (received.includes('two')) resolve(received.includes('one '));
        });
    }), true);
    total.destroy();
    const leaving = net.connect(port, '127.0.0.1', () => leaving.pause().write('GET /wire/last-part HTTP/1.1\r\nHost: x\r\n\r\n'));
    if (KERNEL_HOLDS_BACK) await eventually(() => onServer.lastPart?.includes('waits'));
    leaving.destroy();
    if (KERNEL_HOLDS_BACK) await eventually(() => onServer.lastPart.includes('aborted'));
    if (KERNEL_HOLDS_BACK) check('wire: a client that leaves while the last part of tryEnd() waits for it is an abort', `${onServer.lastPart[0]} ${onServer.lastPart.at(-1)}`, 'waits aborted');
    for (const path of ['/wire/last-part', '/wire/last-part-once']) {
        check(`wire: the last part of tryEnd() waits, then all of it has come: ${path}`, (await request('GET', path)).body.equals(LONG), true);
    }
    if (KERNEL_HOLDS_BACK) check('wire: tryEnd() is done once the last part went', `${onServer.lastPart[0]} ${onServer.lastPart.at(-1)}`, 'waits done');
    check('wire: a page without a content-type has none', await framing('/wire/page'), '14 undefined undefined \n<h1>page</h1>');
    check('wire: a page in bytes', await framing('/wire/page-bytes'), '13 undefined undefined <h1>page</h1>');

    const values = (await ask('/wire/values')).headers;
    check('wire: header values in UTF-8, bytes as they are', `${values['x-text']} ${values['x-bytes']}`, 'cafÃ© cé');

    check('wire: a line end in a header value', (await ask('/wire/lines')).body, 'answered');

    const head = (await ask('/wire/head', 'HEAD')).headers;
    check('wire: HEAD has a date, and no length it was not given', `${typeof head.date} ${head['content-length']}`, 'string undefined');
    for (const [method, status] of [['HEAD', '200'], ['GET', '204'], ['GET', '304']]) await ask(`/wire/parts/${status}`, method);
    check('wire: an answer without a body is not aborted', abortedInParts, 0);

    check('wire: what is no data is refused', (await ask('/wire/data')).body, 'Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
    const shared = await ask('/wire/shared');
    check('wire: shared memory is data, undefined is empty', `${shared.headers['x-none']} ${shared.headers['x-shared']} ${shared.body}`, ' xx xxxx');
    await ask('/wire/finished');
    check('wire: a response that is finished', onServer.finished.join(), '');
    check('wire: the address in bytes', (await ask('/wire/address')).body, '["00000000000000000000ffff7f000001","",0]');
    check('wire: upgrade() without the context', (await ask('/wire/upgrade')).body, 'Function requires at least 5 arguments.');

    const post = (path, headers, body) => wire(`POST ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${headers}\r\n\r\n${body}`).then((answer) => answer.slice(answer.indexOf('\r\n\r\n') + 4));
    check('wire: the last onData() counts', await post('/wire/twice', 'Content-Length: 4', 'body'), 'the last');
    check('wire: onDataV2()', await post('/wire/left', 'Content-Length: 4', 'body'), '4/0');
    /* (on Bun one that fits into a packet comes whole) */
    for (const size of [2000, 100000]) {
        /* half of a body, as it reaches the app */
        const half = async () => {
            const socket = net.connect(port, '127.0.0.1');
            socket.write(`POST /wire/parts HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${size}\r\n\r\n`);
            socket.write(Buffer.alloc(size / 2));
            onServer.received = 0;
            await eventually(() => onServer.received === size / 2);
            return socket;
        };
        const leaves = await half();
        leaves.destroy();
        await eventually(() => onServer.received !== size / 2);
        check(`wire: what came of ${size} bytes before an abort`, onServer.received, `${size / 2}, aborted`);
        const goesOn = await half();
        check(`wire: the first half of ${size} bytes`, onServer.received, size / 2);
        goesOn.write(Buffer.alloc(size / 2));
        const answer = await new Promise((resolve) => goesOn.once('data', (data) => resolve(String(data).split('\r\n\r\n')[1])));
        check(`wire: the second half of ${size} bytes`, answer, String(size));
    }
    const collected = net.connect(port, '127.0.0.1', () => {
        collected.write('POST /wire/whole HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 4\r\n\r\nbo');
        setTimeout(() => collected.write('dy'), 50);
    });
    check('wire: collectBody() of a body in two halves', await new Promise((resolve) => collected.once('data', (data) => resolve(String(data).split('\r\n\r\n')[1]))), 'body');
    /* sent at once, as src/bun.js reads several bodies in one go. The addon has no store there */
    const stores = await Promise.all(Array.from({ length: 40 }, (_, i) => post(`/wire/store/${i}`, 'Content-Length: 4', 'body')));
    check('wire: no body is read in the AsyncLocalStorage of another request', [...new Set(stores)].join(), 'its own');
    /* the upload goes on: the answer does not wait for its end */
    check('wire: collectBody() over the limit', await post('/wire/limit', 'Transfer-Encoding: chunked', `800\r\n${'x'.repeat(2048)}\r\n`), 'null');
    const thrown = uncaught();
    const open = net.connect(port, '127.0.0.1', () => open.write('POST /wire/throws HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nbody'));
    check('wire: an error thrown in onData()', await thrown, 'uncaughtException: from onData');
    open.destroy();

    const parts = outcome(() => uWS.getParts(Buffer.from('--x\r\nContent-Disposition: form-data; name="a"; filename="b.txt"\r\nContent-Type: text/plain\r\n\r\nthe data\r\n--x--'),
        'multipart/form-data; boundary=x').map((part) => ({ ...part, data: decoder.decode(part.data) })));
    check('getParts()', JSON.stringify(parts), '[{"data":"the data","name":"a","filename":"b.txt","type":"text/plain"}]');

    /* routes: the 404 is an any('/*') that an app can replace, and a handler can be taken away */
    check('wire: a handler that is none', outcome(() => app.get('/wire/none', 'a string')), 'Passed callback is not a valid function.');
    app.get('/wire/write', null);
    check('wire: a handler taken away', (await ask('/wire/write')).status, '404');
    const other = uWS.App().get('/page', (res) => res.end('page')).any('/*', (res, req) => {
        if (req.getUrl() === '/') req.setYield(true);
        else res.end(req.getCaseSensitiveMethod());
    });
    await new Promise((resolve) => other.listen('127.0.0.1', port + 1, uWS.LIBUS_LISTEN_EXCLUSIVE_PORT, async (token) => {
        check('wire: no handler takes the request', await wire('GET / HTTP/1.1\r\nHost: x\r\n\r\n', port + 1), '');
        check("wire: any('/*') is for rare methods, too", (await ask('/page', 'PROPFIND', '', port + 1)).body, 'PROPFIND');
        uWS.App().listen('127.0.0.1', port + 1, uWS.LIBUS_LISTEN_EXCLUSIVE_PORT, (second) => check('listen: a port that is not shared', second, false));
        uWS.us_listen_socket_close(token);
        resolve();
    }));
    if (process.platform === 'linux') {
        const shared = [];
        for (let i = 0; i < 2; i++) uWS.App().listen('127.0.0.1', port + 2, (token) => shared.push(token));
        check('listen: a port is shared', shared.map(Boolean).join(), 'true,true');
        shared.filter(Boolean).forEach(uWS.us_listen_socket_close);
    }

    /* WebSockets, all of routes added while it listens */
    check('ws: ping and pong', await talk('/ws-ping', {
        open: (ws) => ws.ping('to the client'),
        pong: (ws, message) => ws.send(`pong ${decoder.decode(message)}`),
        ping: (ws, message) => { ws.send(`ping ${decoder.decode(message)}`); ws.end(); },
    }, (client) => setTimeout(() => client.ping('to the server'), 50)), 'text:pong to the client | closed here:0 | text:ping to the server | there:1005');
    check('ws: a line end in a header value of the upgrade', await talk('/ws-lines', {
        upgrade: (res, req, context) => {
            res.writeStatus('101 Switching Protocols');
            outcome(() => res.writeHeader('x-lines', 'a\r\nx-more: b'));
            res.upgrade({}, req.getHeader('sec-websocket-key'), '', '', context);
        },
        open: (ws) => ws.end(1000),
    }, () => {}), 'closed here:1000 | there:1000');
    check('ws: the empty topic', await talk('/ws-topic', {
        open: (ws) => { ws.subscribe(''); ws.send(JSON.stringify([ws.isSubscribed(''), ws.getTopics()])); app.publish('', 'published'); ws.end(1000); },
    }, () => {}), 'closed here:1000 | text:[true,[""]] | text:published | there:1000');
    check('ws: an empty message counts as sent', await talk('/ws-empty', {
        open: (ws) => { ws.subscribe('empty'); ws.send(JSON.stringify([ws.send(''), ws.ping(), app.publish('empty', '')])); ws.end(1000); },
    }, () => {}), 'closed here:1000 | text: | text: | text:[1,1,true] | there:1000');
    const told = [];
    await talk('/ws-subscription', {
        open: (ws) => { told.push(ws.subscribe('told'), ws.subscribe('told'), ws.unsubscribe('told'), ws.unsubscribe('told')); ws.subscribe('left'); ws.end(1000); },
        subscription: (ws, topic, count, countBefore) => told.push(`${decoder.decode(topic)} ${countBefore} to ${count}`),
    }, () => {});
    check('ws: the subscription handler', told.join(), 'told 0 to 1,told 1 to 0,true,true,true,false,left 0 to 1,left 1 to 0');
    const lost = [];
    await talk('/ws-dropped', {
        maxBackpressure: 1024,
        open: (ws) => { lost.push(ws.send(Buffer.alloc(2e7), true), ws.send('too much'), ws.send(new Uint8Array([1, 2]), true)); ws.close(); },
        dropped: (ws, message, isBinary) => lost.push(`${isBinary ? Buffer.from(message).toString('hex') : decoder.decode(message)}`),
    }, () => {});
    if (KERNEL_HOLDS_BACK) check('ws: the dropped handler', lost.join(), 'too much,0102,0,2,2');
    const second = await new Promise((resolve) => app.listen('127.0.0.1', port + 3, resolve));
    check('ws: publish() reaches all ports of the app, once the socket has subscribed', await new Promise((resolve) => {
        app.ws('/ws-ports', { open: (ws) => { ws.publish('ports', 'too early'); ws.subscribe('ports'); }, message: (ws) => { ws.publish('ports', 'published'); } });
        const there = new WebSocket(`ws://127.0.0.1:${port + 3}/ws-ports`);
        there.on('message', (data) => resolve(String(data)));
        there.on('open', () => {
            const here = new WebSocket(`ws://127.0.0.1:${port}/ws-ports`);
            here.on('open', () => here.send('publish'));
        });
        setTimeout(resolve, 5000).unref();
    }), 'published');
    uWS.us_listen_socket_close(second);
    check('ws: fragments', await talk('/ws-fragments', {
        open: (ws) => {
            ws.sendFirstFragment('a');
            ws.sendFragment('b');
            ws.sendLastFragment('c');
            ws.sendFirstFragment('a', true);
            ws.sendLastFragment(new Uint8Array([0, 255]));
            ws.end(1000);
        },
    }, () => {}), 'closed here:1000 | text:abc | binary:6100ff | there:1000');
    const sent = (length) => (client) => client.send('x'.repeat(length));
    const answering = { message: (ws, message) => { ws.send(String(message.byteLength)); ws.end(1000); } };
    const large = await talk('/ws-large', { ...answering, maxPayloadLength: 100000 }, sent(90000));
    const small = await talk('/ws-small', { ...answering, maxPayloadLength: 100 }, sent(101));
    check('ws: each route has a limit of its own', `${large} / ${small.split(' | ')[0]}`, 'closed here:1000 | text:90000 | there:1000 / closed here:1006 Received too big message');
    check('ws: a message over the limit there is by default', (await talk('/ws-default', answering, sent(16385))).split(' | ')[0], 'closed here:1006 Received too big message');
    const frame = new Promise((resolve) => app.ws('/ws-frame', { close: (ws, code, reason) => resolve(`${code} ${decoder.decode(reason)}`) }));
    const raw = net.connect(port, '127.0.0.1', () => raw.write('GET /ws-frame HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    raw.on('error', () => {}).once('data', () => raw.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0])));
    check('ws: a frame that is none', await frame, '1006 Received invalid WebSocket frame');

    const [late, idle, closed] = await slow;
    check('wire: an answer after 13 seconds', late.body, 'late');
    check('wire: a body that pauses for 13 seconds', idle.body, '4\r\none \r\n3\r\ntwo\r\n0\r\n\r\n');
    check('wire: close() on HEAD', closed, '');

    /* a Host header that is none: the addon refuses the request, Bun gives request.url as the path alone */
    let elsewhere = 0;
    app.get('/host/admin', (res) => { elsewhere++; res.end('admin'); }).get('/host/public/*', (res, req) => {
        if (req.getUrl() !== '/host/public/xx/admin') elsewhere++;
        res.end('public');
    });
    for (const host of ['?', '', 'a/b']) await wire(`GET /host/public/xx/admin HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    check('wire: a Host header does not change the path', elsewhere, 0);

    /* end(body, true) says "Connection: close" unless the client has said it */
    app.get('/conn/close', (res) => res.end('ok', true));
    const said = [];
    for (const header of ['Connection: close\r\n', '']) said.push(/\r\nconnection: close\r\n/i.test(await wire(`GET /conn/close HTTP/1.1\r\nHost: x\r\n${header}\r\n`)));
    check('wire: Connection: close where the client has not said it', said.join(' '), 'false true');

    /* respond(), writeHead(), writeInterim() and omitDate() answer as writeStatus(), writeHeader() and end() do */
    app.get('/respond/status/:code', (res, req) => {
        res.respond(`${req.getParameter(0)} Custom`, 'X-Custom: yes\r\n', 'the body');
    }).get('/respond/values', (res) => {
        res.respond('200 OK', 'X-Latin1: caf\xe9\r\nX-Nbsp: a\xa0\r\nX-Cr: a\rb\r\nX-Nul: a\0b\r\nX-Lf: a\nb\r\nX-After: yes\r\n', 'answered');
    }).get('/respond/bytes', (res) => {
        res.respond(new TextEncoder().encode('202 Accepted'), new TextEncoder().encode('X-Utf8: café\r\n'), 'bytes');
    }).get('/respond/throws', (res) => {
        const thrown = [outcome(() => res.respond('201 Created', 'X-First: yes\r\n', {})), outcome(() => res.respond('201 Created', 'X-First: ✓\r\n', 'x'))];
        res.respond('202 Accepted', 'X-Second: yes\r\n', thrown.join(' / '));
    }).head('/respond/length', (res) => {
        res.respond('200 OK', 'Content-Length: 5\r\n');
    }).head('/respond/dateless', (res) => {
        res.omitDate().respond('200 OK', 'Content-Length: 5\r\n');
    }).head('/respond/body', (res) => {
        res.respond('200 OK', undefined, 'hello');
    }).get('/respond/204', (res) => {
        res.respond('204 No Content', 'X-A: b\r\n');
    }).get('/respond/304', (res) => {
        res.respond('304 Not Modified', 'ETag: "x"\r\nContent-Length: 7\r\n');
    }).get('/respond/close', (res) => {
        res.respond('200 OK', 'X-A: b\r\n', 'ok', true);
    }).get('/respond/close-own', (res) => {
        res.respond('200 OK', 'Connection: Close\r\n', 'ok', true);
    }).get('/respond/asked', (res) => {
        res.respond('200 OK', 'X-A: b\r\n', 'ok');
    }).get('/respond/head-close', (res) => {
        res.writeHead('200 OK', 'X-A: b\r\n', true);
        res.end('ok', true);
    }).get('/respond/head-write', (res) => {
        res.writeHead('202 Accepted', 'X-A: b\r\n');
        res.write('one ');
        res.end('two');
    }).get('/respond/head-try-end', (res) => {
        res.onAborted(() => {});
        res.writeHead('202 Accepted', 'X-A: b\r\n');
        res.tryEnd('one ', 7);
        setTimeout(() => res.cork(() => res.tryEnd('two', 7)), 20);
    }).get('/respond/trailers', (res) => {
        const refused = [outcome(() => res.endWithTrailers('x', 'X-B: c')), outcome(() => res.endWithTrailers('x', {}))];
        res.writeHeader('X-A', 'b').write('one ');
        res.endWithTrailers(refused.join(' / '), 'X-B: c\r\n');
    }).get('/respond/interim', (res) => {
        const refused = [outcome(() => res.writeInterim()), outcome(() => res.writeInterim('103 Early Hints', 'Link: </a>'))];
        res.writeInterim('103 Early Hints', 'Link: </style.css>; rel=preload\r\n');
        res.respond('200 OK', 'X-A: b\r\n', refused.join(' / '));
    }).get('/respond/status-twice', (res) => {
        res.writeStatus('201 Created').writeStatus('404 Not Found').end('x');
    }).get('/respond/status-after-header', (res) => {
        res.writeHeader('x-a', 'b').writeStatus('404 Not Found').end('x');
    }).get('/respond/after-status', (res) => {
        res.writeStatus('202 Accepted').respond('404 Not Found', 'X-A: b\r\n', 'x');
    }).get('/respond/after-header', (res) => {
        res.writeHeader('x-a', 'b').respond('404 Not Found', undefined, 'x');
    }).get('/respond/head-without-status', (res) => {
        res.writeHead(undefined, undefined).writeStatus('404 Not Found').end('x');
    }).get('/request/headers', (res, req) => {
        const headers = req.getHeaders();
        const joined = {};
        for (let i = 0; i < headers.length; i += 2) {
            const previous = joined[headers[i]];
            joined[headers[i]] = previous === undefined ? headers[i + 1] : previous + (headers[i] === 'cookie' ? '; ' : ', ') + headers[i + 1];
        }
        res.end(JSON.stringify(Object.entries(joined).sort()));
    }).post('/request/body', (res, req) => {
        const known = req.getBody();
        res.onAborted(() => {});
        readBody(res, (body) => res.cork(() => res.end(`${known === undefined ? 'not yet' : Buffer.from(known).equals(body) ? 'all' : 'differs'} ${body}`)));
    }).get('/request/no-body', (res, req) => {
        res.end(`${req.getBody().byteLength} ${req.getBody(new Uint8Array(4))} ${outcome(() => req.getBody('x'))}`);
    }).head('/respond/head-write-close', (res) => {
        res.onAborted(() => {});
        setTimeout(() => res.cork(() => { res.writeStatus('500 Oops'); res.write('part'); res.close(); }), 2);
    });
    /* closed without an answer: on Bun after up to 4 seconds, its shortest timeout */
    const closedLater = wire('HEAD /respond/head-write-close HTTP/1.1\r\nHost: x\r\n\r\n');

    for (const code of ['202', '600', '700', '999']) {
        const { status, headers, body } = await ask(`/respond/status/${code}`);
        check(`respond: the status ${code}`, `${status} ${headers['x-custom']} ${body}`, `${code} yes the body`);
    }
    const lines = await ask('/respond/values');
    check('respond: values in Latin-1, a NBSP kept, a CR, LF or NUL in a value does not end the head',
        `${lines.headers['x-latin1']} ${lines.headers['x-nbsp']} ${lines.headers['x-after']} ${lines.body}`, 'caf\xe9 a\xa0 yes answered');
    const bytes = await ask('/respond/bytes');
    check('respond: status and lines as bytes', `${bytes.status} ${bytes.headers['x-utf8']} ${bytes.body}`, '202 caf\xc3\xa9 bytes');
    const refused = await ask('/respond/throws');
    check('respond: a call that throws takes nothing', `${refused.status} ${refused.headers['x-first']} ${refused.headers['x-second']} ${refused.body}`,
        '202 undefined yes Text and data can only be passed by String, ArrayBuffer or ArrayBufferView. / A status or header lines passed as a String can only have characters up to U+00FF, one byte each: pass other text as bytes, by ArrayBuffer or ArrayBufferView.');

    const length = (await ask('/respond/length', 'HEAD')).headers;
    check('respond: HEAD keeps the length it is given, and has a date', `${length['content-length']} ${length['transfer-encoding']} ${typeof length.date}`, '5 undefined string');
    const dateless = (await ask('/respond/dateless', 'HEAD')).headers;
    check('respond: omitDate() on HEAD', `${dateless['content-length']} ${typeof dateless.date}`, '5 undefined');
    check('respond: HEAD with a body has its length', (await ask('/respond/body', 'HEAD')).headers['content-length'], '5');
    const noContent = await ask('/respond/204');
    check('respond: 204', `${noContent.status} ${noContent.headers['content-length']} ${noContent.headers['x-a']} ${noContent.body}`, '204 undefined b ');
    const notModified = await ask('/respond/304');
    check('respond: 304 keeps its length', `${notModified.status} ${notModified.headers['content-length']} ${notModified.headers.etag} ${notModified.body}`, '304 7 "x" ');

    /* what comes back within a second, and whether the server closed the connection then */
    const closing = (path, header = '') => new Promise((resolve) => {
        let received = '';
        const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n${header}\r\n`));
        socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
        socket.on('error', () => {});
        socket.on('close', () => resolve(`${(received.match(/\r\nconnection: close\r\n/gi) || []).length} closed`));
        setTimeout(() => { resolve(`${(received.match(/\r\nconnection: close\r\n/gi) || []).length} open`); socket.destroy(); }, 1000);
    });
    check('respond: closeConnection says it once and closes', await closing('/respond/close'), '1 closed');
    check('respond: closeConnection with a Connection field of the app', await closing('/respond/close-own'), '1 closed');
    /* the addon also says Connection: close to it, the adapter does not: bun-parity.md */
    check('respond: a request that asks to close is closed', (await closing('/respond/asked', 'Connection: close\r\n')).split(' ')[1], 'closed');
    check('writeHead: closeConnection, then end() told to close', await closing('/respond/head-close'), '1 closed');

    const framed = async (path) => {
        const { status, headers, body } = await request('GET', path);
        return `${status} ${headers['x-a']} ${headers['content-length']} ${headers['transfer-encoding']} ${body}`;
    };
    check('writeHead: then write() and end()', await framed('/respond/head-write'), '202 b undefined chunked one two');
    check('writeHead: then tryEnd() in parts has the length', await framed('/respond/head-try-end'), '202 b 7 undefined one two');
    check('endWithTrailers: what it refuses, and the body in chunks', await framed('/respond/trailers'),
        '200 b undefined chunked one Header lines must each end with \\r\\n. / Status and header lines can only be passed by String, ArrayBuffer or ArrayBufferView.');
    const interim = await request('GET', '/respond/interim');
    check('writeInterim: what it refuses, and the response after it', `${interim.status} ${interim.headers['x-a']} ${interim.body}`,
        '200 b An interim response needs a status, as "103 Early Hints". / Header lines must each end with \\r\\n.');

    const statuses = [];
    for (const path of ['status-twice', 'status-after-header', 'after-status', 'after-header', 'head-without-status']) statuses.push((await ask(`/respond/${path}`)).status);
    check('writeStatus: the first status stays, a header or a head writes 200', statuses.join(' '), '201 200 202 200 200');

    /* a name sent twice reads as one, its values joined (Bun gives the names in an order of its own) */
    const seen = await wire(Buffer.from('GET /request/headers HTTP/1.1\r\nHost: x\r\nX-Twice: a\r\nAccept: c\r\nX-Twice: b\r\nCookie: a=1\r\nCookie: b=2\r\n'
        + 'X-High: caf\xe9\r\nX-Utf8: caf\xc3\xa9\r\nConnection: close\r\n\r\n', 'latin1'));
    check('getHeaders: a name sent twice, values in Latin-1', Buffer.from(seen.slice(seen.indexOf('\r\n\r\n') + 4), 'latin1').toString(),
        JSON.stringify([['accept', 'c'], ['connection', 'close'], ['cookie', 'a=1; b=2'], ['host', 'x'], ['x-high', 'caf\xe9'], ['x-twice', 'a, b'], ['x-utf8', 'caf\xc3\xa9']]));
    const withHead = await post('/request/body', 'Content-Length: 4', 'body');
    check('getBody: a body that came with the head is all there, or not known yet', /^(all|not yet) body$/.test(withHead), true);
    const later = await new Promise((resolve) => {
        let received = '';
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write('POST /request/body HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 4\r\n\r\n');
            setTimeout(() => socket.write('body'), 100);
        });
        socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
        socket.on('error', () => {});
        socket.on('close', () => resolve(received.slice(received.indexOf('\r\n\r\n') + 4)));
    });
    check('getBody: a body that comes after the head is not known yet', later, 'not yet body');
    check('getBody: no body', (await ask('/request/no-body')).body, '0 0 uWS.HttpRequest.getBody takes a TypedArray or DataView to copy the body into, or nothing.');
    check('wire: close() after write() on HEAD, in a later tick', await closedLater, '');

    /* HTTP/1.1 on both engines (Bun does not tell 1.0: bun-parity.md), and gone with the request, as all of it */
    app.get('/request/ancient', (res, req) => {
        const now = req.isAncient();
        res.onAborted(() => {});
        setTimeout(() => res.cork(() => res.end(`${now} ${outcome(() => req.isAncient())}`)), 1);
    }).get('/request/target/*', (res, req) => {
        res.end(`${req.getUrl()} ${req.getQuery()} ${req.getHeader('host')}`);
    });
    check('isAncient: HTTP/1.1, and after the handler', (await ask('/request/ancient')).body,
        'false uWS.HttpRequest must not be accessed after await or route handler return. See documentation for uWS.HttpRequest and consult the user manual.');
    const absolute = await wire('GET http://example.com/request/target/a?x=1 HTTP/1.1\r\nHost: http://example.com\r\nConnection: close\r\n\r\n');
    check('getUrl: the path of an absolute URL, any value of Host', absolute.slice(absolute.indexOf('\r\n\r\n') + 4), '/request/target/a x=1 http://example.com');
    /* Bun gives the url of a request without Host as its path alone */
    const ancient = await wire('GET /request/target/a?x=1 HTTP/1.0\r\n\r\n');
    check('getUrl: HTTP/1.0 without Host', ancient.slice(ancient.indexOf('\r\n\r\n') + 4), '/request/target/a x=1 ');

    /* a listen socket closed, by us_listen_socket_close or with its app, has no port, and closing it again does nothing */
    const closedPorts = await new Promise((resolve) => {
        const other = uWS.App();
        other.listen('127.0.0.1', 0, (first) => other.listen('127.0.0.1', 0, (second) => {
            uWS.us_listen_socket_close(first);
            uWS.us_listen_socket_close(first);
            const closedTwice = uWS.us_socket_local_port(first);
            other.close();
            uWS.us_listen_socket_close(second);
            resolve(`${closedTwice} ${uWS.us_socket_local_port(second)}`);
        }));
    });
    check('listen: a socket closed twice, or with its app, has no port', closedPorts, '-1 -1');

    /* HEAD with a framing header of the app, then write(): the header goes as it is, alone */
    app.head('/wire/head-own-te', (res) => {
        res.writeHeader('Transfer-Encoding', 'chunked').write('he');
        res.end('llo');
    }).head('/wire/head-own-length', (res) => {
        res.writeHeader('Content-Length', '5').write('he');
        res.end('llo');
    });
    const ownTe = (await ask('/wire/head-own-te', 'HEAD')).headers;
    const ownLength = (await ask('/wire/head-own-length', 'HEAD')).headers;
    check('wire: HEAD with its own framing, then write()',
        `${ownTe['transfer-encoding']} ${ownTe['content-length']} ${ownLength['transfer-encoding']} ${ownLength['content-length']}`, 'chunked undefined undefined 5');

    /* tryEnd() of an answer without a body ends it with its first part; HEAD says the total */
    const triedEnds = [];
    app.any('/wire/try-end-bodiless/:status', (res, req) => {
        res.writeStatus({ 200: '200 OK', 204: '204 No Content', 304: '304 Not Modified' }[req.getParameter(0)]);
        triedEnds.push(JSON.stringify(res.tryEnd('he', 5)));
    });
    const triedHead = (await ask('/wire/try-end-bodiless/200', 'HEAD')).headers['content-length'];
    for (const status of ['204', '304']) await ask(`/wire/try-end-bodiless/${status}`);
    check('wire: tryEnd() without a body ends with its first part, HEAD says the total', `${triedHead} ${triedEnds.join(' ')}`, '5 [true,true] [true,true] [true,true]');

    /* readFile calls back with three arguments and the callback as this: the addon calls it as its async resource */
    const readCalls = await Promise.all([__filename, `${__filename}.missing`].map((file) => new Promise((resolve) => {
        uWS.readFile(file, Infinity, function callback(error, data) {
            resolve(`${this === callback} ${arguments.length} ${error === null ? data.byteLength === require('fs').statSync(file).size : error.code}`);
        });
    })));
    check('readFile: three arguments, the callback as this', readCalls.join(' '), 'true 3 true true 3 ENOENT');

    /* ssl_ciphers is the list of suites of TLS 1.2 a client may agree on; without it any of the defaults */
    const misc = require('path').join(__dirname, '..', 'misc');
    const agreed = (sslCiphers) => new Promise((resolve) => {
        const options = { key_file_name: `${misc}/key.pem`, cert_file_name: `${misc}/cert.pem`, ssl_ciphers: sslCiphers };
        uWS.SSLApp(options).get('/*', (res) => res.end('ok')).listen('127.0.0.1', 0, async (token) => {
            const hello = (ciphers) => new Promise((done) => {
                const socket = require('tls').connect({ port: uWS.us_socket_local_port(token), host: '127.0.0.1', rejectUnauthorized: false, maxVersion: 'TLSv1.2', ciphers });
                socket.on('secureConnect', () => { done(socket.getCipher().name); socket.destroy(); });
                socket.on('error', () => done('refused'));
            });
            const names = [await hello('ECDHE-RSA-AES128-GCM-SHA256'), await hello('ECDHE-RSA-AES256-GCM-SHA384')];
            uWS.us_listen_socket_close(token);
            resolve(names.join(' '));
        });
    });
    check('SSLApp: ssl_ciphers, the suites of TLS 1.2', `${await agreed('ECDHE-RSA-AES128-GCM-SHA256')}, ${await agreed(undefined)}`,
        'ECDHE-RSA-AES128-GCM-SHA256 refused, ECDHE-RSA-AES128-GCM-SHA256 ECDHE-RSA-AES256-GCM-SHA384');

    /* a lone surrogate goes as U+FFFD on both engines, so etag() hashes those bytes; what is no status, or no
     * interim one, is refused before anything is written */
    app.get('/wire/surrogate', (res) => res.writeHeader('x-s', 'a\ud800b').end('a\ud800b'));
    const surrogate = await ask('/wire/surrogate');
    check('wire: a lone surrogate goes as U+FFFD, in a header value and in a body',
        `${surrogate.headers['x-s']} ${surrogate.body} ${uWS.etag('a\ud800b') === uWS.etag('a�b')}`, 'a\xef\xbf\xbdb a\xef\xbf\xbdb true');
    app.get('/wire/no-status', (res) => {
        const refused = [() => res.writeStatus('hello'), () => res.writeStatus('99 Low'), () => res.writeStatus('2000'), () => res.writeHead('1000 High'),
            () => res.respond('20 OK'), () => res.writeInterim('200 OK'), () => res.writeInterim('101 Switching Protocols')];
        res.end(refused.map((call) => outcome(() => { call(); return 'taken'; })).join(' | '));
    });
    const refusals = (await ask('/wire/no-status')).body.split(' | ');
    check('writeStatus, writeHead, respond, writeInterim: what is no status, or no interim one, is refused', [...new Set(refusals)].join(' | '),
        'uWS.HttpResponse.writeStatus: the status must begin with a code from 100 to 999, as "200 OK". | '
        + 'The status must begin with a code from 100 to 999, as "200 OK". | '
        + 'An interim response needs a status from 100 to 199 other than 101, as "103 Early Hints".');

    /* respondWithETag(): respond() with the entity tag of the body after the lines, given as text or as bytes,
     * and the tag returned */
    const tags = [];
    app.get('/wire/etag', (res) => tags.push(res.respondWithETag('200 OK', 'X-A: 1\r\n', 'hello', false)))
        .get('/wire/etag-bytes', (res) => tags.push(res.respondWithETag('201 Created', Buffer.from('X-B: 2\r\n'), Buffer.from('hi'), true)));
    const text = await ask('/wire/etag');
    const fromBytes = await ask('/wire/etag-bytes');
    check('respondWithETag: the tag of the body after the lines, returned',
        `${text.status} ${text.headers['x-a']} ${text.headers.etag === tags[0] && tags[0] === uWS.etag('hello')} ${text.body} | `
        + `${fromBytes.status} ${fromBytes.headers['x-b']} ${fromBytes.headers.etag === tags[1] && tags[1] === uWS.etag(Buffer.from('hi'), true)} ${fromBytes.body}`,
        '200 1 true hello | 201 2 true hi');

    /* an empty write() begins no body: one given to end() after it, in a later tick, goes with its length, not in chunks */
    app.get('/wire/empty-write', (res) => {
        res.onAborted(() => {});
        res.write('');
        setTimeout(() => res.cork(() => res.end('x')), 20);
    });
    const afterEmptyWrite = await ask('/wire/empty-write');
    check('wire: an empty write(), then end() with a body', `${afterEmptyWrite.headers['content-length']} ${afterEmptyWrite.headers['transfer-encoding']} ${afterEmptyWrite.body}`, '1 undefined x');

    /* CONNECT names a host and port, no path: refused with 400, and the connection closed */
    const connectStarted = Date.now();
    const connect = await wire('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    check('wire: CONNECT to a host and port gets 400, and the connection closed',
        `${connect.slice(0, connect.indexOf('\r\n'))} ${/\r\nconnection: close\r\n/i.test(connect)} ${Date.now() - connectStarted < 5000}`, 'HTTP/1.1 400 Bad Request true true');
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
