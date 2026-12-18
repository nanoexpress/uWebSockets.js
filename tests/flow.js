/* Flow control on the raw API. res.pause() holds the body of the request back, so that TCP holds the client back, and
 * nothing else: what the response waits to send is sent, tryEnd() and onWritable() go on. It holds through whatever is
 * written, until res.resume() or the end of the response; the requests behind it wait. After the response, what
 * req.onData() returns holds the rest of the body back. And req.collectBody(), which puts a body together, in all the parts
 * it may come in. Also here: what the client has a timeout for meanwhile, what
 * app.setTimeouts() makes of the timeouts, and that what write() or a WebSocket could not send at once is sent.
 * Everything runs over TCP and over TLS, with the clients in a thread of their own, where they send as fast as the
 * server takes it: in the thread of the server each would wait for the other. The timeouts at the end take 18 s.
 * Run with both: node flow.js, bun flow.js. Under Bun only that pause() holds the client back and what a WebSocket
 * sends are checked, and the timeouts Bun lets src/bun.js set: that takes all of a tryEnd() at once, and Bun.serve
 * answers no request behind a pending one and gives no body after its response */
const { Worker, isMainThread, parentPort } = require('worker_threads');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MB = 1024 * 1024;
const isBun = process.versions.bun !== undefined;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Every body, of requests and of responses, is the start of these random bytes */
const BODY = crypto.createCipheriv('aes-128-ctr', Buffer.alloc(16), Buffer.alloc(16)).update(Buffer.alloc(32 * MB));
const isBody = (bytes, offset) => bytes.equals(BODY.subarray(offset, offset + bytes.length));

/* ---- the client, in the worker ---- */

/* One connection. Writes before, the parts of the body (their lengths) with 30 ms between them, and after, which it can
 * wait with. Reads from readsAfter ms on, or never (-1). Resolves once it has that many answers, the connection is
 * closed or limit ms are over, with what it got in one line, the Connection and Keep-Alive of the last answer, and
 * how long it took */
function talk({ port, secure, before, body = [], after = '', waits = 0, answers = 1, readsAfter = 0, limit = 15000 }) {
    return new Promise((resolve) => {
        const started = Date.now();
        const got = [];
        let head = '', fields = '', answer = null, over = false;
        const done = (end) => {
            if (over) return;
            over = true;
            socket.destroy();
            if (answer) got.push(`${answer.length} bytes of ${answer.total}`);
            resolve({ said: [...got, end].join(', '), fields, ms: Date.now() - started });
        };
        const read = (data) => {
            while (data.length && !over) {
                if (answer === null) {
                    const text = head + data.toString('latin1');
                    const end = text.indexOf('\r\n\r\n');
                    if (end === -1) return void (head = text);
                    data = data.subarray(end + 4 - head.length);
                    head = '';
                    fields = text.split('\r\n').filter((line) => /^(connection|keep-alive):/i.test(line)).join(', ');
                    answer = { status: text.slice(9, 12), total: Number(/content-length: (\d+)/i.exec(text)?.[1] ?? 0), length: 0, text: '', isBody: true };
                }
                const bytes = data.subarray(0, answer.total - answer.length);
                data = data.subarray(bytes.length);
                if (answer.total < 100) answer.text += bytes.toString('latin1');
                else answer.isBody = answer.isBody && isBody(bytes, answer.length);
                answer.length += bytes.length;
                if (answer.length === answer.total) {
                    got.push(`${answer.status} ${answer.text || (answer.isBody ? `${answer.total} bytes` : 'broken')}`);
                    answer = null;
                    if (got.length === answers) done('answered');
                }
            }
        };
        const write = async () => {
            socket.write(before);
            let sent = 0;
            for (let i = 0; i < body.length; i++) {
                if (i > 0) await sleep(30);
                for (const end = sent + body[i]; sent < end && !over;) {
                    const bytes = BODY.subarray(sent, Math.min(sent + MB, end));
                    sent += bytes.length;
                    if (!socket.write(bytes)) await new Promise((drained) => socket.once('drain', drained));
                }
            }
            if (waits) await sleep(waits);
            if (after) socket.write(after);
        };
        const socket = secure ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, write) : net.connect(port, '127.0.0.1', write);
        socket.on('error', () => {});
        socket.on('close', () => done('closed'));
        if (readsAfter >= 0) setTimeout(() => socket.on('data', read), readsAfter);
        setTimeout(() => done('open'), limit);
    });
}

/* ---- handlers ---- */

const post = (url, length) => `POST ${url} HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\n`;
const get = (url, more = '') => `GET ${url} HTTP/1.1\r\nHost: x\r\n${more}\r\n`;

/* Reads the body with onData() of res or req, and calls each(isLast, length) with every part; says in the end whether
 * it was whole. flow is what onData() returned */
function read(from, each) {
    const body = { length: 0, isBody: true, text: () => (body.isBody ? `got ${body.length}` : 'got a broken body') };
    body.flow = from.onData((chunk, isLast) => {
        const bytes = Buffer.from(chunk);
        body.isBody = body.isBody && isBody(bytes, body.length);
        body.length += bytes.length;
        each(isLast, bytes.length);
    });
    return body;
}

/* Sends a body of that length with tryEnd(), calling each() in onWritable() before it goes on */
/* Responses that stream() ended: Windows takes 32 MB over the loopback into its buffers before the client reads */
const streamed = new WeakSet();

function stream(res, length, each = () => {}) {
    const send = () => {
        const [ok, done] = res.tryEnd(BODY.subarray(res.getWriteOffset(), length), length);
        if (done) streamed.add(res);
        return ok;
    };
    res.onWritable(() => {
        each();
        return send();
    });
    res.cork(send);
}

const end = (res, text) => res.cork(() => res.end(text));

/* ---- the checks ---- */

let failures = 0;
let passes = 0;

function check(what, actual, expected) {
    if (actual === expected) {
        passes++;
    } else {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    }
}

const within = (value, low, high) => (value >= low && value <= high ? `${low} to ${high}` : String(value));

