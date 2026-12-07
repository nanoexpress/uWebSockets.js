/* A handler that calls req.setYield(true) hands its res and req objects to the next handler of the
 * same request, so what it put on them is there. #165: every handler got new, empty objects.
 * And use(): handlers that run before the routes, which is what #165 expected of a wildcard. */
const uWS = require('../dist/index.js');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

const port = 9003;
const plainPort = 9004;
const usePort = 9005;
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

function get(port, path, agent = false) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path, agent }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
        }).on('error', reject);
    });
}

/* two requests in one write, so both are parsed out of the same chunk */
function pipelined(port, paths) {
    return new Promise((resolve, reject) => {
        let received = '';
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(paths.map((path, i) => `GET ${path} HTTP/1.1\r\nHost: x\r\n${i === paths.length - 1 ? 'Connection: close\r\n' : ''}\r\n`).join(''));
        });
        socket.on('data', (chunk) => received += chunk);
        socket.on('close', () => resolve(received));
        socket.on('error', reject);
    });
}

let firstRes, firstReq, lateAccess;

/* The router runs the most specific route first and wildcards last, any() after the method.
 * So the chain here is /get/user or /param/:id, then get('/*'), then any('/*') */
const app = uWS.App().get('/get/user', (res, req) => {
    firstRes = res;
    firstReq = req;
    req.foo = true;
    res.locals = { user: 'alice' };
    req.setYield(true);
}).get('/param/:id', (res, req) => {
    req.id = req.getParameter(0);
    req.setYield(true);
}).ws('/ws', {
    /* an upgrade handler is a handler like the others */
    upgrade: (res, req, context) => {
        req.fromUpgrade = true;
        req.setYield(true);
    }
}).get('/*', (res, req) => {
    req.bar = true;
    req.setYield(true);
}).any('/*', (res, req) => {
    /* the object of an earlier handler, pointed at the request again */
    const url = req.getUrl();
    if (url === '/param/42') {
        res.onAborted(() => {});
        setImmediate(() => {
            try {
                req.getUrl();
                lateAccess = 'no throw';
            } catch (e) {
                lateAccess = 'throws';
            }
            res.cork(() => res.end(JSON.stringify({ bar: req.bar, id: req.id })));
        });
        return;
    }
    res.end(JSON.stringify({ foo: req.foo, bar: req.bar, user: res.locals && res.locals.user, fromUpgrade: req.fromUpgrade,
        sameRes: res === firstRes, sameReq: req === firstReq, once: req.once === undefined, url }));
    /* a property of this request only */
    req.once = true;
});

/* no handler after the one that yields: what it left behind must not reach the next request */
const plain = uWS.App().get('/yields/*', (res, req) => {
    req.tag = 'left behind';
    res.tag = 'left behind';
    req.setYield(true);
}).get('/plain', (res, req) => {
    res.end(JSON.stringify({ req: req.tag === undefined, res: res.tag === undefined }));
});

