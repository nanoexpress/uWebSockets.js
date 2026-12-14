/* src/express/lib/on-finished.js against on-finished (with ee-first) as Express 5.3.0 resolves it: the
 * documented examples and the cases of its test suite over real HTTP, edge cases, and a seeded random
 * set over fake messages and sockets that logs every listener added and removed, every read and write
 * of the properties on-finished looks at, and every call of a listener with its arguments, its async
 * context and (where the engine reports them: not Bun) the async resources made for it. Each case runs
 * once per implementation, on its own objects, and the two logs must be the same. CHECK_SEED and
 * CHECK_SCALE change the random part. */
const { AsyncLocalStorage, createHook } = require('async_hooks');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const onFinished = require('../../../src/express/lib/on-finished.js');
const reference = require(require.resolve('on-finished', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

let cases = 0;
let failures = 0;
const fail = (message) => {
    if (++failures <= 10) console.error(message);
};
/* the logs are long: a difference is shown from its first line on */
const compare = (what, expected, actual) => {
    cases++;
    if (actual === expected) return;
    const lines = expected.split('\n');
    const actualLines = actual.split('\n');
    let line = 0;
    while (lines[line] === actualLines[line]) line++;
    fail(`differs: ${what}\n  from line ${line + 1}\n  expected ${lines.slice(line, line + 3).join(' | ')}\n  actual   ${actualLines.slice(line, line + 3).join(' | ')}`);
};

const storage = new AsyncLocalStorage();
const describeError = (error) => error instanceof Error ? `${error.name}${error.code ? ` ${error.code}` : ''}: ${error.message}` : String(error);
/* the TypeErrors an engine raises on misuse (null for a listener) quote the code's own expressions on
 * Bun: those are compared by their class */
const ENGINE_ERROR = /is not a function|is not an object|Cannot read properties/;
const outcome = (fn) => {
    try {
        return `returns ${String(fn())}`;
    } catch (error) {
        return `throws ${ENGINE_ERROR.test(error.message) ? `${error.name}: (engine)` : describeError(error)}`;
    }
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const noop = () => {};

/* the test suite of on-finished 2.4.2 and the examples of its readme, over real HTTP: a case sets up a
 * server and a client through t, logs what the listeners get and isFinished() says, and ends with
 * t.done() (or a time-out) */
const writeRequest = (socket, chunked) => socket.write(`GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n${chunked ? 'Transfer-Encoding: chunked\r\n' : ''}\r\n`);
const runCase = (impl, test) => new Promise((resolve) => {
    const log = [];
    const servers = [];
    const sockets = new Set();
    let ended = false;
    const end = (entry) => {
        if (ended) return;
        ended = true;
        if (entry) log.push(entry);
        clearTimeout(timer);
        for (const server of servers) server.close();
        for (const socket of sockets) socket.destroy();
        resolve(log.join('\n'));
    };
    const timer = setTimeout(end, 3000, 'timed out');
    const t = {
        onFinished: impl,
        isFinished: impl.isFinished,
        log: (entry) => log.push(entry),
        done: () => end(),
        server: (handler) => {
            const server = http.createServer(handler);
            server.on('connection', (socket) => sockets.add(socket));
            servers.push(server);
            return server;
        },
        listen: (server, listening) => server.listen(0, '127.0.0.1', () => listening(server.address().port)),
        connect: (port, connected) => {
            const socket = net.connect(port, '127.0.0.1', connected);
            sockets.add(socket);
            return socket;
        },
        get: (server) => t.listen(server, (port) => http.get({ host: '127.0.0.1', port, agent: false }, (res) => res.resume()).on('error', noop)),
        /* a listener that logs its error, whether it got msg, and its async context, then calls next */
        listener: (name, msg, next) => (error, actual) => {
            log.push(`${name}: ${describeError(error)}${actual === msg ? '' : ', another message'}, store ${storage.getStore()}`);
            if (next) next(error);
        }
    };
    test(t);
});

/* a CONNECT (or Upgrade) request with a body; on the server, onrequest(req, socket, head); the client
 * writes "ping" once it is through and ends on the answer */
const ACCEPT = { connect: 'HTTP/1.1 200 OK\r\n\r\n', upgrade: 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: Raw\r\n\r\n' };
const tunnel = (t, kind, body, onrequest) => {
    const server = t.server((req, res) => {
        res.statusCode = 405;
        res.end();
    });
    server.on(kind, onrequest);
    t.listen(server, (port) => {
        const options = kind === 'connect' ? { method: 'CONNECT', path: '127.0.0.1:80' } : { headers: { Connection: 'Upgrade', Upgrade: 'Raw' } };
        const client = http.request({ host: '127.0.0.1', port, agent: false, ...options }).on('error', noop);
        client.on(kind, (res, socket) => {
            socket.write('ping');
            socket.on('data', (chunk) => {
                t.log(`client got ${chunk}`);
                socket.end();
                t.done();
            });
        });
        client.end(body);
    });
};

const SUITE = {
    'readme: closing a file stream once the response finishes': (t) => t.get(t.server((req, res) => {
        const stream = fs.createReadStream(__filename);
        stream.pipe(res);
        t.onFinished(res, t.listener('listener', res, () => {
            stream.destroy();
            t.log(`stream destroyed ${stream.destroyed}`);
            t.done();
        }));
    })),
    'readme: the data of a request is read when it finishes': (t) => {
        const server = t.server((req, res) => {
            let data = '';
            req.setEncoding('utf8');
            req.on('data', (str) => {
                data += str;
            });
            t.onFinished(req, t.listener('listener', req, () => {
                t.log(`data ${data}`);
                res.end();
                t.done();
            }));
        });
        t.listen(server, (port) => http.request({ host: '127.0.0.1', port, method: 'POST', agent: false }).on('error', noop).end('some data'));
    },
    'onFinished(res) given an unknown object': (t) => {
        const msg = {};
        t.onFinished(msg, t.listener('listener', msg, t.done));
    },
    'onFinished(res) when the response finishes': (t) => t.get(t.server((req, res) => {
        t.onFinished(res, t.listener('listener', res, t.done));
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(res) when called after finish': (t) => t.get(t.server((req, res) => {
        t.onFinished(res, t.listener('first', res, () => t.onFinished(res, t.listener('second', res, t.done))));
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(res) when called after finish, in an async context': (t) => t.get(t.server((req, res) => {
        t.onFinished(res, () => storage.run('store', () => t.onFinished(res, t.listener('second', res, t.done))));
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(res) in an async context': (t) => t.get(t.server((req, res) => {
        storage.run('store', () => t.onFinished(res, t.listener('listener', res, t.done)));
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(res) when using keep-alive': (t) => {
        let first;
        let socket;
        const server = t.server((req, res) => {
            t.onFinished(res, (error) => {
                t.log(`listener: ${describeError(error)}, ${first === undefined ? 'first request' : first === req ? 'first request again' : 'second request'}`);
                if (first !== undefined) return t.done();
                first = req;
                writeRequest(socket);
            });
            res.end();
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket));
        });
    },
    'onFinished(res) when requests pipelined': (t) => {
        let count = 0;
        let data = '';
        let socket;
        const responses = [];
        const server = t.server((req, res) => {
            responses.push(res);
            t.onFinished(res, (error) => {
                t.log(`response listener: ${describeError(error)}, ${responses[0] === res ? 'first queued' : 'not first queued'}`);
                responses.shift();
                if (responses.length === 0) socket.end();
                else responses[0].end('response b');
            });
            t.onFinished(req, (error) => {
                t.log(`request listener: ${describeError(error)}`);
                if (++count !== 2) return;
                t.log(`queued responses ${responses.length}`);
                responses[0].end('response a');
            });
            if (responses.length === 1) writeRequest(socket);
            req.resume();
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket));
            socket.on('data', (chunk) => {
                data += chunk.toString('latin1');
            });
            socket.on('end', () => {
                t.log(`client got a ${data.includes('response a')}, b ${data.includes('response b')}`);
                t.done();
            });
        });
    },
    'onFinished(res) when the response errors': (t) => {
        let socket;
        const server = t.server((req, res) => {
            t.onFinished(res, t.listener('listener', res, () => {
                t.log(`isFinished ${t.isFinished(res)}`);
                t.done();
            }));
            socket.on('error', noop);
            socket.write('W');
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket, true));
        });
    },
    'onFinished(res) when the request aborts': (t) => {
        let client;
        const server = t.server((req, res) => {
            t.onFinished(res, t.listener('listener', res, () => {
                t.log(`isFinished res ${t.isFinished(res)}, req ${t.isFinished(req)}`);
                t.done();
            }));
            setTimeout(() => client.abort(), 0);
        });
        t.listen(server, (port) => {
            client = http.get({ host: '127.0.0.1', port, agent: false });
            client.on('error', noop);
        });
    },
    'onFinished(res) when called many times': (t) => t.get(t.server((req, res) => {
        const warnings = [];
        const onwarning = (warning) => warnings.push(warning.name);
        process.on('warning', onwarning);
        for (let i = 0; i < 400; i++) t.onFinished(res, noop);
        t.onFinished(res, t.listener('listener', res, () => {
            process.removeListener('warning', onwarning);
            t.log(`warnings ${warnings.join() || 'none'}`);
            t.done();
        }));
        t.log(`listeners: finish ${res.listenerCount('finish')}, end ${res.listenerCount('end')}`);
        res.end();
    })),
    'isFinished(res) before and after the response finishes': (t) => t.get(t.server((req, res) => {
        t.log(`before ${t.isFinished(res)}`);
        t.onFinished(res, t.listener('listener', res, () => {
            t.log(`after ${t.isFinished(res)}`);
            t.done();
        }));
        res.end();
    })),
    'isFinished(res) when requests pipelined': (t) => {
        let count = 0;
        let socket;
        const responses = [];
        const server = t.server((req, res) => {
            responses.push(res);
            t.onFinished(req, (error) => {
                t.log(`request listener: ${describeError(error)}`);
                if (++count !== 2) return;
                t.log(`isFinished ${t.isFinished(responses[0])}, ${t.isFinished(responses[1])}`);
                responses[0].end();
                responses[1].end();
                socket.end();
                t.done();
            });
            if (responses.length === 1) writeRequest(socket);
            req.resume();
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket));
        });
    },
    'isFinished(res) when pipelined requests abort': (t) => {
        let count = 0;
        let requests = 0;
        let socket;
        const server = t.server((req) => {
            requests++;
            t.onFinished(req, (error) => {
                t.log(`request listener ${++count}: ${describeError(error)}`);
                if (count !== 1) return t.done();
                socket.on('error', noop);
                socket.destroy();
            });
            req.resume();
            if (requests === 1) writeRequest(socket, true);
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket));
        });
    },
    'onFinished(req) when the request finishes': (t) => t.get(t.server((req, res) => {
        t.onFinished(req, t.listener('listener', req, t.done));
        req.resume();
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(req) when called after finish': (t) => t.get(t.server((req, res) => {
        t.onFinished(req, t.listener('first', req, () => t.onFinished(req, t.listener('second', req, t.done))));
        req.resume();
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(req) when called after finish, in an async context': (t) => t.get(t.server((req, res) => {
        t.onFinished(req, () => storage.run('store', () => t.onFinished(req, t.listener('second', req, t.done))));
        req.resume();
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(req) in an async context': (t) => t.get(t.server((req, res) => {
        storage.run('store', () => t.onFinished(req, t.listener('listener', req, t.done)));
        req.resume();
        setTimeout(() => res.end(), 0);
    })),
    'onFinished(req) when using keep-alive': (t) => {
        let first;
        let socket;
        const server = t.server((req, res) => {
            let data = '';
            t.onFinished(req, (error) => {
                t.log(`listener: ${describeError(error)}, data ${data}, ${first === undefined ? 'first request' : first === req ? 'first request again' : 'second request'}`);
                if (first !== undefined) return t.done();
                first = req;
                res.end();
                writeRequest(socket, true);
            });
            req.setEncoding('utf8');
            req.on('data', (str) => {
                data += str;
            });
            socket.write('1\r\nA\r\n');
            socket.write('0\r\n\r\n');
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket, true));
        });
    },
    'onFinished(req) when the request errors': (t) => {
        let socket;
        const server = t.server((req) => {
            t.onFinished(req, t.listener('listener', req, () => {
                t.log(`isFinished ${t.isFinished(req)}`);
                t.done();
            }));
            socket.on('error', noop);
            socket.write('W');
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket, true));
        });
    },
    'onFinished(req) when pipelined requests error': (t) => {
        let count = 0;
        let socket;
        let wait = 3;
        const server = t.server((req) => {
            const number = ++count;
            t.onFinished(req, t.listener(`listener ${number}`, req, () => {
                if (!--wait) t.done();
            }));
            if (number === 1) {
                writeRequest(socket, true);
                req.pause();
            } else {
                socket.write('W');
                req.resume();
            }
        });
        t.listen(server, (port) => {
            socket = t.connect(port, () => writeRequest(socket));
            socket.on('close', () => {
                t.log(`client closed after ${count} requests`);
                if (!--wait) t.done();
            });
            socket.resume();
        });
    },
    'onFinished(req) when the request aborts': (t) => {
        let client;
        const server = t.server((req) => {
            t.onFinished(req, t.listener('listener', req, () => {
                t.log(`isFinished ${t.isFinished(req)}`);
                t.done();
            }));
            setTimeout(() => client.abort(), 0);
        });
        t.listen(server, (port) => {
            client = http.get({ host: '127.0.0.1', port, agent: false });
            client.on('error', noop);
        });
    },
    'onFinished(req) when called many times': (t) => t.get(t.server((req, res) => {
        const warnings = [];
        const onwarning = (warning) => warnings.push(warning.name);
        process.on('warning', onwarning);
        for (let i = 0; i < 400; i++) t.onFinished(req, noop);
        t.onFinished(req, t.listener('listener', req, () => {
            process.removeListener('warning', onwarning);
            t.log(`warnings ${warnings.join() || 'none'}`);
            t.done();
        }));
        t.log(`listeners: finish ${req.listenerCount('finish')}, end ${req.listenerCount('end')}`);
        res.end();
    })),
    'isFinished(req) before and after the request finishes': (t) => t.get(t.server((req, res) => {
        t.log(`before ${t.isFinished(req)}`);
        t.onFinished(req, t.listener('listener', req, () => {
            t.log(`after ${t.isFinished(req)}`);
            t.done();
        }));
        req.resume();
        res.end();
    })),
    'isFinished(req) when its data is buffered': (t) => t.get(t.server((req, res) => {
        t.log(`before ${t.isFinished(req)}`);
        req.pause();
        setTimeout(() => {
            t.log(`paused ${t.isFinished(req)}`);
            req.resume();
            res.end();
            t.done();
        }, 10);
    }))
};
for (const kind of ['connect', 'upgrade']) {
    Object.assign(SUITE, {
        [`onFinished(req) of ${kind} when the request finishes`]: (t) => tunnel(t, kind, 'knock, knock', (req, socket, head) => {
            const data = [head];
            t.onFinished(req, t.listener('listener', req, () => {
                t.log(`data ${Buffer.concat(data)}, isFinished ${t.isFinished(req)}`);
                socket.on('data', (chunk) => {
                    t.log(`server got ${chunk}`);
                    socket.end('pong');
                });
                socket.write(ACCEPT[kind]);
            }));
            req.on('data', (chunk) => data.push(chunk));
        }),
        [`onFinished(req) of ${kind} when called after finish`]: (t) => tunnel(t, kind, 'knock, knock', (req, socket, head) => {
            const data = [head];
            t.onFinished(req, t.listener('first', req, () => {
                t.log(`data ${Buffer.concat(data)}`);
                socket.write(ACCEPT[kind]);
            }));
            socket.on('data', (chunk) => {
                t.log(`server got ${chunk}`);
                t.onFinished(req, t.listener('second', req, () => socket.end('pong')));
            });
            req.on('data', (chunk) => data.push(chunk));
        }),
        [`isFinished(req) of ${kind} without a body`]: (t) => tunnel(t, kind, undefined, (req, socket, head) => {
            t.log(`isFinished ${t.isFinished(req)}, head ${head.length}`);
            req.resume();
            socket.on('data', () => socket.end('pong'));
            socket.write(ACCEPT[kind]);
        })
    });
}