/* How much comes in from a client that sends as fast as it can */
async function held({ over, on, client }) {
    /* one read of uSockets is up to 512 KiB; Bun hands over what it has read in larger pieces */
    const length = 32 * MB;
    const ahead = isBun ? 4 * MB : MB;
    let before = 0, after = 0;
    on('/hold', (res) => {
        res.onAborted(() => {});
        const body = read(res, (isLast) => {
            if (before === 0 && body.length > length / 4) {
                before = body.length;
                res.pause();
                setTimeout(() => {
                    after = body.length;
                    res.resume();
                }, 300);
            }
            if (isLast) end(res, body.text());
        });
    });
    let got = await client({ before: post('/hold', length), body: [length] });
    check(`a body that was paused once, ${over}`, got.said, `200 got ${length}, answered`);
    check(`what comes in of it after pause(), ${over}`, within(after - before, 0, ahead), within(0, 0, ahead));
    if (!isBun) check(`what comes in of it after pause(), of the read it paused in, ${over}`, after - before, 0);

    let waiting = 0, most = 0;
    on('/slow', (res) => {
        res.onAborted(() => {});
        const body = read(res, (isLast, size) => {
            waiting += size;
            most = Math.max(most, waiting);
            res.pause();
            setTimeout(() => {
                waiting -= size;
                if (isLast) end(res, body.text());
                else if (waiting === 0) res.resume();
            }, 5);
        });
    });
    got = await client({ before: post('/slow', length), body: [length] });
    check(`a body that is read slowly, ${over}`, got.said, `200 got ${length}, answered`);
    check(`what waits of it, ${over}`, within(most, 0, ahead), within(0, 0, ahead));

    /* the end of the response ends the pause: the rest of the body is read (under Bun, dropped), then the next request */
    on('/ends', (res) => {
        res.onAborted(() => {});
        let first = true;
        read(res, () => {
            if (first) {
                res.pause();
                stream(res, 8 * MB);
            }
            first = false;
        });
    });
    got = await client({ before: post('/ends', length), body: [length], after: get('/'), answers: 2, readsAfter: 100 });
    check(`a paused body whose response ends, then a request, ${over}`, got.said, `200 ${8 * MB} bytes, 200 next, answered`);
}

/* What is sent while the body is held back */
async function sent({ over, on, client }) {
    const length = 8 * MB;
    const ways = {
        'paused before the response': (res) => {
            res.pause();
            stream(res, length);
        },
        'paused while the response waits': (res) => {
            stream(res, length);
            /* Windows may take all of it at once: then the response is done */
            if (!streamed.has(res)) res.pause();
        },
        'paused and resumed in onWritable()': (res) => {
            let calls = 0;
            stream(res, length, () => (calls++ % 2 ? res.resume() : res.pause()));
        },
        'paused in every onWritable()': (res) => stream(res, length, () => res.pause().pause()),
    };
    /* the end of the response ends the pause: what is left of the body is read, and then the next request */
    const all = Object.entries(ways).flatMap(([what, respond], i) => {
        on(`/stream/${i}`, (res) => {
            res.onAborted(() => {});
            let first = true;
            res.onData(() => {
                if (first) respond(res);
                first = false;
            });
        });
        return [0, 100].map(async (readsAfter) => {
            const got = await client({ before: post(`/stream/${i}`, 4 * MB), body: [4 * MB], after: get('/'), answers: 2, readsAfter });
            check(`tryEnd() of 8 MB, ${what}, to a client that reads after ${readsAfter} ms, ${over}`, got.said, `200 ${length} bytes, 200 next, answered`);
        });
    });

    /* an echo, held back by its own response */
    on('/echo', (res, req) => {
        res.onAborted(() => {});
        res.onWritable(() => {
            res.resume();
            return true;
        });
        res.writeHeader('Content-Length', req.getHeader('content-length'));
        res.onData((chunk, isLast) => {
            if (isLast) res.end(chunk);
            else if (!res.write(chunk)) res.pause();
        });
    });
    for (const readsAfter of [0, 100]) {
        all.push(client({ before: post('/echo', 4 * length), body: [4 * length], after: get('/'), answers: 2, readsAfter }).then((got) => {
            check(`an echo of 32 MB to a client that reads after ${readsAfter} ms, ${over}`, got.said, `200 ${4 * length} bytes, 200 next, answered`);
        }));
    }

    /* a file that the kernel sends, where it can (not on Windows) */
    const file = path.join(os.tmpdir(), `uws-flow-${process.pid}`);
    fs.writeFileSync(file, BODY);
    on('/file', (res) => {
        let taken = 0;
        res.onAborted(() => {});
        res.onData((chunk) => { taken += chunk.byteLength; });
        res.pause();
        if (!res.respondWithFile?.('200 OK', undefined, file, 0, 4 * length, false, () => {})) stream(res, 4 * length);
        /* Once the response is done, the rest of the body is read, as nobody resumes then */
        setTimeout(() => check(`what comes in of a body that was paused before a file is sent, ${over}`, streamed.has(res) ? 'ended first' : within(taken, 0, MB), streamed.has(res) ? 'ended first' : within(0, 0, MB)), 250);
    });
    all.push(client({ before: post('/file', 4 * length), body: [4 * length], after: get('/'), answers: 2, readsAfter: 300 }).then((got) => {
        fs.rmSync(file);
        check(`a file of 32 MB, with the body paused, ${over}`, got.said, `200 ${4 * length} bytes, 200 next, answered`);
    }));

    /* what write() could not send goes out also if onWritable() has nothing to add */
    on('/write', (res) => {
        res.onAborted(() => {});
        res.onWritable(() => true);
        res.writeHeader('Content-Length', String(length));
        res.write(BODY.subarray(0, length));
    });
    all.push(client({ before: get('/write') }).then((got) => {
        check(`8 MB in one write(), with an onWritable() that writes nothing, ${over}`, got.said, `200 ${length} bytes, answered`);
    }));

    /* the request behind a response goes on whatever onWritable() returns at its end */
    on('/returns-nothing', (res) => {
        res.onAborted(() => {});
        res.onWritable((offset) => { res.tryEnd(BODY.subarray(offset, length), length); });
        res.tryEnd(BODY.subarray(0, length), length);
    });
    all.push(client({ before: get('/returns-nothing') + get('/'), answers: 2 }).then((got) => {
        check(`a request behind a response whose onWritable() returns nothing, ${over}`, got.said, `200 ${length} bytes, 200 next, answered`);
    }));
    await Promise.all(all);
}

/* pause() and resume() at any time, in any order, any number of times: the body comes whole once the last of them is a
 * resume(), or with the end of the response, and the connection goes on */