/* the code of #165, its two wildcards registered with use(): no setYield, they go on by themselves */
const order = [];
const ticks = [];
let lateDenied, keptRes, locked;
const used = uWS.App().use('/*', (res, req) => {
    order.push('/*');
    req.foo = true;
    res.locals = { user: 'alice' };
}).use('/get/*', (res, req) => {
    order.push('/get/*');
    req.bar = true;
}).get('/get/user', (res, req) => {
    order.push('/get/user');
    res.end(JSON.stringify({ foo: req.foo, bar: req.bar, user: res.locals.user }));
}).post('/get/user', (res, req) => {
    res.end(JSON.stringify({ post: true, foo: req.foo, bar: req.bar }));
}).use('/*', (res, req) => {
    /* more on a pattern that has one already: all run, in the order they were added */
    order.push('/* second');
    req.second = req.foo === true;
}).use('/*', (res, req) => {
    order.push('/* third');
    /* saying it is as good as not saying it */
    req.setYield(true);
}).use('/deny/*', (res, req) => {
    /* one that responds keeps the request, also from the handlers of its own pattern */
    order.push('deny');
    res.writeStatus('401 Unauthorized').end('denied');
}).use('/deny/*', (res, req) => {
    order.push('after deny');
}).get('/deny/secret', (res, req) => {
    res.end('secret');
}).use('/later/*', (res, req) => {
    /* so does one that attaches an abort handler, to respond when it knows */
    res.onAborted(() => {});
    setImmediate(() => {
        try {
            req.getUrl();
            lateDenied = 'no throw';
        } catch (e) {
            lateDenied = 'throws';
        }
        res.cork(() => res.writeStatus('403 Forbidden').end('denied later'));
    });
}).use('/later/*', (res, req) => {
    order.push('after later');
}).get('/later/secret', (res, req) => {
    res.end('secret');
}).use('/watch/*', (res, req) => {
    /* an abort handler and setYield: this one only watches, the request goes on */
    res.onAborted(() => {});
    req.setYield(true);
}).use('/watch/*', (res, req) => {
    order.push('after watch');
}).get('/watch/it', (res, req) => {
    res.end('watched');
}).use('/throws/*', (res, req) => {
    throw new Error('use handler failed');
}).use('/throws/*', (res, req) => {
    order.push('after throws');
}).get('/throws/secret', (res, req) => {
    res.end('secret');
}).use('/tick/*', (res, req) => {
    /* called without MakeCallback: what it queues still runs, route or no route */
    process.nextTick(() => ticks.push('tick'));
    Promise.resolve().then(() => ticks.push('promise'));
}).use('/user/:id/*', (res, req) => {
    req.id = req.getParameter(0);
}).use('/user/:name/*', (res, req) => {
    /* the same pattern to the router */
    req.name = req.getParameter(0);
}).get('/user/:id/profile', (res, req) => {
    res.end(JSON.stringify({ id: req.id, name: req.name, own: req.getParameter(0), second: req.second }));
}).use('/async/*', async (res, req) => {
    /* what follows an await runs after the route: without an abort handler this one cannot be right.
     * It is closed with an error on stderr */
    await null;
}).get('/async/secret', (res, req) => {
    res.end('secret');
}).get('/await', async (res, req) => {
    /* a route after use() is called without MakeCallback too, and still gets its promises run
     * before the next request of the connection is parsed */
    res.onAborted(() => {});
    await null;
    res.cork(() => res.end('awaited'));
}).use('/kept/*', (res, req) => {
    keptRes = res;
}).use('/lock/*', (res, req) => {
    try {
        used.get('/lock/new', (res) => res.end('new'));
        locked = 'no throw';
    } catch (e) {
        locked = e.message;
    }
}).get('/lock/x', (res, req) => {
    res.end('x');
}).use('/dom/*', (res, req) => {
    order.push('dom');
}).domain('not a server name').use('/dom/*', (res, req) => {
    /* still on the same router: one more for the pattern, not one in place of the other.
     * domain() says "Cannot browse to SNI" on stdout */
    order.push('dom second');
}).get('/dom/x', (res, req) => {
    res.end('x');
}).use('/removed/*', (res, req) => {
    res.end('still there');
}).use('/removed/*', (res, req) => {
    res.end('still there too');
}).use('/removed/*', null).get('/removed/x', (res, req) => {
    res.end('removed');
}).ws('/ws', {
    upgrade: (res, req, context) => {
        res.upgrade({ foo: req.foo, user: res.locals.user },
            req.getHeader('sec-websocket-key'), req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), context);
    },
    open: (ws) => {
        ws.send(JSON.stringify({ foo: ws.foo, user: ws.user }));
    }
});

function request(port, method, path) {
    return new Promise((resolve, reject) => {
        http.request({ host: '127.0.0.1', port, path, method, agent: false }, (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
        }).on('error', reject).end();
    });
}

