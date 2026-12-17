# Redis

`uWS.RedisClient` and `uWS.redis` are Bun's Redis client on Node.js: the same methods, options, replies and errors as
`Bun.RedisClient` and `Bun.redis` of Bun 1.4.5, so a program written for one runs on the other. Under Bun the two names are
Bun's own client. It is part of the package, has no dependencies, and is loaded when it is first used. It works with
Redis and Valkey, and whatever else speaks their protocol RESP3 (Redis has it from version 6 on).

```js
const { RedisClient, redis } = require('@nanoexpress/uWebSockets.js');   // on Bun also: from 'bun'

await redis.set('greeting', 'hello');                 // the server of REDIS_URL, or localhost:6379
await redis.get('greeting');                          // 'hello', or null

const client = new RedisClient('redis://user:password@example.com:6379/2');
await client.hset('user:1', { name: 'Ada', age: 36 });
await client.hgetall('user:1');                       // { name: 'Ada', age: '36' }
await client.expire('user:1', 60);
await client.send('OBJECT', ['ENCODING', 'user:1']);  // any command there is no method for
client.close();
```

All methods with their types are in [index.d.ts](index.d.ts).

## Connecting

- The first command connects, or `connect()` before it. `redis` takes `REDIS_URL`, else `VALKEY_URL`, else `localhost:6379`.
- URLs: `redis://`, `rediss://` (TLS), `redis+unix:///path/to/socket`, and the same with `valkey`. The number behind the host
  is the database. Use that rather than `select()`, which a new connection forgets.
- A client that waits for nothing does not keep the process running. One with a subscription does.

| Option | Default | |
| --- | --- | --- |
| `connectionTimeout` | `10000` | Milliseconds until a connection has to be there |
| `idleTimeout` | `0` | Milliseconds in which the server may send nothing, also while a command waits. `0` is no limit |
| `autoReconnect` | `true` | Whether a connection that breaks is opened again |
| `maxRetries` | `20` | How many times in a row: after 50 ms, 100 ms, 200 ms, … 2 s |
| `enableOfflineQueue` | `true` | Whether commands wait while there is no connection, or are rejected |
| `enableAutoPipelining` | `true` | Whether commands are sent together, without waiting for the replies to others |
| `tls` | | `true`, or options of `tls.connect()` |

**TLS** is that of `node:tls`: the certificate and the name in it are verified, with the authorities Node.js trusts. For a
server with an authority of its own give `tls: { ca }`; `tls: { serverName }` when the certificate has another name than the
URL. `rejectUnauthorized: false` turns the check off, and with it the protection.

## When something breaks

- Commands that were sent already are rejected with the code `ERR_REDIS_CONNECTION_CLOSED`. They may have been carried
  out or not: only the application knows whether it is right to repeat them.
- Commands that were not sent wait, and go out in order over the next connection.
- When the client gives up (`maxRetries`, a timeout, a wrong password, `close()`), it calls `onclose` and rejects every command
  until `connect()` is called. **It does not come back by itself**, so a server that runs for months should do that:

```js
let isStopping = false;                               // set it before your own close()
client.onclose = () => {                              // also called when that connect() fails
  if (!isStopping) setTimeout(() => client.connect().catch(() => {}), 5000);
};
```

- **Subscriptions do not survive a break**, as in Bun: the client connects again and still has its listeners, but the server
  does not know of them. Tell it with every connection. (`subscribe()` there would add the listener once more, and each message
  would come twice.)

```js
listener.onconnect = () => listener.send('SUBSCRIBE', ['news']).catch(() => {});
await listener.subscribe('news', onMessage);
```

- An error of the server has the code `ERR_REDIS_SERVER_ERROR` and the server's text as its message
  (`WRONGTYPE Operation against …`).

## Publish and subscribe

```js
const listener = await client.duplicate();            // a client that has subscribed takes no other commands
await listener.subscribe('news', (message, channel) => console.log(channel, message));
await client.publish('news', 'hello');
await listener.unsubscribe('news');
```

## Worth knowing

- `exists()`, `hexists()`, `hsetnx()`, `sismember()` and `smove()` resolve with a boolean, `setnx()` and `expire()` with a number.
- `getBuffer()` gives the value as bytes. `set()` and most others take bytes (`Uint8Array`, `ArrayBuffer`).
- `hset()`, `hmset()`, `hincrby()` and `hincrbyfloat()` convert everything to text, as in Bun: the bytes `[49, 50]` become the text
  `49,50`. For binary values in a hash use `send('HSET', [key, field, bytes])`.
- A transaction is `send('MULTI', [])`, the commands, and `send('EXEC', [])`, on a client that nothing else uses meanwhile.
- A command that blocks, such as `blpop()`, holds up all the others of its client. Give it one of its own.

## Differences from Bun

- A `Blob` or `Bun.file()` as an argument is a `TypeError`.
- With a database in the URL, commands wait until the server has accepted it. Bun sends them at once, so that if the database is
  refused they are carried out in database 0.
- When a client that has subscribed gets an error for a command of `send()`, that command is rejected too. In Bun its promise never
  settles.
- A bad `REDIS_URL` throws when `uWS.redis` is first used, not when it is read.
- `tls` takes all options of `node:tls`.
- The reply to a command may be lost, and the command be rejected, when the server resets the connection in the same instant.
- Some texts of errors that only a broken server causes, the stacks of errors, and what `console.log(client)` prints.

## Coming from ioredis or node-redis

| ioredis | node-redis | here |
| --- | --- | --- |
| `new Redis(url)` | `createClient({ url })`, `await client.connect()` | `new RedisClient(url)` |
| `client.hgetall(key)` | `client.hGetAll(key)` | `client.hgetall(key)`; names are in small letters |
| `client.set(k, v, 'EX', 10)` | `client.set(k, v, { EX: 10 })` | `client.set(k, v, 'EX', 10)` |
| `client.pipeline()…exec()` | `client.multi()…execAsPipeline()` | `Promise.all([…])`: what is called in one tick is sent together |
| `client.multi()…exec()` | `client.multi()…exec()` | `send('MULTI', [])` … `send('EXEC', [])` |
| `client.getBuffer(key)` | a type mapping | `client.getBuffer(key)` |
| `client.call('CMD', …args)` | `client.sendCommand(['CMD', …args])` | `client.send('CMD', args)` |
| `client.on('error', …)` | `client.on('error', …)` | `onclose`; nothing throws without it |
| `client.on('message', …)` | `client.subscribe(channel, listener)` | `client.subscribe(channel, listener)` |
| `exists(a, b)` is a number | a number | `exists(a)` is a boolean |
| retries for ever | retries for ever | 20 times, then `connect()` |
| Cluster, Sentinel, scripts by name, read-only replicas | Cluster, Sentinel, pools, client-side cache | not there |
