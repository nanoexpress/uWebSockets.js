/* uWS.RedisClient, uWS.redis and uWS.connect */
import uWS, { RedisClient, connect, redis } from 'uWebSockets.js';
import type { RawSocket, RedisArgument, RedisError, RedisOptions } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const options: RedisOptions = { connectionTimeout: 1000, idleTimeout: 0, autoReconnect: true, maxRetries: 3, enableOfflineQueue: false, enableAutoPipelining: true };
const client = new RedisClient('rediss://user:secret@example.com:6380/2', { ...options, tls: { ca: new Uint8Array(1), serverName: 'a.test', minVersion: 'TLSv1.3' } });
const same: RedisClient = new uWS.RedisClient();
client.onconnect = () => {};
client.onclose = function (error) {
    this.connect();
    type Why = Expect<Equal<typeof error, Error>>;
};
client.onclose = null;

async function replies() {
    await redis.connect();
    const text = await client.get('key');
    type Text = Expect<Equal<typeof text, string | null>>;
    const bytes = await client.getBuffer(new Uint8Array([1]));
    type Bytes = Expect<Equal<typeof bytes, Uint8Array | null>>;
    const set = await client.set('key', new ArrayBuffer(1));
    type Set = Expect<Equal<typeof set, 'OK'>>;
    const expiring = await client.set('key', 1, 'EX', 10);
    type Expiring = Expect<Equal<typeof expiring, 'OK'>>;
    const once = await client.set('key', 'value', 'NX');
    type Once = Expect<Equal<typeof once, 'OK' | null>>;
    const exists = await client.exists('key');
    type Exists = Expect<Equal<typeof exists, boolean>>;
    const hash = await client.hgetall('hash');
    type Hash = Expect<Equal<typeof hash, Record<string, string>>>;
    const scored = await client.zrange('zset', 0, -1, 'WITHSCORES');
    type Scored = Expect<Equal<typeof scored[0][1], number>>;
    const members = await client.zrange('zset', 0, -1);
    type Members = Expect<Equal<typeof members, string[]>>;
    await client.hset('hash', { a: 1, b: 'two' });
    await client.hset('hash', 'a', 1, 'b', 2);
    const many: RedisArgument[] = ['a', 1, new Uint8Array(1)];
    await client.mget(...many);
    const any = await client.send('OBJECT', ['ENCODING', 'key']);
    const copy = await client.duplicate();
    type Copy = Expect<Equal<typeof copy, RedisClient>>;
    const count = await copy.subscribe(['a', 'b'], (message, channel) => message + channel);
    type Count = Expect<Equal<typeof count, number>>;
    await copy.unsubscribe();
    await client.publish('a', 'text');
    client.incr('n').catch((error: RedisError) => error.code === 'ERR_REDIS_SERVER_ERROR');
    if (client.connected && client.bufferedAmount === 0) client.close();

    // @ts-expect-error it is for the server to say whether a client is connected
    client.connected = true;
    // @ts-expect-error seconds are a number, as RedisClient checks itself
    client.expire('key', '10');
    // @ts-expect-error bytes would become their text: "1,2"
    client.hset('hash', 'field', new Uint8Array([1, 2]));
    // @ts-expect-error a listener is needed
    client.subscribe('a');
    // @ts-expect-error an object is no argument
    client.set('key', { a: 1 });
}

const socket: RawSocket = connect({ address: '127.0.0.1', port: 6379 }, {
    open: (socket, head) => socket.write('PING\r\n'), data: (socket, data) => data.byteLength, drain: () => {}, end: (socket) => socket.end(), close: (socket, failed) => !failed,
});
connect({ path: '/run/redis.sock' }, { open() {}, data() {}, drain() {}, end() {}, close() {} }).close();
// @ts-expect-error every handler is needed
connect({ path: '/run/redis.sock' }, { open() {} });
// @ts-expect-error an address needs a port
connect({ address: '127.0.0.1' }, { open() {}, data() {}, drain() {}, end() {}, close() {} });