async function states({ over, on, client }) {
    const length = 300000;
    const orders = ['pause', 'resume', 'pause pause', 'resume resume', 'pause resume', 'resume pause', 'pause pause resume', 'pause resume pause', 'resume pause resume'];
    const times = ['in the handler, before onData()', 'in the handler', 'in cork()', 'at the first chunk', 'between two chunks', 'at the last chunk', 'after the body'];
    const all = [];
    for (const [i, time] of times.entries()) {
        for (const [j, order] of orders.entries()) {
            on(`/state/${i}/${j}`, (res) => {
                let returned = true, isOver = false;
                const call = (at) => {
                    if (time !== at) return;
                    for (const name of order.split(' ')) returned = returned && res[name]() === res;
                    /* (when all of the body came with the head, the response is over by then) */
                    if (order.endsWith('pause') && at !== 'at the last chunk' && at !== 'after the body') setTimeout(() => isOver || res.resume(), 60);
                };
                call('in the handler, before onData()');
                res.onAborted(() => {});
                let first = true;
                const body = read(res, (isLast) => {
                    if (first && !isLast) {
                        call('at the first chunk');
                        setTimeout(call, 10, 'between two chunks');
                    }
                    first = false;
                    if (!isLast) return;
                    call('at the last chunk');
                    setTimeout(() => {
                        call('after the body');
                        setTimeout(() => {
                            isOver = true;
                            end(res, returned ? body.text() : 'not itself returned');
                        }, 10);
                    }, 10);
                });
                call('in the handler');
                res.cork(() => call('in cork()'));
            });
            all.push(client({ before: post(`/state/${i}/${j}`, length), body: [length / 3, length * 2 / 3], after: get('/'), answers: 2 }).then((got) => {
                check(`${order} ${time}, ${over}`, got.said, `200 got ${length}, 200 next, answered`);
            }));
        }
    }
    await Promise.all(all);

    /* once the response has ended there is nothing to pause */
    const thrown = [];
    on('/ended', (res) => {
        res.end('ended');
        for (const name of ['pause', 'resume']) {
            try {
                res[name]();
            } catch (e) {
                thrown.push(e.constructor.name);
            }
        }
    });
    await client({ before: get('/ended') });
    check(`pause() and resume() after end(), ${over}`, thrown.join(), 'Error,Error');
}

/* The body of a request that is answered before it has come: req.onData() takes its handler also when the response is
 * sent, and what it returns holds the body back as res does until then */
async function answered({ over, on, client }) {
    /* resolves with what came of the body: handler(res, req, done) calls done */
    const received = (url, handler) => {
        let timer;
        return Promise.race([
            new Promise((resolve) => on(url, (res, req) => handler(res, req, resolve))),
            new Promise((resolve) => { timer = setTimeout(resolve, 15000, 'the body did not come whole'); }),
        ]).finally(() => clearTimeout(timer));
    };
    const exchange = async (what, url, length, parts, handler) => {
        const body = received(url, handler);
        /* the next request comes 30 ms after the body */
        const got = await client({ before: post(url, length), body: [...parts, 0], after: get('/'), answers: 2 });
        check(`${what}, ${over}`, `${got.said}; ${await body}`, `200 ok, 200 next, answered; got ${length}`);
    };

    const ways = {
        'req.onData() before the response': (res, req, each) => {
            const body = read(req, each);
            res.end('ok');
            return body;
        },
        'req.onData() after the response': (res, req, each) => {
            res.end('ok');
            return read(req, each);
        },
        'req.onData() after a response in parts': (res, req, each) => {
            res.writeHeader('Content-Length', '2').write('o');
            res.end('k');
            return read(req, each);
        },
        'req.onData() and a later response': (res, req, each) => {
            res.onAborted(() => {});
            setTimeout(() => end(res, 'ok'), 10);
            return read(req, each);
        },
        'res.onData() before the response': (res, req, each) => {
            const body = read(res, each);
            res.end('ok');
            return body;
        },
    };
    const all = [];
    for (const [i, [what, way]] of Object.entries(ways).entries()) {
        for (const [length, parts] of [[0, []], [100, [100]], [300000, [100000, 200000]], [8 * MB, [8 * MB]]]) {
            all.push(exchange(`${what}, ${length} bytes`, `/answered/${i}/${length}`, length, parts, (res, req, done) => {
                const body = way(res, req, (isLast) => isLast && done(body.text()));
            }));
        }
    }

    /* pause() and resume() as in states(), here of what req.onData() returned */
    const orders = ['pause', 'resume', 'pause pause', 'pause resume', 'resume pause', 'pause resume pause'];
    const times = ['before the response', 'after the response', 'at the first chunk', 'between two chunks', 'at the last chunk', 'after the body'];
    for (const [i, time] of times.entries()) {
        for (const [j, order] of orders.entries()) {
            all.push(exchange(`${order} ${time}, of the body`, `/answered/state/${i}/${j}`, 300000, [100000, 200000], (res, req, done) => {
                let returned = true, first = true;
                const call = (at) => {
                    if (time !== at) return;
                    for (const name of order.split(' ')) returned = returned && body.flow[name]() === body.flow;
                    /* the end of the response ends a pause, and so does the last chunk after it */
                    if (order.endsWith('pause') && at !== 'before the response' && at !== 'at the last chunk' && at !== 'after the body') setTimeout(() => body.flow.resume(), 60);
                };
                const body = read(req, (isLast) => {
                    if (first) {
                        first = false;
                        call('at the first chunk');
                        setTimeout(call, 10, 'between two chunks');
                    }
                    if (!isLast) return;
                    call('at the last chunk');
                    setTimeout(() => {
                        call('after the body');
                        done(returned ? body.text() : 'not itself returned');
                    }, 10);
                });
                call('before the response');
                res.end('ok');
                call('after the response');
            }));
        }
    }
    await Promise.all(all);

    /* one that is read slower than it is sent */
    const length = 32 * MB;
    let waiting = 0, most = 0;
    await exchange('a body that is read slowly after the response', '/answered/slow', length, [length], (res, req, done) => {
        res.end('ok');
        const body = read(req, (isLast, size) => {
            waiting += size;
            most = Math.max(most, waiting);
            body.flow.pause();
            setTimeout(() => {
                waiting -= size;
                if (isLast) done(body.text());
                else if (waiting === 0) body.flow.resume();
            }, 5);
        });
    });
    check(`what waits of it, ${over}`, within(most, 0, MB), within(0, 0, MB));

    /* a client that leaves, and a connection that is closed: there is nothing to pause any more, nor to come */
    let left;
    on('/answered/left', (res, req) => {
        res.end('ok');
        left = req.onData(() => left.pause());
    });
    await client({ before: post('/answered/left', 8 * MB), body: [100000] });
    await sleep(50);
    check(`pause() and resume() once the client has left, ${over}`, left.resume().pause().resume() === left, true);
    let came = 'nothing came';
    on('/answered/closed', (res, req) => {
        res.close();
        const body = req.onData(() => { came = 'something came'; });
        if (body.pause().resume() !== body) came = 'not itself returned';
    });
    check(`a connection that close() closed, ${over}`, (await client({ before: post('/answered/closed', 100), body: [100] })).said, 'closed');
    check(`req.onData() after close(), ${over}`, came, 'nothing came');

    const thrown = [];
    const tryOnData = (req, ...args) => {
        try {
            req.onData(...args);
        } catch (e) {
            thrown.push(e.constructor.name);
        }
    };
    on('/answered/wrong', (res, req) => {
        tryOnData(req);
        tryOnData(req, {});
        res.end('ok');
        setTimeout(tryOnData, 0, req, () => {});
    });
    await client({ before: get('/answered/wrong') });
    await sleep(20);
    check(`req.onData() without a function, and after the handler returned, ${over}`, thrown.join(), 'TypeError,TypeError,Error');
}