async function testUse() {
    check('use: properties reach the route', (await get(usePort, '/get/user')).body, JSON.stringify({ foo: true, bar: true, user: 'alice' }));
    check('use: widest pattern first, then as added, then the route', order.splice(0).join(' > '), '/* > /* second > /* third > /get/* > /get/user');
    check('use: any method', (await request(usePort, 'POST', '/get/user')).body, JSON.stringify({ post: true, foo: true, bar: true }));
    order.splice(0);

    const denied = await get(usePort, '/deny/secret');
    check('use: a handler that responds keeps the request', `${denied.status} ${denied.body}`, '401 denied');
    check('use: nothing runs after it', order.splice(0).join(' > '), '/* > /* second > /* third > deny');

    const later = await get(usePort, '/later/secret');
    check('use: so does one that attaches an abort handler', `${later.status} ${later.body}`, '403 denied later');
    check('use: nothing runs after it either', order.splice(0).join(' > '), '/* > /* second > /* third');
    check('use: req is invalid after the handler returns', lateDenied, 'throws');

    check('use: an abort handler with setYield goes on', (await get(usePort, '/watch/it')).body, 'watched');
    check('use: to the handlers after it', order.splice(0).join(' > '), '/* > /* second > /* third > after watch');

    check('use: parameters', (await get(usePort, '/user/42/profile')).body, JSON.stringify({ id: '42', name: '42', own: '42', second: true }));
    check('use: null removes the handlers of a pattern', (await get(usePort, '/removed/x')).body, 'removed');
    check('use: no route after them is still a 404', (await get(usePort, '/nothing')).status, 404);

    check('use: ticks and promises run with no route after it', (await get(usePort, '/tick/x')).status, 404);
    await new Promise((resolve) => setImmediate(resolve));
    check('use: ticks and promises ran', ticks.splice(0).join(' > '), 'tick > promise');

    const awaited = await pipelined(usePort, ['/await', '/await']);
    check('use: promises of the route run before the next pipelined request', awaited.split('awaited').length - 1, 2);

    check('use: a res that was kept, the request ending in no JS handler', (await get(usePort, '/kept/x')).status, 404);
    await new Promise((resolve) => setImmediate(resolve));
    let kept = 'no throw';
    try {
        keptRes.getWriteOffset();
    } catch (e) {
        kept = 'throws';
    }
    check('use: is invalid afterwards', kept, 'throws');

    check('use: routes cannot be changed from inside a handler', (await get(usePort, '/lock/x')).body + ' ' + locked, 'x Routes cannot be changed from inside a uWS.App.use handler.');

    order.splice(0);
    await get(usePort, '/dom/x');
    check('use: domain() of an unknown name stays on the router', order.splice(0).join(' > '), '/* > /* second > /* third > dom > dom second');

    const asyncUse = await get(usePort, '/async/secret').then((r) => r.body, (e) => e.code);
    check('use: an async handler that claims nothing does not let the request through', asyncUse, 'ECONNRESET');

    const message = await new Promise((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${usePort}/ws`);
        client.on('message', (data) => {
            resolve(data.toString());
            client.close();
        });
        client.on('error', reject);
    });
    check('use: properties reach the upgrade handler', message, JSON.stringify({ foo: true, user: 'alice' }));

    /* last, as it is an uncaught exception: the request must not reach the route */
    const uncaught = new Promise((resolve) => {
        process.once('uncaughtException', (e) => resolve(e.message));
        setTimeout(resolve, 1000, 'not reported');
    });
    order.splice(0);
    const thrown = await get(usePort, '/throws/secret').then((r) => r.body, (e) => e.code);
    check('use: a handler that throws does not let the request through', thrown, 'ECONNRESET');
    check('use: nor to the handlers after it', order.includes('after throws'), false);
    check('use: and the exception is reported', await uncaught, 'use handler failed');
}

app.listen(port, (token) => {
    if (!token) {
        console.error('Failed to listen to port', port);
        process.exit(1);
    }
    plain.listen(plainPort, async (plainToken) => {
        if (!plainToken) {
            console.error('Failed to listen to port', plainPort);
            process.exit(1);
        }

        const expected = JSON.stringify({ foo: true, bar: true, user: 'alice', sameRes: true, sameReq: true, once: true, url: '/get/user' });
        check('properties reach the last handler', (await get(port, '/get/user')).body, expected);
        check('and again on the next request', (await get(port, '/get/user')).body, expected);

        check('the handed over req reads the request', (await get(port, '/param/42')).body, JSON.stringify({ bar: true, id: '42' }));
        check('req is invalid after the last handler returns', lateAccess, 'throws');

        /* firstRes and firstReq are those of the request before: these are other objects */
        const fresh = JSON.stringify({ bar: true, sameRes: false, sameReq: false, once: true, url: '/fresh' });
        check('every request starts with new objects', (await get(port, '/fresh')).body, fresh);
        check('every request starts with new objects, again', (await get(port, '/fresh')).body, fresh);

        const upgrade = await new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port, path: '/ws', agent: false, headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, (response) => {
                const chunks = [];
                response.on('data', (chunk) => chunks.push(chunk));
                response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
            }).on('error', reject);
        });
        check('an upgrade handler hands over as well', upgrade.fromUpgrade === true && upgrade.bar === true, true);

        /* same connection, one request after the other */
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const clean = JSON.stringify({ req: true, res: true });
        check('yield with no handler left is a 404', (await get(plainPort, '/yields/a', agent)).status, 404);
        check('nothing left behind on the same connection', (await get(plainPort, '/plain', agent)).body, clean);
        agent.destroy();

        const answers = await pipelined(plainPort, ['/yields/a', '/plain']);
        check('nothing left behind for a pipelined request', answers.includes(clean), true);

        await new Promise((resolve) => used.listen(usePort, resolve));
        await testUse();

        if (failures) {
            console.error(`\n${failures} yield test(s) failed`);
            process.exit(1);
        }
        console.log('\nAll yield tests passed');
        process.exit(0);
    });
});