/* fake messages and sockets: EventEmitters that log the listeners added and removed and the reads and
 * writes of the properties on-finished looks at */
const PROPERTIES = ['socket', 'writableEnded', 'finished', 'complete', 'upgrade', 'readable', 'writable', 'assignSocket', '__onFinished'];
const EVENTS = ['end', 'finish', 'socket', 'error', 'close'];
const describeValue = (value) => {
    if (typeof value === 'function') return `function ${value.name}${value.queue ? ` with ${value.queue.length} queued` : ''}`;
    if (value && typeof value === 'object') return value instanceof EventEmitter ? value.label : `object${Array.isArray(value.queue) ? ` with ${value.queue.length} queued` : ''}`;
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
};
const makeFake = (label, log, values) => {
    const fake = new EventEmitter();
    fake.label = label;
    for (const key of PROPERTIES) {
        let value = values[key];
        Object.defineProperty(fake, key, {
            configurable: true,
            get() {
                log.push(`${label}.${key}`);
                return value;
            },
            set(next) {
                log.push(`${label}.${key} = ${describeValue(next)}`);
                value = next;
            }
        });
    }
    for (const method of ['on', 'removeListener']) {
        const original = fake[method];
        fake[method] = function (event, fn) {
            log.push(`${label}.${method}(${event}, ${describeValue(fn)})`);
            return original.call(this, event, fn);
        };
    }
    return fake;
};