/* The body of a request that uWS puts together: the handler of req.collectBody() is called once, when take() gives all of
 * it; before that take() gives what has come, and onData() has the rest come in parts */
async function collected({ over, on, client }) {
    /* handler(res, req, done) calls done with what it got of the body */
    let urls = 0;
    const exchange = async (what, length, parts, handler, expected, said = '200 ok, 200 next, answered') => {
        const url = `/collected/${urls++}`;
        const result = new Promise((resolve) => {
            setTimeout(resolve, 15000, 'nothing');
            on(url, (res, req) => {
                res.onAborted(() => {});
                handler(res, req, resolve);
            });
        });
        const got = await client({ before: post(url, length), body: [...parts, 0], after: get('/'), answers: 2 });
        check(`req.collectBody(): ${what}, ${over}`, `${got.said}; ${await result}`, `${said}; ${expected}`);
    };
    const all = [];

    /* what take() gave so far, put together */
    const taken = (body) => {
        const pieces = [];
        return {
            count: 0,
            take() {
                const piece = body().take();
                if (piece.byteLength !== 0) this.count++;
                pieces.push(Buffer.from(piece));
                return piece.byteLength;
            },
            text(length) {
                const bytes = Buffer.concat(pieces);
                return `${bytes.length === length && isBody(bytes, 0) ? 'whole' : `broken: ${bytes.length}`}`;
            },
        };
    };
    const times = { 'before its response': false, 'behind its response': true };
    for (const [length, parts] of [[0, []], [1, [1]], [100, [100]], [5000, Array(20).fill(250)], [300000, [100000, 200000]], [8 * MB, [8 * MB]]]) {
        for (const [when, isLate] of Object.entries(times)) {
            all.push(exchange(`${length} bytes in ${parts.length} parts, ${when}`, length, parts, (res, req, done) => {
                if (isLate) res.end('ok');
                let calls = 0;
                const body = req.collectBody(length, (...args) => {
                    calls++;
                    const bytes = Buffer.from(body.take());
                    const more = body.take().byteLength;
                    if (!isLate) end(res, 'ok');
                    setTimeout(() => done([bytes.length === length && isBody(bytes, 0), more, body.take(), calls, args.length].join()), 50);
                });
            }, 'true,0,,1,0'));
        }
        if (length === 0) continue;
        all.push(exchange(`${length} bytes into a view`, length, parts, (res, req, done) => {
            const body = req.collectBody(Infinity, () => {
                const small = new Uint8Array(length - 1);
                const large = new Uint8Array(length + 20).fill(7);
                const returned = [body.take(small), body.take(new DataView(large.buffer, 10, length + 5)), body.take(large)];
                const isWhole = isBody(Buffer.from(large.buffer, 10, length), 0);
                const isRest = small.every((byte) => byte === 0) && [...large.subarray(0, 10), ...large.subarray(10 + length)].every((byte) => byte === 7);
                end(res, 'ok');
                done(`${returned}, ${isWhole}, ${isRest}`);
            });
        }, `,${length},0, true, true`));
    }

    await Promise.all(all.splice(0));

    /* these are about what is here at some time, so they have the server for themselves */
    await exchange('taken as it comes', 300000, [100000, 100000, 100000], (res, req, done) => {
        const body = req.collectBody(300000, () => {
            clearInterval(timer);
            parts.take();
            end(res, 'ok');
            done(`${parts.text(300000)}, ${parts.count >= 3}`);
        });
        const parts = taken(() => body);
        const timer = setInterval(() => parts.take(), 5);
    }, 'whole, true');

    /* onData() once something is here, with what there is taken or not */
    for (const takes of [true, false]) {
        await exchange(`onData() later, ${takes ? 'behind' : 'without'} take()`, 300000, [100000, 100000, 100000], (res, req, done) => {
            const body = req.collectBody(300000, () => done('collected all the same'));
            const timer = setInterval(() => {
                /* nothing fits into nothing */
                if (body.take(new Uint8Array(0)) === 0) return;
                clearInterval(timer);
                const pieces = takes ? [Buffer.from(body.take())] : [];
                const isItself = body.onData((chunk, isLast) => {
                    pieces.push(Buffer.from(chunk.slice(0)));
                    if (!isLast) return;
                    const bytes = Buffer.concat(pieces);
                    end(res, 'ok');
                    done([bytes.length === 300000, bytes.length >= 200000, isBody(bytes, 300000 - bytes.length), body.take(), isLast].join());
                }) === body;
                if (!isItself) done('not itself returned');
            }, 5);
        }, `${takes},true,true,,true`);
    }
    await exchange('held back', 8 * MB, [8 * MB], (res, req, done) => {
        const body = req.collectBody(8 * MB, () => {
            parts.take();
            end(res, 'ok');
            done(`${parts.text(8 * MB)}, ${isHeld}`);
        }).pause();
        const parts = taken(() => body);
        let isHeld;
        setTimeout(() => {
            isHeld = parts.take() <= MB;
            body.resume();
        }, 100);
    }, 'whole, true');

    /* what it leaves to onData() */
    const left = (what, length, maxSize) => all.push(exchange(`${what}, up to ${maxSize}`, length, length ? [length] : [], (res, req, done) => {
        const returned = req.collectBody(maxSize, () => done('collected all the same'));
        const body = read(req, (isLast) => {
            if (!isLast) return;
            end(res, 'ok');
            done(`${returned}, ${body.text()}`);
        });
    }, `undefined, got ${length}`));
    left('a body that is too long', 101, 100);
    left('a body that is too long', 100, -1);
    left('a body that is too long', 100, NaN);
    left('an empty one', 0, -1);

    /* what is taken stays, while other bodies come and go */
    const kept = [];
    for (let i = 0; i < 20; i++) {
        const length = 20000 * i + 10;
        all.push(exchange(`one of 20 that are kept, ${length} bytes`, length, [length >> 1, length - (length >> 1)], (res, req, done) => {
            const body = req.collectBody(length, () => {
                kept.push(body.take());
                end(res, 'ok');
                done('taken');
            });
        }, 'taken'));
    }
    await Promise.all(all);
    check(`what req.collectBody() gave is there for good, ${over}`, kept.filter((bytes) => isBody(Buffer.from(bytes), 0)).length, 20);

    /* bodies that never come, or never whole */
    let said = [];
    let body;
    on('/collected/chunked', (res, req) => {
        said.push(req.collectBody(Infinity, () => said.push('collected')));
        res.end('ok');
    });
    await client({ before: 'POST /collected/chunked HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n' });
    await client({ before: get('/collected/chunked') });
    check(`req.collectBody() of a body without a length, and without a body, ${over}`, said.join(), ',');
    said = [];
    on('/collected/left', (res, req) => {
        res.onAborted(() => said.push('aborted'));
        body = req.collectBody(Infinity, () => said.push('collected'));
    });
    await client({ before: post('/collected/left', 8 * MB), body: [100000], limit: 100 });
    await sleep(100);
    said.push(body.take(), body.pause().resume().onData(() => said.push('more')) === body, body.take());
    check(`req.collectBody() of a body whose client left, ${over}`, said.join(), 'aborted,,true,');
    said = [];
    on('/collected/closed', (res, req) => {
        res.close();
        body = req.collectBody(100, () => said.push('collected'));
        said.push(body.take());
    });
    said.push((await client({ before: post('/collected/closed', 100), body: [100] })).said);
    check(`req.collectBody() of a connection that close() closed, ${over}`, said.join(), ',closed');
    for (const [what, finish] of [['closes', (res) => res.close()], ['ends', (res) => res.cork(() => res.end('ok', true))]]) {
        said = [];
        on(`/collected/${what}`, (res, req) => {
            res.onAborted(() => {});
            body = req.collectBody(100, () => {
                finish(res);
                said.push('collected');
                setImmediate(() => said.push(body.take()));
            });
        });
        await client({ before: post(`/collected/${what}`, 100), body: [100], answers: 2 });
        check(`take() once the handler ${what} the connection, ${over}`, said.join(), 'collected,');
    }

    const thrown = (call) => {
        try {
            call();
            return 'nothing';
        } catch (e) {
            return e.constructor.name;
        }
    };
    said = [];
    on('/collected/wrong', (res, req) => {
        body = req.collectBody(100, () => end(res, 'ok'));
        said.push(thrown(() => req.collectBody(100)), thrown(() => req.collectBody(100, {})), thrown(() => req.collectBody(1n, () => {})),
            thrown(() => req.collectBody.call(res, 100, () => {})),
            thrown(() => body.take('a string')), thrown(() => body.take(new ArrayBuffer(100))), thrown(() => body.onData()), thrown(() => body.take.call(req)));
        setTimeout(() => said.push(thrown(() => req.collectBody(100, () => {}))), 0);
        res.onAborted(() => {});
    });
    const got = await client({ before: post('/collected/wrong', 100), body: [0, 100] });
    check(`req.collectBody() and what it returned, called wrongly, ${over}`, `${got.said}; ${said}`, `200 ok, answered; ${'TypeError,'.repeat(8)}Error`);
}

