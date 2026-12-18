/* uWS.RedisClient against servers made here, so that no Redis is needed. Run from this folder: node redis.js, or
 * bun redis.js: there it is Bun's own client, which has to pass as well. With TEST_REDIS_URL, the URL of a Redis or Valkey
 * whose key uws-test may be used, it is asked too */
const uWS = require('../dist/index.js');
const fs = require('fs');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { RedisClient } = uWS;

const read = (name) => fs.readFileSync(path.join(__dirname, 'tls', name));
const HELLO = '%1\r\n+proto\r\n:3\r\n';

let failures = 0;

function check(what, actual, expected) {
    actual = JSON.stringify(actual);
    expected = JSON.stringify(expected);
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${expected}\n  actual   ${actual}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

const outcome = (promise) => promise.then((value) => value, (error) => `${error.name} ${error.code}: ${error.message}`);

/* The commands in a text of RESP */
function parse(text) {
    const commands = [];
    const lines = text.split('\r\n');
    for (let i = 0; i < lines.length - 1;) {
        const count = Number(lines[i++].slice(1));
        commands.push(Array.from({ length: count }, (_, n) => lines[i + 2 * n + 1]));
        i += 2 * count;
    }
    return commands;
}

/* Runs the test with the port of a server that answers each command with what reply() gives for it */
async function serve(reply, run, server = net.createServer()) {
    const sockets = new Set();
    server.on(server instanceof tls.Server ? 'secureConnection' : 'connection', (socket) => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('data', (data) => {
            for (const command of parse(data.toString())) {
                socket.write(command[0] === 'HELLO' ? HELLO : reply(command, socket));
            }
        });
    });
    server.on('tlsClientError', () => {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        await run(server.address().port, sockets);
    } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
    }
}

const REPLIES = {
    string: '$5\r\nhello\r\n', simple: '+OK\r\n', none: '_\r\n', integer: ':42\r\n', double: ',1.5\r\n', yes: '#t\r\n',
    error: '-ERR no\r\n', array: '*3\r\n:1\r\n$1\r\na\r\n*1\r\n_\r\n', map: '%1\r\n+a\r\n:1\r\n', set: '~2\r\n:1\r\n:2\r\n',
};