/* a round of the random set, as data: the starting values of the message and its sockets and the
 * actions; play() runs it on one implementation (other is the other one) and returns the log */
const MESSAGE_VALUES = {
    writableEnded: [undefined, false, false, false, true, 'yes'],
    finished: [undefined, undefined, false, true],
    complete: [undefined, undefined, false, true],
    upgrade: [undefined, undefined, false, true, 1],
    readable: [undefined, true, false],
    assignSocket: [undefined, undefined, undefined, 'emits', 'silent'],
    __onFinished: [undefined, undefined, undefined, undefined, undefined, null, 'object', 'function', 'queue']
};
const SOCKET_VALUES = { writable: [true, true, false, undefined], readable: [true, true, false, undefined] };
const choose = (values) => Object.fromEntries(Object.entries(values).map(([key, list]) => [key, pick(list)]));
const ACTIONS = [
    [30, () => ['attach', pick(['named', 'anonymous']), pick([undefined, 'a', 'b'])]],
    [5, () => ['attach other', pick(['named', 'anonymous'])]],
    [8, () => ['isFinished']],
    [20, () => ['emit', 'msg', pick(['end', 'finish', 'close', 'error', 'socket', 'socket'])]],
    [16, () => ['emit', 'socket', pick(['error', 'close', 'end', 'error without argument'])]],
    [10, () => ['set', 'msg', pick(Object.keys(MESSAGE_VALUES).slice(0, 5)), pick([true, false, undefined])]],
    [5, () => ['set', 'socket', pick(['writable', 'readable']), pick([true, false])]],
    [3, () => ['assignSocket']],
    [3, () => ['set', 'msg', '__onFinished', pick(['object', 'function', 'queue', null])]]
];
const TOTAL = ACTIONS.reduce((sum, [weight]) => sum + weight, 0);
const makeRound = () => {
    const actions = [];
    for (let n = 1 + Math.floor(random() * 10); n > 0; n--) {
        let roll = random() * TOTAL;
        const [, make] = ACTIONS.find(([weight]) => (roll -= weight) < 0);
        actions.push(make());
    }
    const sockets = [choose(SOCKET_VALUES), choose(SOCKET_VALUES), choose(SOCKET_VALUES)];
    return { msg: { socket: pick([undefined, null, 0, 0]), ...choose(MESSAGE_VALUES) }, sockets, actions, socketFirst: random() < 0.5 };
};