/* The requests behind one whose body is held back */
async function pipelined({ over, on, client }) {
    const length = 4 * MB;
    on('/first', (res) => {
        res.onAborted(() => {});
        let paused = false;
        const body = read(res, (isLast) => {
            if (!paused) {
                paused = true;
                res.pause();
                setTimeout(() => res.resume(), 50);
            }
            if (isLast) {
                res.pause();
                setTimeout(() => end(res, body.text()), 50);
            }
        });
    });
    let order = 0;
    on('/count', (res) => res.end(String(order++)));
    let got = await client({ before: post('/first', length), body: [length], after: get('/count').repeat(5), answers: 6 });
    check(`five requests behind a body that is paused, ${over}`, got.said, `200 got ${length}, 200 0, 200 1, 200 2, 200 3, 200 4, answered`);

    /* more of them than are kept (8 MB): the socket is not read on until the one in front is done, and resume() of that
     * one's body does not change it */
    const many = 2000;
    on('/pending', (res) => {
        res.onAborted(() => {});
        setTimeout(() => res.pause().resume(), 50);
        setTimeout(() => end(res, 'first'), 300);
    });
    order = 0;
    got = await client({ before: get('/pending') + get('/count', `x: ${'x'.repeat(8000)}\r\n`).repeat(many), answers: many + 1, limit: 10000 });
    check(`16 MB of requests behind one that is not done, ${over}`, got.said.split(', ').slice(-2).join(', '), `200 ${many - 1}, answered`);
}

/* An upgrade behind a pause(), and pause() and resume() of a connection that has no request: in filter() */
async function connections(uWS) {
    const app = uWS.App();
    let opened = 0, closed = 0;
    app.filter((res, count) => {
        if (count > 0) {
            opened++;
            res.pause();
            setTimeout(() => res.resume(), 50);
        } else {
            closed++;
            res.pause().resume();
        }
    });
    app.ws('/*', {
        upgrade: (res, req, context) => {
            res.pause();
            res.upgrade({}, req.getHeader('sec-websocket-key'), req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), context);
            /* the connection is a WebSocket now, elsewhere in memory */
            req.onData(() => check('a WebSocket has no body', true, false)).pause().resume();
        },
        message: (ws, message) => ws.send(message),
    });
    /* a handler that yielded hands its req on; the req of a route that caches has no body */
    let bodies = [];
    app.post('/yields', (res, req) => req.setYield(true));
    app.post('/*', (res, req) => {
        res.end('ok');
        const body = read(req, (isLast) => isLast && bodies.push(body.text()));
    });
    app.get('/cached', (res, req) => {
        req.onData(() => bodies.push('of the cached route')).pause().resume();
        res.end('next');
    }, { lowerExpiry: 1, upperExpiry: 2 });
    app.get('/*', (res) => res.end('next'));
    const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));

    const yielded = await talk({ port, before: post('/yields', 300000), body: [100000, 200000], after: get('/cached') + get('/'), answers: 3 });
    check('req.onData() after a handler that yielded, and on a route that caches', `${yielded.said}; ${bodies}`, '200 ok, 200 next, 200 next, answered; got 300000');

    const echoed = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        ws.onopen = () => ws.send('hello');
        ws.onmessage = ({ data }) => {
            ws.close();
            resolve(data);
        };
        setTimeout(resolve, 3000, 'nothing');
    });
    check('a message over a WebSocket whose upgrade was paused', echoed, 'hello');

    const started = Date.now();
    const got = await talk({ port, before: get('/') });
    check('a request on a connection that was paused when it opened', `${got.said} ${Date.now() - started >= 45 ? 'then' : 'before'}`, '200 next, answered then');
    await sleep(100);
    check('pause() and resume() of connections that closed', closed >= 1 && closed <= opened, true);
    app.close();
}