async function main() {
    await serve(([, name]) => REPLIES[name], async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`);
        const names = Object.keys(REPLIES);
        const values = ['hello', 'OK', null, 42, 1.5, true, 'RedisError ERR_REDIS_SERVER_ERROR: ERR no', [1, 'a', [null]], { a: 1 }, [1, 2]];
        check('every type of reply, the commands at once', await Promise.all(names.map((name) => outcome(client.get(name)))), values);
        check('and after', client.connected, true);
        check('getBuffer', Buffer.from(await client.getBuffer('string')).toString(), 'hello');
        client.close();
        check('a command after close()', await outcome(client.get('string')), 'RedisError ERR_REDIS_CONNECTION_CLOSED: Connection has failed');
    });

    await serve(([command, channel, message]) => {
        return command === 'SUBSCRIBE' ? `>3\r\n+subscribe\r\n+${channel}\r\n:1\r\n>3\r\n+message\r\n+${channel}\r\n+news\r\n` : '+OK\r\n';
    }, async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`);
        check('a message of a channel', await new Promise((resolve) => client.subscribe('c', (message, channel) => resolve([message, channel]))), ['news', 'c']);
        client.close();
    });

    /* What breaks: the first connection at the second command, and not the ones after it */
    const breaking = (first) => {
        let count = 0;
        return ([, name], socket) => (name !== 'break' || ++count > 1 ? `+${name}\r\n` : first(socket));
    };
    const CLOSED = 'RedisError ERR_REDIS_CONNECTION_CLOSED: Connection closed';
    for (const [what, first, expected] of [
        ['a connection that ends', (socket) => (socket.end(), ''), CLOSED],
        ['a connection that is reset', (socket) => (socket.resetAndDestroy(), ''), CLOSED],
        ['a connection that ends within a reply', (socket) => (socket.end('$9\r\nhalf'), ''), CLOSED],
    ]) {
        await serve(breaking(first), async (port) => {
            const client = new RedisClient(`redis://127.0.0.1:${port}`);
            const closed = [];
            client.onclose = () => closed.push('onclose');
            check(`${what}: what was sent is rejected`, [await client.get('a'), ...await Promise.all([outcome(client.get('break')), outcome(client.get('b'))])], ['a', expected, expected]);
            check(`${what}: what comes after waits for a new connection`, [client.connected, await client.get('break'), await client.get('c'), client.connected, closed], [false, 'break', 'c', true, []]);
            client.close();
            check(`${what}: onclose after close()`, closed, ['onclose']);
        });
    }
    await serve(breaking((socket) => (socket.end(), '')), async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`, { autoReconnect: false });
        const closed = new Promise((resolve) => client.onclose = (error) => resolve(error.code));
        check('autoReconnect: false', [await outcome(client.get('break')), await closed, await outcome(client.get('a'))],
            [CLOSED, 'ERR_REDIS_CONNECTION_CLOSED', 'RedisError ERR_REDIS_CONNECTION_CLOSED: Connection has failed']);
        await client.connect();
        check('and connect() after it', await client.get('a'), 'a');
        client.close();
    });
    await serve(() => '?what\r\n', async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`);
        const outcomes = await Promise.all([outcome(client.get('a')), outcome(client.get('b'))]);
        check('what is not RESP ends the client', outcomes, Array(2).fill('RedisError ERR_REDIS_INVALID_RESPONSE_TYPE: Failed to read data (stack path)'));
    });
    await serve(() => '', async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`, { idleTimeout: 50 });
        check('idleTimeout', await outcome(client.get('a')), 'RedisError ERR_REDIS_IDLE_TIMEOUT: Idle timeout reached after 50ms');
    });
    check('a port nobody listens on', await outcome(new RedisClient('redis://127.0.0.1:1', { maxRetries: 1 }).get('a')),
        'RedisError ERR_REDIS_CONNECTION_CLOSED: Max reconnection attempts reached');

    /* A reply that the server sends right before it resets the connection is read, as in Bun */
    await serve((_, socket) => {
        setImmediate(() => socket.resetAndDestroy());
        return '+PONG\r\n';
    }, async (port) => {
        const outcomes = [];
        for (let i = 0; i < 20; i++) {
            const client = new RedisClient(`redis://127.0.0.1:${port}`, { autoReconnect: false });
            outcomes.push(await outcome(client.ping()));
            client.close();
        }
        check('a reply right before a reset', outcomes, Array(20).fill('PONG'));
    });

    /* Long and short replies, cut at every byte; keys of a map are text for getBuffer too */
    const reply = '%2\r\n$1\r\na\r\n*2\r\n:1\r\n$2\r\nhi\r\n+b\r\n_\r\n';
    await serve((_, socket) => {
        [...reply].forEach((byte, i) => setTimeout(() => socket.write(byte), 2 * i));
        return '';
    }, async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`);
        check('a reply in pieces', await client.get('a'), { a: [1, 'hi'], b: null });
        const { a, b } = await client.getBuffer('a');
        check('with Buffers', [a[0], Buffer.from(a[1]).toString(), b], [1, 'hi', null]);
        client.close();
    });
    const long = 'x'.repeat(3e6);
    await serve(() => `$${long.length}\r\n${long}\r\n`, async (port) => {
        const client = new RedisClient(`redis://127.0.0.1:${port}`);
        const replies = await Promise.all([client.get('a'), client.get('b')]);
        check('3 MB, twice', replies.every((value) => value === long), true);
        client.close();
    });

    const url = process.env.TEST_REDIS_URL;
    if (url) {
        const client = new RedisClient(url), listener = new RedisClient(url);
        await client.del('uws-test');
        check('a server: set, get, incr', [await client.set('uws-test', 41), await client.get('uws-test'), await client.incr('uws-test')], ['OK', '41', 42]);
        const all = await Promise.all(Array.from({ length: 5000 }, () => client.incr('uws-test')));
        check('a server: 5,000 in order', all.every((value, i) => value === 43 + i), true);
        check('a server: an error', await outcome(client.hget('uws-test', 'a')), 'RedisError ERR_REDIS_SERVER_ERROR: WRONGTYPE Operation against a key holding the wrong kind of value');
        await client.del('uws-test');
        check('a server: a hash', [await client.hset('uws-test', { a: 1, b: 'é' }), await client.hgetall('uws-test')], [2, { a: '1', b: 'é' }]);
        await client.del('uws-test');
        const heard = Promise.withResolvers();
        await listener.subscribe('uws-test', (message, channel) => heard.resolve([message, channel]));
        check('a server: a message', [await client.publish('uws-test', 'news'), await heard.promise], [1, ['news', 'uws-test']]);
        listener.close();
        client.close();
    }

    /* A certificate for a.test, signed by an authority nobody knows (tests/tls) */
    const ca = read('ca.pem');
    const certificate = { key: read('a.test-key.pem'), cert: read('a.test.pem') };
    const overTls = async (what, tlsOptions, expected) => {
        const commands = [];
        await serve(([command]) => (commands.push(command), '+OK\r\n'), async (port) => {
            const client = new RedisClient(`rediss://127.0.0.1:${port}`, { connectionTimeout: 2000, autoReconnect: false, tls: tlsOptions });
            const value = await client.get('a').catch((error) => error.code);
            check(`TLS: ${what}`, [value, commands], [expected, expected === 'OK' ? ['GET'] : []]);
            client.close();
        }, tls.createServer(certificate));
    };
    await overTls('an authority nobody knows is refused', undefined, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    await overTls('so it is with tls: true', true, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    await overTls('a certificate for another host is refused', { ca }, 'ERR_TLS_CERT_ALTNAME_INVALID');
    await overTls('a certificate for this host', { ca, serverName: 'a.test' }, 'OK');
    await overTls('rejectUnauthorized: false takes any', { rejectUnauthorized: false }, 'OK');

    if (failures) {
        console.error(`${failures} tests failed`);
        process.exit(1);
    }
    console.log('All tests passed');
}

main();