let resources = null;
createHook({
    init(id, type) {
        if (resources) resources.push(type);
    }
}).enable();

const play = async (impl, other, round) => {
    const log = [];
    const sockets = round.sockets.map((values, i) => makeFake(`socket${i}`, log, values));
    let next = 0;
    const newSocket = () => sockets[next++ % sockets.length];
    const junk = { object: {}, function: function junk() {}, queue: { queue: [] } };
    const values = { ...round.msg };
    if (values.socket === 0) values.socket = newSocket();
    if (values.__onFinished !== undefined && values.__onFinished !== null) values.__onFinished = junk[values.__onFinished];
    if (values.assignSocket) {
        const emits = values.assignSocket === 'emits';
        values.assignSocket = function assignSocket(socket) {
            log.push(`assignSocket(${socket.label})`);
            this.socket = socket;
            if (emits) this.emit('socket', socket);
        };
    }
    const msg = makeFake('msg', log, values);
    let current = values.socket || null;
    let listeners = 0;
    const listener = (kind) => {
        const name = `L${++listeners}`;
        /* an array element, so that it gets no name */
        const [called] = [function (error, actual) {
            log.push(`${name}(${describeError(error)}, ${actual === msg ? 'msg' : describeValue(actual)}) arguments ${arguments.length}, store ${storage.getStore()}`);
        }];
        return kind === 'named' ? Object.defineProperty(called, 'name', { value: name }) : called;
    };
    for (const action of round.actions) {
        const [kind, target, event, value] = action;
        log.push(`> ${action.join(' ')}`);
        const result = outcome(() => {
            switch (kind) {
                case 'attach': {
                    const fn = listener(target);
                    resources = [];
                    const returned = event ? storage.run(event, () => impl(msg, fn)) : impl(msg, fn);
                    log.push(`resources ${resources.join() || 'none'}`);
                    resources = null;
                    return returned === msg ? 'msg' : returned;
                }
                case 'attach other':
                    return other(msg, listener(target)) === msg ? 'msg' : 'other';
                case 'isFinished':
                    return impl.isFinished(msg);
                case 'emit':
                    if (target === 'msg') {
                        if (event !== 'socket') return msg.emit(event, event === 'error' ? new Error('message error') : undefined);
                        current = newSocket();
                        if (round.socketFirst) msg.socket = current;
                        return msg.emit('socket', current);
                    }
                    if (!current) return 'no socket';
                    if (event === 'error') return current.emit('error', new Error('socket error'));
                    return current.emit(event === 'error without argument' ? 'error' : event);
                case 'set':
                    if (target === 'socket') {
                        if (current) current[event] = value;
                        return current ? 'set' : 'no socket';
                    }
                    msg[event] = event === '__onFinished' && value !== null ? junk[value] : value;
                    return 'set';
                case 'assignSocket':
                    if (typeof values.assignSocket !== 'function') return 'no assignSocket';
                    current = newSocket();
                    return msg.assignSocket(current);
            }
        });
        log.push(result);
    }
    await tick();
    await tick();
    for (const fake of [msg, ...sockets]) log.push(`${fake.label}: ${EVENTS.map((event) => `${event} ${fake.listenerCount(event)}`).join(', ')}`);
    return log.join('\n');
};