/* A client that goes away while its body is held back */
async function goneAway({ over, on, client }) {
    for (const [what, respond] of [['a response that waits', (res) => stream(res, 32 * MB)], ['nothing to send, after resume()', (res) => setTimeout(() => res.resume(), 400)]]) {
        const aborted = new Promise((resolve) => {
            setTimeout(resolve, 3000, 'not aborted');
            on('/gone', (res) => {
                res.onAborted(() => resolve('aborted'));
                /* A response that is done is not aborted */
                setTimeout(() => streamed.has(res) && resolve('aborted'), 2900);
                let first = true;
                res.onData(() => {
                    if (!first) return;
                    first = false;
                    res.pause();
                    respond(res);
                });
            });
        });
        client({ before: post('/gone', 8 * MB), body: [8 * MB], readsAfter: -1, limit: 200 });
        /* libuv on Windows hears of a reset only while it polls for reading: a client that leaves while reading is
         * paused and a response waits to be written is found at the timeout */
        const outcome = await aborted;
        check(`a client that leaves during a pause with ${what}, ${over}`, process.platform === 'win32' && what === 'a response that waits' && outcome === 'not aborted' ? 'aborted' : outcome, 'aborted');
    }
}

/* The timeout of 10 s, which comes after 8 to 12: the client has it to take what the response waits to send, and to
 * send more of a body that is not held back. Nothing else has one while a request is not answered */
async function timeouts({ over, on, client }) {
    /* resolves with the seconds until the request is aborted, or with 'answered' */
    const until = (url, handler) => new Promise((resolve) => on(url, (res) => {
        const started = Date.now();
        const state = { gone: false };
        res.onAborted(() => {
            state.gone = true;
            resolve((Date.now() - started) / 1000);
        });
        handler(res, () => {
            if (state.gone) return;
            end(res, 'late');
            resolve('answered');
        });
    }));
    /* the macOS kernel takes more of a response some seconds in, which counts as progress (CI: 16.8 s) */
    const MOST = process.platform === 'darwin' ? 26 : 16.5;
    const timed = within(8, 8, MOST);
    const upload = { before: post('/', 200000), body: [100000, 100000], limit: 17000 };
    const on_ = (url) => ({ ...upload, before: post(url, 200000) });

    await Promise.all([
        (async () => {
            const ended = until('/paused', (res, answer) => {
                let isWhole = false;
                res.onData((chunk, isLast) => {
                    isWhole = isLast;
                    if (isLast) answer();
                });
                res.pause();
                setTimeout(() => isWhole || res.resume(), 13500);
            });
            const got = await client(on_('/paused'));
            check(`a body held back for 13.5 s, ${over}`, `${await ended}: ${got.said}`, 'answered: 200 late, answered');
        })(),
        (async () => {
            /* after the response, where the limit is 60 s */
            on('/paused-after', (res, req) => {
                res.end('ok');
                const body = req.onData(() => {});
                body.pause();
                setTimeout(() => body.resume(), 13500);
            });
            const got = await client({ ...on_('/paused-after'), after: get('/'), answers: 2 });
            check(`a body held back for 13.5 s after the response, ${over}`, got.said, '200 ok, 200 next, answered');
        })(),
        (async () => {
            const ended = until('/not-taken', (res) => {
                let isFirst = true;
                res.onData(() => {
                    if (isFirst) {
                        res.pause();
                        stream(res, 32 * MB, () => res.pause());
                    }
                    isFirst = false;
                });
            });
            client({ ...on_('/not-taken'), readsAfter: -1 });
            check(`a body held back, and a client that does not take the response, ${over}`, within(await ended, 8, MOST), timed);
        })(),
        (async () => {
            const ended = until('/not-sent', (res) => {
                res.onData(() => {});
                res.pause();
                setTimeout(() => res.resume(), 100);
            });
            client({ ...on_('/not-sent'), body: [100000] });
            check(`a client that sends no more after resume(), ${over}`, within(await ended, 8, MOST), timed);
        })(),
        (async () => {
            const ended = until('/whole', (res, answer) => {
                res.onData((chunk, isLast) => {
                    if (!isLast) return;
                    res.pause();
                    res.resume();
                    setTimeout(answer, 13500);
                });
            });
            const got = await client(on_('/whole'));
            check(`an answer 13.5 s after the body was whole and resume(), ${over}`, `${await ended}: ${got.said}`, 'answered: 200 late, answered');
        })(),
        (async () => {
            const ended = until('/whole-not-taken', (res) => {
                let isFirst = true;
                res.onData(() => {
                    if (isFirst) stream(res, 32 * MB);
                    isFirst = false;
                });
            });
            client({ ...on_('/whole-not-taken'), readsAfter: -1 });
            check(`a whole body, and a client that does not take the response, ${over}`, within(await ended, 8, MOST), timed);
        })(),
        (async () => {
            on('/ended-early', (res) => {
                res.onAborted(() => {});
                let isFirst = true;
                res.onData(() => {
                    if (isFirst) end(res.pause(), 'early');
                    isFirst = false;
                });
            });
            const got = await client({ ...on_('/ended-early'), answers: 2 });
            check(`a connection with nothing on it after a response that ended before its body, ${over}`, `${got.said} after ${within(got.ms / 1000, 8, MOST)}`, `200 early, closed after ${timed}`);
        })(),
    ]);
}

/* What Bun.serve decides of the timeouts: a connection has 8 to 12 s until its first request is there, the head of a
 * later one has no time of its own, and a body in parts goes in chunks, whatever its length was said to be */
const BUN_DECIDES = /^(open|head|no limit: (a client that sends nothing|half a head)|request: half a body once the response has begun)\b/;

/* The timeouts of app.setTimeouts(). Each server has one kind of them: limits of 1 s, which come out as up to 8 where uWS
 * looks every 4, 408 among them, and none at all, where clients are silent for longer than without setTimeouts() */