/* edge cases: what isFinished() makes of every combination of the properties it looks at, and of
 * other values; listeners that are not functions or have odd names */
const edges = () => {
    const SOCKETS = [undefined, null, { writable: true, readable: true }, { writable: false, readable: true }, { writable: true, readable: false }, {}];
    for (const writableEnded of [undefined, true, false, 'x']) {
        for (const finished of [undefined, true, false, 0]) {
            for (const socket of SOCKETS) {
                for (const complete of [undefined, true, false]) {
                    for (const upgrade of [undefined, true, false, 1]) {
                        for (const readable of [undefined, true, false]) {
                            const msg = { writableEnded, finished, socket, complete, upgrade, readable };
                            compare(`isFinished(${JSON.stringify(msg)})`, outcome(() => reference.isFinished(msg)), outcome(() => onFinished.isFinished(msg)));
                        }
                    }
                }
            }
        }
    }
    for (const value of [null, undefined, 123, 'string', true, false, {}, [], noop, Symbol('x'), 0n]) {
        compare(`isFinished(${String(value)})`, outcome(() => reference.isFinished(value)), outcome(() => onFinished.isFinished(value)));
    }
    const unfinished = () => Object.assign(new EventEmitter(), { writableEnded: false, socket: null });
    const LISTENERS = { null: null, undefined: undefined, string: 'listener', object: {}, 'numeric name': Object.defineProperty(() => {}, 'name', { value: 5 }) };
    for (const [what, listener] of Object.entries(LISTENERS)) {
        for (const [state, make] of [['finished', () => ({})], ['unfinished', unfinished]]) {
            const run = (impl) => {
                const msg = make();
                const attached = outcome(() => impl(msg, listener));
                return `${attached}, then ${outcome(() => msg.emit && msg.emit('finish'))}`;
            };
            compare(`onFinished(${state}, ${what})`, run(reference), run(onFinished));
        }
    }
};

const main = async () => {
    edges();
    for (const [name, test] of Object.entries(SUITE)) {
        const expected = await runCase(reference, test);
        const actual = await runCase(onFinished, test);
        compare(name, expected, actual);
        if (expected.includes('timed out')) console.log(`on-finished: note: on this engine, the reference times out in "${name}"`);
    }
    const ROUNDS = 10000 * SCALE;
    for (let round = 0; round < ROUNDS; round++) {
        const data = makeRound();
        compare(`random ${JSON.stringify(data)}`, await play(reference, onFinished, data), await play(onFinished, reference, data));
    }
    console.log(`on-finished: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
    process.exitCode = failures ? 1 : 0;
};
main();