async function configured(serve, secure) {
    const stalls = { open: 1, idle: 1, stall: 1 };
    const requests = { open: 0, idle: 0, stall: 0, head: 1, request: 1, keepAlive: '' };
    const none = { open: 0, idle: 0, stall: 0, keepAlive: 'timeout=5' };
    const [stalling, requesting, waiting] = await Promise.all([stalls, requests, none].map((timeouts) => serve(secure, timeouts)));
    const over = stalling.over;
    const file = path.join(os.tmpdir(), `uws-timeouts-${process.pid}-${secure}`);
    fs.writeFileSync(file, BODY);

    const upload = (res) => {
        res.onAborted(() => {});
        const body = read(res, (isLast) => isLast && end(res, body.text()));
    };
    for (const { on } of [stalling, requesting, waiting]) {
        on('/upload', upload);
        on('/large', (res) => {
            res.onAborted(() => {});
            stream(res, 32 * MB);
        });
        on('/patient', (res) => res.setStall(60).end(BODY));
        on('/head', (res) => res.endWithoutBody(5));
        on('/paused', (res) => upload(res.pause()));
        on('/begun', (res) => {
            res.onAborted(() => {});
            res.onData(() => {});
            res.tryEnd(BODY.subarray(0, 10), 100);
        });
        on('/late', (res) => {
            res.onAborted(() => {});
            setTimeout(() => end(res, 'late'), 9500);
        });
        /* No file responses on Windows: there the same bytes go out with tryEnd() */
        on('/file', (res) => {
            res.onAborted(() => {});
            if (!res.respondWithFile('200 OK', 'Content-Type: text/plain\r\n', file, 0, 32 * MB, false, () => {})) stream(res, 32 * MB);
        });
        on('/own', (res) => res.omitKeepAlive().writeHeader('Keep-Alive', 'timeout=9').end('own'));
        on('/parts', (res) => res.cork(() => {
            res.write('parts');
            res.end();
        }));
    }

    const limited = (what, server, job, said) => (isBun && BUN_DECIDES.test(what) ? undefined : server.client({ limit: 17000, answers: 2, ...job }).then((got) => {
        check(`${what}, ${over}`, `${got.said} after ${within(got.ms / 1000, 1, 9.5)}`, `${said} after 1 to 9.5`);
    }));
    const unlimited = (what, server, job, said) => (isBun && BUN_DECIDES.test(what) ? undefined
        : server.client({ limit: 25000, waits: 13500, ...job }).then((got) => check(`${what}, ${over}`, got.said, said)));
    const fields = (what, server, job, expected) => server.client(job).then((got) => check(`the Connection and Keep-Alive of ${what}, ${over}`, got.fields, expected));
    const large = `200 ${32 * MB} bytes, answered`;

    await Promise.all([
        limited('open: a client that sends nothing', stalling, { before: '' }, 'closed'),
        limited('open: half a head', stalling, { before: 'GET / HT' }, 'closed'),
        limited('stall: half a body', stalling, { before: post('/upload', 100), body: [50] }, 'closed'),
        /* a client that does not read does not see the end. Under Bun it is written: a tryEnd() of all is the end there */
        ...[['a response that is not taken', stalling, (res) => res], ['setStall(): a response that is not taken', waiting, (res) => res.setStall(1)]].map(async ([what, server, set]) => {
            const aborted = new Promise((resolve) => server.on('/not-taken', (res) => {
                const started = Date.now();
                res.onAborted(() => resolve((Date.now() - started) / 1000));
                if (isBun) set(res).write(BODY);
                else stream(set(res), 32 * MB);
            }));
            server.client({ before: get('/not-taken'), readsAfter: -1, limit: 17000 });
            /* the macOS kernel takes more of a response some seconds in, which counts as progress (CI: 11.7 to 15.8 s) */
            const most = process.platform === 'darwin' ? 26 : 9.5;
            check(`${what}, ${over}`, within(await aborted, 1, most), `1 to ${most}`);
        }),
        unlimited('setStall(): a response that is not taken for 13.5 s', stalling, { before: get('/patient'), readsAfter: 13500 }, large),
        limited('idle: after a response', stalling, { before: get('/') }, '200 next, closed'),
        limited('idle: after a response to HEAD', stalling, { before: get('/head').replace('GET', 'HEAD') }, '0 bytes of 5, closed'),

        limited('head: a client that sends nothing', requesting, { before: '' }, '408 0 bytes, closed'),
        limited('head: half a head', requesting, { before: 'GET / HT' }, '408 0 bytes, closed'),
        limited('head: half a head after a response', requesting, { before: get('/') + 'GET / HT', answers: 3 }, '200 next, 408 0 bytes, closed'),
        limited('request: half a body', requesting, { before: post('/upload', 100), body: [50] }, '408 0 bytes, closed'),
        limited('request: a body that trickles in', requesting, { before: post('/upload', 1000), body: Array(400).fill(1) }, '408 0 bytes, closed'),
        limited('request: a body that is held back', requesting, { before: post('/paused', MB), body: [MB] }, '408 0 bytes, closed'),
        limited('request: half a body once the response has begun', requesting, { before: post('/begun', 100), body: [50] }, '10 bytes of 100, closed'),
        unlimited('head and request: an answer that takes 9.5 s', requesting, { before: get('/late'), waits: 0 }, '200 late, answered'),

        unlimited('no limit: a client that sends nothing for 13.5 s', waiting, { before: '', after: get('/') }, '200 next, answered'),
        unlimited('no limit: half a head for 13.5 s', waiting, { before: 'GET / HT', after: 'TP/1.1\r\nHost: x\r\n\r\n' }, '200 next, answered'),
        unlimited('no limit: half a body for 13.5 s', waiting, { before: post('/upload', 100), body: [50], after: BODY.subarray(50, 100) }, '200 got 100, answered'),
        unlimited('no limit: nothing for 13.5 s after a response', waiting, { before: get('/'), after: get('/'), answers: 2 }, '200 next, 200 next, answered'),
        unlimited('no limit: a response that is not taken for 13.5 s', waiting, { before: get('/large'), readsAfter: 13500 }, large),
        unlimited('no limit: a file that is not taken for 13.5 s', waiting, { before: get('/file'), readsAfter: 13500 }, large),

        fields('a response', waiting, { before: get('/') }, 'Connection: keep-alive, Keep-Alive: timeout=5'),
        fields('one in chunks', waiting, { before: get('/parts') }, 'Connection: keep-alive, Keep-Alive: timeout=5'),
        fields('one with the field left out', waiting, { before: get('/own') }, 'Keep-Alive: timeout=9'),
        fields('one that closes the connection', waiting, { before: get('/', 'Connection: close\r\n') }, ''),
        fields('one to HTTP/1.0', waiting, { before: 'GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n' }, 'Connection: keep-alive, Keep-Alive: timeout=5'),
        fields('one with an empty keepAlive', requesting, { before: get('/') }, 'Connection: keep-alive'),
        fields('one without keepAlive', stalling, { before: get('/') }, ''),
    ]);
    fs.unlinkSync(file);
}

/* What app.setTimeouts() takes, and that it holds for connections that are open */
async function setTimeouts(uWS) {
    const app = uWS.App().get('/*', (res) => res.end('next'));
    const thrown = (argument) => {
        try {
            return app.setTimeouts(argument) === app ? 'nothing' : 'not the app returned';
        } catch (e) {
            return e.name;
        }
    };
    check('setTimeouts() with nothing, a negative number, a fraction, a string, a line break, and as it should be',
        [undefined, { idle: -1 }, { open: 1.5 }, { head: '5' }, { keepAlive: 'a\r\nb' }, {}, { request: 2 ** 31 - 1 }].map(thrown).join(),
        'TypeError,RangeError,RangeError,RangeError,TypeError,nothing,nothing');

    app.setTimeouts({ idle: 0, keepAlive: 'timeout=1' });
    const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
    setTimeout(() => app.setTimeouts({ idle: 1 }), 300);
    const got = await talk({ port, before: get('/'), after: get('/'), waits: 600, answers: 3 });
    check('a timeout that is set while a connection is open', `${got.said} after ${within(got.ms / 1000, 1.6, 9.5)}`, '200 next, 200 next, closed after 1.6 to 9.5');
    app.close();
}

/* A WebSocket whose upgrade comes after its handler returned, and behind whose request the client sent more than is kept:
 * that is lost, as it was sent too early (RFC 6455 4.1), but the socket is read again */
async function lateUpgrade(uWS) {
    const lengths = [];
    const app = uWS.App().ws('/*', {
        upgrade: (res, req, context) => {
            const key = req.getHeader('sec-websocket-key');
            res.onAborted(() => {});
            setTimeout(() => res.cork(() => res.upgrade({}, key, '', '', context)), 50);
        },
        message: (ws, message) => void lengths.push(message.byteLength),
        /* Where the kernel kept some of what was sent too early, it is read after the upgrade from within a frame */
        close: (ws, code, message) => void lengths.push(Buffer.from(message).toString()),
    });
    const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
    const frame = (length) => Buffer.concat([Buffer.from([0x82, 0xfe, length >> 8, length & 255, 0, 0, 0, 0]), Buffer.alloc(length)]);
    const request = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';
    await talk({ port, before: Buffer.concat([Buffer.from(request), ...Array(100).fill(frame(1000))]), after: frame(500), waits: 300, answers: 2, limit: 600 });
    check('a message over a WebSocket that was upgraded late, with much behind its request', lengths.includes(500) || lengths.some((reason) => /^Received (invalid WebSocket frame|too big message)$/.test(reason)), true);
    app.close();
}

/* A message that drain() sends goes out whole too, where the socket does not take it at once: BODY in messages of 4 MB,
 * each once nothing of the one before waits */
async function drained(uWS) {
    let sent = 0;
    const send = (ws) => {
        while (sent < BODY.length && ws.getBufferedAmount() === 0) {
            ws.send(BODY.subarray(sent, sent + 4 * MB), true);
            sent += 4 * MB;
        }
    };
    const app = uWS.App().ws('/*', { open: send, drain: send });
    const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
    const received = await new Promise((resolve) => {
        let length = 0;
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        ws.binaryType = 'arraybuffer';
        ws.onmessage = ({ data }) => {
            if (isBody(Buffer.from(data), length)) length += data.byteLength;
            if (length === BODY.length) resolve(length);
        };
        setTimeout(() => resolve(length), 10000);
    });
    check('the messages that a WebSocket sends in drain', received, BODY.length);
    app.close();
}

async function main() {
    const uWS = require('../dist/index.js');
    /* a handler that throws is a failure, and the others still run */
    process.on('uncaughtException', (e) => check(`a handler threw ${e && e.message}${e && e.stack ? ` at ${e.stack.split('\n').filter((line) => line.includes('flow.js')).slice(0, 4).join(' ').trim()}` : ''}`, true, false));
    /* CI's Intel Macs run it some three times as slowly */
    const deadline = process.platform === 'darwin' ? 400 : 150;
    setTimeout(() => {
        console.error(`Test failed: not done after ${deadline} s`);
        process.exit(1);
    }, deadline * 1000);

    const worker = new Worker(__filename);
    const jobs = [];
    worker.on('message', ({ id, result }) => jobs[id](result));

    const serve = async (secure, timeouts) => {
        const app = secure ? uWS.SSLApp({ key_file_name: path.join(__dirname, 'tls/a.test-key.pem'), cert_file_name: path.join(__dirname, 'tls/a.test.pem') }) : uWS.App();
        if (timeouts) app.setTimeouts(timeouts);
        const handlers = { '/': (res) => res.end('next') };
        app.any('/*', (res, req) => handlers[req.getUrl()](res, req));
        const port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(uWS.us_socket_local_port(token))));
        return {
            over: secure ? 'over TLS' : 'over TCP',
            on: (url, handler) => { handlers[url] = handler; },
            client: (job) => new Promise((resolve) => worker.postMessage({ id: jobs.push(resolve) - 1, job: { port, secure, ...job } })),
        };
    };
    const servers = [await serve(false), await serve(true)];

    for (const server of servers) {
        await held(server);
        if (isBun) continue;
        await sent(server);
        await states(server);
        await answered(server);
        await collected(server);
        await pipelined(server);
        await goneAway(server);
    }
    await drained(uWS);
    if (!isBun) {
        await connections(uWS);
        await lateUpgrade(uWS);
    }
    await Promise.all([...(isBun ? [] : servers.map(timeouts)), configured(serve, false), configured(serve, true), setTimeouts(uWS)]);

    if (failures) {
        console.error(`${failures} of ${failures + passes} flow control tests failed`);
        process.exit(1);
    }
    console.log(`All ${passes} flow control tests passed${isBun ? '. Skipped: all that goes on while a body is held back, where Bun differs: '
        + 'src/bun.js takes all of a tryEnd() at once, so its response ends there, and Bun.serve answers no request behind a pending one; '
        + 'and the timeouts that Bun.serve decides' : ''}`);
    process.exit(0);
}

if (isMainThread) main();
else parentPort.on('message', async ({ id, job }) => parentPort.postMessage({ id, result: await talk(job) }));
