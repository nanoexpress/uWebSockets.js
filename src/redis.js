/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

/* uWS.redis and uWS.RedisClient under Node.js: the Redis client of Bun 1.4.5, down to its messages. The differences are
 * in benchmark/optimizations/redis.md. The addon (src/RespConnection.h) writes the commands and reads the replies. Here
 * are the promises, and what becomes of them when the connection does. TLS is that of node:tls */

const { isAnyArrayBuffer, isStringObject } = require('util').types;
const { isIP } = require('net');
const { ownString } = require('./express/lib/cached.js');

const addon = (() => {
  /* as index.js */
  const libc = process.platform === 'linux' && !('RTLD_DEEPBIND' in require('os').constants.dlopen) ? '_musl' : '';
  return require('./uws_' + process.platform + '_' + process.arch + libc + '_' + process.versions.modules + '.node');
})();

/* What is special about a command: sent only when nothing waits for a reply, the strings of its reply as Buffers, an
 * integer as a boolean, and answered with a push */
const ALONE = 1, BUFFERS = 2, BOOLEAN = 4, SUBSCRIPTION = 8;
const ALONE_COMMANDS = new Set(['AUTH', 'EXEC', 'INFO', 'QUIT', 'MULTI', 'WATCH', 'SCRIPT', 'SELECT', 'CLUSTER', 'DISCARD', 'UNWATCH',
  'PIPELINE', 'SUBSCRIBE', 'PSUBSCRIBE', 'UNSUBSCRIBE', 'UNPSUBSCRIBE']);
const flagsOf = (command) => (ALONE_COMMANDS.has(command) ? ALONE : 0) | (/^[ps]?(un)?subscribe$/i.test(command) ? SUBSCRIPTION : 0);

/* States of a connection */
const NEVER_CONNECTED = 0, DISCONNECTED = 1, CONNECTING = 2, CONNECTED = 3;

/* First bytes of a reply */
const SIMPLE = 43, ERROR = 45, BLOB_ERROR = 33, INTEGER = 58, MAP = 37;

/* How long an address of a name has to connect when there is another, as net.connect gives it */
const ATTEMPT_TIMEOUT = 250;

/* Errors as Bun has them: made by the constructor Base, with a code, which String(error) tells */
function errorKind(Base, name, code) {
  const Kind = function () {};
  Kind.prototype = Object.create(Base.prototype, {
    name: { value: name, configurable: true, writable: true },
    code: { value: code, configurable: true, writable: true },
    toString: { value() { return `${this.name} [${this.code}]: ${this.message}`; }, configurable: true, writable: true },
  });
  return (message) => Reflect.construct(Base, [message], Kind);
}
const invalidArgument = errorKind(TypeError, 'TypeError', 'ERR_INVALID_ARG_TYPE');
const missingArgument = errorKind(TypeError, 'TypeError', 'ERR_MISSING_ARGS');
const invalidThis = errorKind(TypeError, 'TypeError', 'ERR_INVALID_THIS');
const illegalConstructor = errorKind(TypeError, 'TypeError', 'ERR_ILLEGAL_CONSTRUCTOR');
const outOfRange = errorKind(RangeError, 'RangeError', 'ERR_OUT_OF_RANGE');
const invalidState = errorKind(Error, 'RedisError', 'ERR_REDIS_INVALID_STATE');

/* What comes from the server or the network: no stack would tell where it is from */
function replyErrorKind(code) {
  const make = errorKind(Error, 'RedisError', code);
  return (message) => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    const error = make(message);
    Error.stackTraceLimit = limit;
    return error;
  };
}
const serverErrorOf = replyErrorKind('ERR_REDIS_SERVER_ERROR');
const serverError = (message) => serverErrorOf(message || 'Valkey error: ServerError');
const connectionClosed = replyErrorKind('ERR_REDIS_CONNECTION_CLOSED');
const connectionTimeout = replyErrorKind('ERR_REDIS_CONNECTION_TIMEOUT');
const idleTimeout = replyErrorKind('ERR_REDIS_IDLE_TIMEOUT');
const authenticationFailed = replyErrorKind('ERR_REDIS_AUTHENTICATION_FAILED');
const invalidCommand = replyErrorKind('ERR_REDIS_INVALID_COMMAND');
const invalidResponse = replyErrorKind('ERR_REDIS_INVALID_RESPONSE');
const invalidResponseType = replyErrorKind('ERR_REDIS_INVALID_RESPONSE_TYPE');
/* By the number of a Resp::Error of the addon, from 2 on */
const INVALID = [null, null, invalidResponse, replyErrorKind('ERR_REDIS_INVALID_BULK_STRING'), replyErrorKind('ERR_REDIS_INVALID_INTEGER'), invalidResponseType];

/* What a push tells, by its type */
const MESSAGE = 1, PATTERN_MESSAGE = 2, SUBSCRIBED = 3, UNSUBSCRIBED = 4;
const PUSHES = { __proto__: null, message: MESSAGE, pmessage: PATTERN_MESSAGE, smessage: PATTERN_MESSAGE,
  subscribe: SUBSCRIBED, psubscribe: SUBSCRIBED, ssubscribe: SUBSCRIBED,
  unsubscribe: UNSUBSCRIBED, punsubscribe: UNSUBSCRIBED, sunsubscribe: UNSUBSCRIBED };

/* Where to connect to, and how. Throws for a URL or an option that Bun refuses */
function parseConfiguration(url, options) {
  url = url === undefined || url === null ? process.env.REDIS_URL ?? process.env.VALKEY_URL ?? 'valkey://localhost:6379' : `${url}`;
  let parsed;
  try {
    parsed = url && new URL(url.includes('://') ? url : `valkey://${url}`);
  } catch {
    /* said below */
  }
  if (!parsed) throw invalidArgument('Invalid URL format');
  const protocol = /^(?:redis|valkey)(?:(s|\+tls)|(\+tls)?(\+unix))?:$/.exec(parsed.protocol);
  if (!protocol) throw new Error('Expected url protocol to be one of redis, valkey, rediss, valkeys, redis+tls, redis+unix, redis+tls+unix');
  const pathname = decode(parsed.pathname);
  const configuration = {
    /* of a unix domain socket, or undefined */
    path: undefined,
    host: parsed.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: parsed.port === '' ? 6379 : Number(parsed.port),
    username: decode(parsed.username),
    password: decode(parsed.password),
    database: 0,
    /* options of node:tls, or undefined */
    tls: protocol[1] || protocol[2] ? {} : undefined,
    idleTimeout: 0,
    connectionTimeout: 10000,
    autoReconnect: true,
    maxRetries: 20,
    offlineQueue: true,
    autoPipelining: !/^(1|true)$/i.test(process.env.BUN_FEATURE_FLAG_DISABLE_REDIS_AUTO_PIPELINING),
  };
  if (protocol[3]) {
    if (!pathname) throw invalidArgument('Expected unix socket path after valkey+unix:// or valkey+tls+unix://');
    configuration.path = pathname;
  } else {
    if (!configuration.port) throw invalidArgument('Port 0 is not valid for TCP connections');
    const database = pathname.slice(1);
    if (database) {
      /* as Bun reads a number: with a sign, and underscores between digits */
      configuration.database = /^[+-]?\d+(_+\d+)*$/.test(database) ? Number(database.replaceAll('_', '')) : NaN;
      if (!(configuration.database >= 0 && configuration.database <= 0xffffffff)) {
        throw invalidArgument(`Invalid database number in Redis URL: ${JSON.stringify(database)}`);
      }
    }
  }

  if (options === null || typeof options !== 'object' && typeof options !== 'function') return configuration;
  for (const name of ['idleTimeout', 'connectionTimeout', 'maxRetries']) {
    const value = options[name];
    if (value !== undefined && !Number.isNaN(value)) configuration[name] = integer(value, name, 0xffffffff);
  }
  for (const [name, option] of [['autoReconnect', 'autoReconnect'], ['offlineQueue', 'enableOfflineQueue'], ['autoPipelining', 'enableAutoPipelining']]) {
    if (options[option] !== undefined) configuration[name] = !!options[option];
  }
  const { tls } = options;
  if (tls !== null && (typeof tls === 'object' || typeof tls === 'function')) {
    configuration.tls = parseTls(tls);
  } else if (tls !== undefined && tls !== null && typeof tls !== 'boolean') {
    throw invalidArgument("Expected tls to be a boolean or object for 'tls'.");
  } else if (tls) {
    configuration.tls ??= {};
  }
  return configuration;
}

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function integer(value, name, max) {
  if (typeof value !== 'number') throw invalidArgument(`The "${name}" property must be of type number. Received ${typeof value}`);
  if (!Number.isInteger(value) && Math.abs(value) !== Infinity) throw invalidArgument(`The "${name}" property must be of type integer. Received number`);
  if (value < 0 || value > max) throw outOfRange(`The value of "${name}" is out of range. It must be >= 0 and <= ${max}. Received ${value}`);
  return value;
}

/* The options of node:tls, with serverName, as Bun has it, beside servername */
function parseTls(tls) {
  if (Array.isArray(tls)) throw invalidArgument('TLSOptions must be an object');
  const { serverName, ...options } = tls;
  if (serverName !== undefined) options.servername = serverName;
  if (!Object.keys(options).length) throw invalidArgument("Expected tls to be a object for 'tls'.");
  for (const name of ['ca', 'cert', 'key']) {
    const value = options[name];
    if (value === undefined || value === null) continue;
    const items = [value].flat();
    if (items.some((item) => typeof item !== 'string' && (typeof item !== 'object' || item === null))) {
      throw invalidArgument(`TLSOptions.${name} must be of type string, ArrayBuffer, Blob, array of <string, ArrayBuffer, or Blob>, or null`);
    }
    options[name] = items.map((item) => (isAnyArrayBuffer(item) ? Buffer.from(item) : item));
  }
  if (options.rejectUnauthorized !== undefined && typeof options.rejectUnauthorized !== 'boolean') {
    throw invalidArgument('TLSOptions.rejectUnauthorized must be a boolean');
  }
  return options;
}

/* A command that waits to be sent, or for its reply */
class Entry {
  constructor(flags, bytes) {
    this.flags = flags;
    this.bytes = bytes;
    this.resolve = undefined;
    this.reject = undefined;
  }
}

/* What a client has in place of a connection: the one that is there, was, or will be */
class Connection {
  constructor(client, configuration) {
    this.client = client;
    /* Undefined for uWS.redis until it is used */
    this.configuration = configuration;
    this.native = new Native(this);
    /* The socket of a connection over TLS, which is not one of the addon */
    this.tls = undefined;
    this.state = NEVER_CONNECTED;

    /* The commands from entries[head] on: those before entries[sent] wait for a reply, the others to be sent, alone of
     * them ALONE */
    this.entries = [];
    this.head = 0;
    this.sent = 0;
    this.alone = 0;
    /* flush() is to come, at the end of this tick */
    this.isScheduled = false;

    this.isSelecting = false;
    this.isReconnecting = false;
    this.hasFailed = false;
    this.isClosedByUser = false;
    this.retries = 0;
    this.timer = undefined;
    this.reconnectTimer = undefined;
    /* While an address is looked for or tried: ends that, and goes on with the next one */
    this.stopDialing = undefined;
    this.dialNext = undefined;

    this.hello = undefined;
    /* Of connect(), while it waits. For duplicate() it has the client as its value */
    this.promise = undefined;
    this.resolve = undefined;
    this.reject = undefined;
    this.resolvesToClient = false;
    this.onconnect = undefined;
    this.onclose = undefined;

    this.isSubscriber = false;
    /* By channel, an array of them */
    this.listeners = new Map();
  }

  /* Before a command: an error when there can be none now. The first one connects */
  refusal() {
    if (this.state === CONNECTED) return undefined;
    if (this.state === NEVER_CONNECTED) this.dial();
    if (this.hasFailed) return connectionClosed('Connection has failed');
    return this.configuration.offlineQueue ? undefined : connectionClosed('Connection is closed and offline queue is disabled');
  }

  /* For a command that native has, of this many bytes: the promise of its reply */
  wait(bytes, flags) {
    const entry = new Entry(flags, bytes), index = this.entries.push(entry) - 1;
    const promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    if (flags & ALONE) this.alone++;
    if (this.state !== CONNECTED || this.isSelecting) return promise;
    if (index === this.head && flags & BUFFERS) this.native.setBuffers(true);
    if (!(flags & ALONE) && this.configuration.autoPipelining) {
      if (shared[READING] && reading === this) {
        /* It goes out behind the replies that are being read: the addon sends it if told how long it is, or read() does */
        if (this.sent === index && !this.tls && !this.configuration.idleTimeout) {
          this.sent++;
          shared[SEND] += bytes;
        }
      } else if (!this.isScheduled) {
        this.isScheduled = true;
        process.nextTick(flushScheduled, this);
      }
    } else if (index === this.head) {
      this.flush();
    }
    return promise;
  }

  /* Sends the commands that may go now: an ALONE one if nothing waits for a reply, then the others up to the next
   * ALONE one */
  flush() {
    const { entries } = this;
    let { sent } = this, bytes = 0;
    if (sent === entries.length || this.state !== CONNECTED || this.isSelecting) return;
    if (this.alone && entries[sent].flags & ALONE) {
      if (sent !== this.head) return;
      this.alone--;
      bytes = entries[sent++].bytes;
    }
    for (; sent < entries.length && !(entries[sent].flags & ALONE); sent++) bytes += entries[sent].bytes;
    this.sent = sent;
    if (this.tls) {
      this.tls.ref();
      this.tls.write(this.native.take(bytes));
    } else {
      this.native.flush(bytes);
    }
  }

  /* Takes the entry that a reply is for */
  shift() {
    const { entries } = this, entry = entries[this.head];
    entries[this.head++] = undefined;
    if (this.head === entries.length) {
      /* (an array that was long is let go of, with its memory) */
      if (entries.length > 1024) this.entries = [];
      else entries.length = 0;
      this.head = this.sent = 0;
    } else if (this.head === 4096) {
      entries.splice(0, 4096);
      this.head = 0;
      this.sent -= 4096;
    }
    return entry;
  }

  /* Whether the next reply is to have its strings as Buffers */
  wantsBuffers() {
    return !this.isSelecting && this.head !== this.entries.length && (this.entries[this.head].flags & BUFFERS) !== 0;
  }

  /* The first ones, which native no longer has */
  rejectEntries(count, error) {
    const rejected = this.entries.slice(this.head, this.head + count);
    this.entries = this.entries.slice(this.head + count);
    this.head = this.sent = 0;
    this.alone = this.entries.filter(({ flags }) => flags & ALONE).length;
    for (const { reject } of rejected) reject(error);
  }

  /* Ends it for good: every command is refused until connect() */
  fail(error) {
    if (this.hasFailed) return;
    this.hasFailed = true;
    this.isReconnecting = false;
    const wasOpen = this.closeSocket(true);
    this.rejectEntries(Infinity, error);
    if (wasOpen) this.closed();
  }

  /* Returns whether there was one, or one on its way: then closed() is to follow */
  closeSocket(dropsCommands) {
    const wasOpen = this.state === CONNECTING || this.state === CONNECTED;
    if (wasOpen) this.state = DISCONNECTED;
    this.isSelecting = false;
    this.stopDialing?.();
    const { tls } = this;
    this.tls = undefined;
    tls?.destroy();
    this.native.close(dropsCommands);
    return wasOpen;
  }

  closed() {
    if (reading === this) reading = undefined;
    clearTimeout(this.timer);
    const { configuration } = this;
    let message = 'Connection closed';
    if (!this.isClosedByUser && !this.hasFailed && configuration.autoReconnect) {
      if (++this.retries <= configuration.maxRetries) {
        this.isReconnecting = true;
        this.rejectEntries(this.sent - this.head, connectionClosed(message));
        this.reconnectTimer = setTimeout(redial, Math.min(50 * 2 ** (this.retries - 1), 2000), this);
        return;
      }
      message = 'Max reconnection attempts reached';
    }
    this.fail(connectionClosed(message));

    const error = connectionClosed('Connection closed'), { reject } = this;
    this.promise = this.resolve = this.reject = undefined;
    reject?.(error);
    if (typeof this.onclose === 'function') this.onclose.call(this.client, error);
  }

  connect() {
    if (this.state === CONNECTED) return Promise.resolve(this.hello);
    if (this.promise) return this.promise;
    this.configuration ??= parseConfiguration();
    const promise = this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.isClosedByUser = this.hasFailed = false;
    if (this.state !== CONNECTING) {
      this.isReconnecting = this.state === DISCONNECTED;
      this.retries = 0;
      this.dial();
    }
    return promise;
  }

  disconnect() {
    if (this.state === NEVER_CONNECTED || this.state === DISCONNECTED && !this.isReconnecting) return;
    this.isClosedByUser = true;
    clearTimeout(this.reconnectTimer);
    this.closeSocket(true);
    this.closed();
  }

  dial() {
    const { path, host, port, tls, connectionTimeout } = this.configuration ??= parseConfiguration();
    clearTimeout(this.reconnectTimer);
    this.state = CONNECTING;
    this.setTimer(connectionTimeout);
    if (tls) this.dialTls();
    else if (path === undefined && host && !isIP(host)) this.dialName(host, port);
    else if (!(path === undefined ? this.native.connect(host, port) : this.native.connect(path))) setImmediate(this.whileDialing(close));
  }

  /* The addresses of the name one after the other: the next one when one fails, or takes too long */
  dialName(host, port) {
    require('dns').lookup(host, { all: true }, this.whileDialing((error, addresses) => {
      let timer;
      this.stopDialing = () => {
        clearTimeout(timer);
        this.stopDialing = this.dialNext = undefined;
      };
      this.dialNext = () => {
        clearTimeout(timer);
        this.native.close(false);
        while (addresses?.length) {
          if (this.native.connect(addresses.shift().address, port)) {
            if (addresses.length) timer = setTimeout(this.dialNext, ATTEMPT_TIMEOUT);
            return;
          }
        }
        this.stopDialing();
        close.call(this);
      };
      this.dialNext();
    }));
  }

  /* A callback that is not called once the connection was closed */
  whileDialing(callback) {
    let isStopped = false;
    this.stopDialing = () => {
      isStopped = true;
      this.stopDialing = undefined;
    };
    return (...args) => {
      if (isStopped) return;
      this.stopDialing();
      callback.apply(this, args);
    };
  }

  /* As node:tls does it, with its defaults: the certificate and the name in it are verified unless the options, or
   * NODE_TLS_REJECT_UNAUTHORIZED, say otherwise */
  dialTls() {
    const { configuration } = this, { path, host, port } = configuration;
    let socket, isConnected = false;
    try {
      socket = require('tls').connect({ servername: path !== undefined || isIP(host) ? '' : host, ...configuration.tls, ...path === undefined ? { host, port } : { path } });
    } catch {
      configuration.autoReconnect = false;
      setImmediate(this.whileDialing(() => this.fail(connectionClosed('Failed to create TLS context'))));
      return;
    }
    this.tls = socket;
    const whileOpen = (callback) => (argument) => {
      if (this.tls === socket) callback.call(this, argument);
    };
    socket.on('connect', () => isConnected = true);
    socket.on('secureConnect', whileOpen(open));
    socket.on('data', whileOpen((data) => this.native.read(data)));
    socket.on('end', whileOpen(close));
    socket.on('close', whileOpen(close));
    socket.on('error', whileOpen((error) => {
      /* What is wrong with a certificate, or with TLS, will be so the next time too */
      if (isConnected && this.state === CONNECTING && !error.syscall && error.code !== 'ECONNRESET') this.fail(error);
      else close.call(this);
    }));
  }

  /* It does not keep the process running: what it limits does */
  setTimer(milliseconds) {
    clearTimeout(this.timer);
    this.timer = milliseconds ? setTimeout(timedOut, milliseconds, this).unref() : undefined;
  }
}

function flushScheduled(connection) {
  connection.isScheduled = false;
  connection.flush();
}

function redial(connection) {
  connection.dial();
}

function timedOut(connection) {
  const { state, configuration } = connection;
  connection.fail(state === CONNECTED ? idleTimeout(`Idle timeout reached after ${configuration.idleTimeout}ms`)
    : connectionTimeout(`Connection timeout reached after ${configuration.connectionTimeout}ms`));
}

/* What the addon calls, as methods of a Connection: see RespConnection::Handler */

function open() {
  this.stopDialing?.();
  const { username, password, database } = this.configuration;
  const commands = [username || password ? ['HELLO', '3', 'AUTH', username || 'default', password] : ['HELLO', '3']];
  this.isSelecting = database > 0;
  if (this.isSelecting) commands.push(['SELECT', String(database)]);
  /* (ahead of the commands that native has) */
  const text = commands.map((args) => `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`).join('');
  if (this.tls) this.tls.write(text);
  else this.native.flushFirst(text);
}

function close() {
  if (this.dialNext) {
    this.dialNext();
  } else {
    this.closeSocket(false);
    this.closed();
  }
}

function reply(value, type) {
  reading = this;
  const isError = type === ERROR || type === BLOB_ERROR;
  if (this.state !== CONNECTED) {
    handleHello(this, value, type, isError);
  } else if (this.isSelecting) {
    handleSelect(this, value, type, isError);
  } else {
    const entry = this.head === this.sent ? undefined : this.shift();
    if (!isError) {
      entry?.resolve(type === INTEGER && entry.flags & BOOLEAN ? value > 0 : value);
    } else {
      const error = serverError(value);
      entry?.reject(error);
      if (this.isSubscriber) this.fail(error);
    }
  }
  return this.wantsBuffers();
}

function handleHello(connection, value, type, isError) {
  if (isError) {
    connection.fail(authenticationFailed(value));
  } else if (type === SIMPLE && value !== 'OK') {
    connection.fail(authenticationFailed('Authentication failed (unexpected response)'));
  } else if (type !== SIMPLE && type !== MAP) {
    connection.fail(authenticationFailed('Authentication failed with unexpected response'));
  } else {
    connection.state = CONNECTED;
    connection.isReconnecting = false;
    connection.retries = 0;
    connection.hello = value;
    connection.setTimer(connection.configuration.idleTimeout);
    const { client, onconnect, resolve } = connection;
    if (typeof onconnect === 'function') queueMicrotask(() => onconnect(client, value));
    connection.promise = connection.resolve = connection.reject = undefined;
    resolve?.(connection.resolvesToClient ? client : value);
    connection.resolvesToClient = false;
  }
}

function handleSelect(connection, value, type, isError) {
  connection.isSelecting = false;
  if (isError) connection.fail(invalidCommand(value));
  else if (type !== SIMPLE) connection.fail(invalidResponse('Received non-SELECT response while in the SELECT state.'));
  else if (value !== 'OK') connection.fail(invalidResponse('SELECT command failed with non-OK response'));
}

function push(type, data) {
  reading = this;
  if (this.state !== CONNECTED) return handleHello(this);
  if (this.isSelecting) return handleSelect(this);
  const tells = PUSHES[type];
  /* SUBSCRIBE is answered with a push for each channel, of which the first is taken for the reply */
  const isReply = tells >= SUBSCRIBED && this.head !== this.sent && this.entries[this.head].flags & SUBSCRIPTION;
  if (!isReply && !this.isSubscriber) return;
  if (tells === MESSAGE) {
    if (data.length > 1) callListeners(this.listeners.get(data[0]), data[0], data[1]);
  } else if (tells >= SUBSCRIBED) {
    if (tells === SUBSCRIBED) this.isSubscriber = true;
    else if (!this.listeners.size) this.isSubscriber = false;
    if (isReply) {
      this.shift().resolve(type === 'subscribe' ? this.listeners.size : type === 'unsubscribe' ? undefined : { __proto__: null, type, data });
      this.native.setBuffers(this.wantsBuffers());
    }
  } else if (tells !== PATTERN_MESSAGE) {
    this.fail(invalidResponseType('Unexpected push message kind without promise'));
  }
}

function callListeners(listeners = [], channel, message) {
  /* (not one that another has added) */
  for (let i = 0, { length } = listeners; i < length; i++) {
    try {
      listeners[i](message, channel);
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

function threw(error) {
  reading = this;
  if (this.state !== CONNECTED) {
    this.reject?.(error);
    this.promise = this.resolve = this.reject = undefined;
    this.fail(error);
  } else if (this.head !== this.sent) {
    this.shift().reject(error);
  }
  return this.wantsBuffers();
}

function invalid(error, isBuffered) {
  this.fail(INVALID[error](`Failed to read data (${isBuffered ? 'buffer' : 'stack'} path)`));
}

function read() {
  if (this.state === CONNECTED) this.timer?.refresh();
  this.flush();
  const isBusy = this.head !== this.entries.length || this.listeners.size !== 0 || this.state !== CONNECTED;
  if (!isBusy) this.tls?.unref();
  return isBusy;
}

const Native = addon._resp({ open, reply, threw, push, invalid, read, close, createError: serverError });
/* What the addon shares with this while it reads: see RespConnection::Shared */
const { shared } = Native, READING = 0, SEND = 1;
/* The Connection of the last reply: the one that is being read when shared[READING] */
let reading;

/* An argument of a command as the addon takes it, undefined for what is none */
function toArgument(value) {
  if (typeof value === 'string' || ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) return value;
  return typeof value === 'number' || isStringObject(value) ? String(value) : undefined;
}

function argument(value, name, method, type = 'string or buffer') {
  value = toArgument(value);
  if (value === undefined) throw invalidArgument(`Expected ${name} to be a ${type} for '${method}'.`);
  return value;
}

const isMissing = (value) => value === undefined || value === null;

/* With all arguments as argument() returns them */
function sendAll(connection, command, args, flags) {
  const refusal = connection.refusal();
  return refusal ? Promise.reject(refusal) : connection.wait(connection.native.appendArray(command, args), flags);
}

/* The Connection of a client, also of one that subscribes */
let connectionOf;

function connectionFor(client, method) {
  const connection = connectionOf(client);
  if (connection.isSubscriber) throw invalidState(`RedisClient.prototype.${method} cannot be called while in subscriber mode.`);
  return connection;
}

/* In place of a URL: options is a configuration, or undefined for that of the environment once it is needed */
const CONFIGURATION = Symbol('configuration');

class Client {
  #connection;

  static {
    connectionOf = (client) => {
      if (typeof client !== 'object' || client === null || !(#connection in client)) {
        const received = isMissing(client) || typeof client !== 'object' && typeof client !== 'function' ? String(client) : `an instance of ${client.constructor?.name || 'Object'}`;
        throw invalidThis(`Expected this to be instanceof RedisClient, but received ${received}`);
      }
      return client.#connection;
    };
  }

  constructor(url, options) {
    this.#connection = new Connection(this, url === CONFIGURATION ? options : parseConfiguration(url, options));
  }

  connect() {
    return connectionOf(this).connect();
  }

  close() {
    connectionOf(this).disconnect();
  }

  duplicate() {
    const { state, configuration } = connectionOf(this);
    const client = new RedisClient(CONFIGURATION, configuration && { ...configuration });
    if (state !== CONNECTED) return Promise.resolve(client);
    const connection = connectionOf(client);
    connection.resolvesToClient = true;
    return connection.connect();
  }

  send(command, args) {
    const connection = connectionOf(this);
    command = `${command}`;
    if (!Array.isArray(args)) throw new Error('Arguments must be an array');
    return sendAll(connection, command, Array.from(args, (arg) => argument(arg, 'argument', 'sendCommand')), flagsOf(command));
  }

  set(key, value, ...options) {
    const connection = connectionFor(this, 'set');
    if (typeof key !== 'string') key = argument(key, 'key', 'set');
    if (typeof value !== 'string') value = argument(value, 'value', 'set', 'string or buffer or number');
    if (options.length) {
      const args = [key, value];
      addPresent(args, options, 0, 'arguments', 'set');
      return sendAll(connection, 'SET', args, 0);
    }
    const refusal = connection.refusal();
    return refusal ? Promise.reject(refusal) : connection.wait(connection.native.append('SET', key, value), 0);
  }

  expire(key, seconds) {
    const connection = connectionFor(this, 'expire');
    key = argument(key, 'key', 'expire');
    return sendAll(connection, 'EXPIRE', [key, String(integer(seconds, 'seconds', 0x7fffffff))], 0);
  }

  ping(message) {
    const connection = connectionOf(this);
    return sendAll(connection, 'PING', isMissing(message) ? [] : [argument(message, 'message', 'ping')], 0);
  }

  sadd() {
    return sendMembers(connectionFor(this, 'sadd'), 'sadd', arguments);
  }

  srem() {
    return sendMembers(connectionFor(this, 'srem'), 'srem', arguments);
  }

  spop(key, count) {
    return sendCount(connectionFor(this, 'spop'), 'spop', key, count);
  }

  srandmember(key, count) {
    return sendCount(connectionFor(this, 'srandmember'), 'srandmember', key, count);
  }

  hmget(key, fields) {
    const connection = connectionFor(this, 'hmget');
    if (arguments.length < 2) throw new Error('HMGET requires at least a key and one field');
    const args = [argument(key, 'key', 'hmget')];
    if (Array.isArray(fields)) {
      if (!fields.length) throw new Error('HMGET requires at least one field');
      for (const field of fields) args.push(argument(field, 'field', 'hmget'));
    } else {
      addPresent(args, arguments, 1, 'field', 'hmget');
    }
    return sendAll(connection, 'HMGET', args, 0);
  }

  hincrby(key, field, increment) {
    return sendAll(connectionFor(this, 'hincrby'), 'HINCRBY', [`${key}`, `${field}`, `${increment}`], 0);
  }

  hincrbyfloat(key, field, increment) {
    return sendAll(connectionFor(this, 'hincrbyfloat'), 'HINCRBYFLOAT', [`${key}`, `${field}`, `${increment}`], 0);
  }

  /* (Bun has the name in capitals in the message of these two) */
  hset() {
    return sendHash(connectionFor(this, 'HSET'), 'HSET', arguments);
  }

  hmset() {
    return sendHash(connectionFor(this, 'HMSET'), 'HMSET', arguments);
  }

  publish(channel, message) {
    const connection = connectionFor(this, 'publish');
    if (typeof channel !== 'string') throw invalidArgument("Expected channel to be a string for 'publish'.");
    if (typeof message !== 'string') throw invalidArgument("Expected message to be a string for 'publish'.");
    return sendAll(connection, 'PUBLISH', [channel, message], 0);
  }

  subscribe(channels, listener) {
    const connection = connectionOf(this), { listeners } = connection;
    if (typeof listener !== 'function') throw invalidArgument("Expected listener to be a function for 'subscribe'.");
    if (typeof channels !== 'string' && !Array.isArray(channels)) throw invalidArgument("Expected channel to be a string or array for 'subscribe'.");
    const refusal = connection.refusal();
    if (refusal) return Promise.reject(refusal);
    const args = [];
    for (const channel of toChannels(channels, 'subscribe')) {
      args.push(argument(channel, 'channel', 'subscribe', 'string'));
      if (listeners.has(channel)) listeners.get(channel).push(listener);
      else listeners.set(ownString(channel), [listener]);
    }
    return sendAll(connection, 'SUBSCRIBE', args, flagsOf('SUBSCRIBE'));
  }

  unsubscribe(channels, listener) {
    const connection = connectionOf(this), { listeners } = connection;
    if (!connection.isSubscriber) throw invalidState('RedisClient.prototype.unsubscribe can only be called while in subscriber mode.');
    const args = [];
    if (!arguments.length) {
      listeners.clear();
    } else if (arguments.length === 2) {
      if (typeof channels !== 'string') throw invalidArgument("Expected channel to be a string for 'unsubscribe'.");
      if (typeof listener !== 'function') throw invalidArgument("Expected listener to be a function for 'unsubscribe'.");
      const left = listeners.get(channels)?.filter((other) => other !== listener);
      if (left?.length) listeners.set(channels, left);
      if (!left || left.length) return Promise.resolve(undefined);
      listeners.delete(channels);
      args.push(channels);
    } else {
      if (typeof channels !== 'string' && !Array.isArray(channels)) throw invalidArgument("Expected channel to be a string or array for 'unsubscribe'.");
      for (const channel of toChannels(channels, 'unsubscribe')) {
        args.push(argument(channel, 'channel', 'unsubscribe', 'string'));
        listeners.delete(channel);
      }
    }
    return sendAll(connection, 'UNSUBSCRIBE', args, flagsOf('UNSUBSCRIBE'));
  }

  get connected() {
    return connectionOf(this).state === CONNECTED;
  }

  get bufferedAmount() {
    const { native, tls } = connectionOf(this);
    return native.getBufferedAmount() + (tls?.writableLength ?? 0);
  }

  get onconnect() {
    return connectionOf(this).onconnect;
  }

  set onconnect(handler) {
    connectionOf(this).onconnect = handler;
  }

  get onclose() {
    return connectionOf(this).onclose;
  }

  set onclose(handler) {
    connectionOf(this).onclose = handler;
  }
}

function toChannels(channels, method) {
  if (typeof channels === 'string') return [channels];
  if (!channels.length) throw invalidArgument(`${method} requires at least one channel`);
  return channels;
}

/* Adds those from index on, up to one that is missing */
function addPresent(args, values, index, name, method) {
  for (; index < values.length && !isMissing(values[index]); index++) args.push(argument(values[index], name, method));
}

function sendMembers(connection, method, values) {
  const command = method.toUpperCase();
  if (values.length < 2) throw new Error(`${command} requires at least a key and one member`);
  const args = [argument(values[0], 'key', method)];
  addPresent(args, values, 1, 'member', method);
  return sendAll(connection, command, args, 0);
}

function sendCount(connection, method, key, count) {
  const args = [argument(key, 'key', method)];
  if (!isMissing(count)) args.push(argument(count, 'count', method, 'number or string'));
  return sendAll(connection, method.toUpperCase(), args, 0);
}

/* The fields and values of an object, of an array, or one after the other, each as the string it converts to */
function sendHash(connection, command, values) {
  const args = [`${values[0]}`], fields = values[1];
  if (Array.isArray(fields)) {
    if (fields.length % 2) throw new Error('Array must have an even number of elements (field-value pairs)');
    for (const field of fields) args.push(`${field}`);
  } else if (typeof fields === 'function' || typeof fields === 'object' && fields !== null) {
    for (const name of Object.keys(fields)) args.push(name, `${fields[name]}`);
  } else {
    if (values.length < 3) throw new Error('HSET requires at least key, field, and value arguments');
    if (values.length % 2 === 0) throw new Error('HSET requires field-value pairs (even number of arguments after key)');
    for (let i = 1; i < values.length; i++) args.push(`${values[i]}`);
  }
  if (args.length === 1) throw new Error('HSET requires at least one field-value pair');
  return sendAll(connection, command, args, 0);
}

/* The other commands: the length of the method in Bun, and the names of its arguments. With ... there are any number,
 * none of them missing; with ?... those that are missing are left out, with key... too, but for the first */
const COMMANDS = {
  append: '0 key value', bitcount: '0 key', bitfield: '1 ...', bitop: '3 ...', bitpos: '2 ...', blmove: '5 ...',
  blmpop: '3 ...', blpop: '2 ...', brpop: '2 ...', brpoplpush: '3 source destination timeout', bzmpop: '3 ...',
  bzpopmax: '2 ...', bzpopmin: '2 ...', client: '1 ...', command: '0 ...', config: '1 ...', copy: '0 ...', dbsize: '0',
  debug: '1 ...', decr: '1 key', decrby: '2 key decrement', del: '1 key...', dump: '0 key', echo: '1 message',
  eval: '2 ...', evalsha: '2 ...', exists: '1 key', expireat: '2 key timestamp', expiretime: '0 key', fcall: '2 ...',
  flushall: '0 ...', flushdb: '0 ...', function: '1 ...', geoadd: '4 ...', geodist: '3 ...', geohash: '2 ...',
  geopos: '2 ...', geosearch: '3 ...', geosearchstore: '4 ...', get: '1 key', getbit: '2 key offset', getBuffer: '1 key',
  getdel: '0 key', getex: '0 ...', getrange: '3 key start end', getset: '0 key value', hdel: '2 key...',
  hexists: '2 key field', hexpire: '3 ...', hexpireat: '3 ...', hexpiretime: '2 ...', hget: '2 key field',
  hgetall: '0 key', hgetdel: '2 ...', hgetex: '2 ...', hkeys: '0 key', hlen: '0 key', hpersist: '2 ...',
  hpexpire: '3 ...', hpexpireat: '3 ...', hpexpiretime: '2 ...', hpttl: '2 ...', hrandfield: '1 key...',
  hscan: '2 key...', hsetex: '3 ...', hsetnx: '3 key field value', hstrlen: '0 key field', httl: '2 ...', hvals: '0 key',
  incr: '1 key', incrby: '2 key increment', incrbyfloat: '2 key increment', info: '0 ...', keys: '0 key', lastsave: '0',
  lcs: '2 ...', lindex: '2 key index', linsert: '4 ...', llen: '0 key', lmove: '4 ...', lmpop: '2 ...', lpop: '0 key...',
  lpos: '2 ...', lpush: '0 ?...', lpushx: '0 ?...', lrange: '3 key start stop', lrem: '3 key count element',
  lset: '3 key index element', ltrim: '3 key start stop', mget: '0 key...', mset: '0 ...', msetnx: '0 ...',
  object: '2 ...', persist: '0 key', pexpire: '2 key milliseconds', pexpireat: '2 key milliseconds-timestamp',
  pexpiretime: '0 key', pfadd: '0 key value', pfcount: '1 ...', pfmerge: '1 ...', psetex: '3 key milliseconds value',
  psubscribe: '0 ...', pttl: '0 key', pubsub: '0 ...', punsubscribe: '0 ...', randomkey: '0', rename: '2 key newkey',
  renamenx: '2 key newkey', rpop: '0 key...', rpoplpush: '2 source destination', rpush: '0 ?...', rpushx: '0 ?...',
  scan: '0 ...', scard: '0 key', script: '0 ...', sdiff: '1 ...', sdiffstore: '2 ...', select: '0 ...',
  setbit: '3 key offset value', setex: '3 key seconds value', setnx: '0 key value', setrange: '3 key offset value',
  sinter: '1 ...', sintercard: '1 ...', sinterstore: '2 ...', sismember: '2 key value', smembers: '1 key',
  smismember: '2 ...', smove: '0 source destination member', sort: '1 ...', spublish: '0 channel message',
  sscan: '2 ...', strlen: '0 key', substr: '0 key start end', sunion: '1 ...', sunionstore: '2 ...', time: '0',
  touch: '0 key...', ttl: '1 key', type: '1 key', unlink: '0 key...', wait: '2 numreplicas timeout', xack: '3 ...',
  xadd: '3 ...', xautoclaim: '5 ...', xclaim: '5 ...', xdel: '2 ...', xgroup: '2 ...', xinfo: '2 ...', xlen: '1 key',
  xpending: '2 ...', xrange: '3 ...', xread: '3 ...', xreadgroup: '6 ...', xrevrange: '3 ...', xsetid: '2 ...',
  xtrim: '3 ...', zadd: '3 ...', zcard: '0 key', zcount: '3 key min max', zdiff: '1 ...', zdiffstore: '2 ...',
  zincrby: '3 key increment member', zinter: '2 ...', zintercard: '1 ...', zinterstore: '3 ...',
  zlexcount: '3 key min max', zmpop: '2 ...', zmscore: '0 ?...', zpopmax: '0 key...', zpopmin: '0 key...',
  zrandmember: '0 key...', zrange: '3 ...', zrangebylex: '3 key...', zrangebyscore: '3 ...', zrangestore: '4 ...',
  zrank: '0 key...', zrem: '2 key...', zremrangebylex: '3 key min max', zremrangebyrank: '3 key start stop',
  zremrangebyscore: '3 key min max', zrevrange: '3 ...', zrevrangebylex: '3 key...', zrevrangebyscore: '3 ...',
  zrevrank: '0 key...', zscan: '2 ...', zscore: '0 key value', zunion: '2 ...', zunionstore: '3 ...',
};
/* Of the methods above */
const LENGTHS = { connect: 0, close: 0, duplicate: 0, send: 2, set: 2, expire: 2, ping: 0, sadd: 2, srem: 2, spop: 1, srandmember: 1,
  hmget: 2, hincrby: 3, hincrbyfloat: 3, hset: 2, hmset: 2, publish: 0, subscribe: 0, unsubscribe: 0 };
const BOOLEAN_METHODS = ['exists', 'hexists', 'hsetnx', 'sismember', 'smove'];
const SUBSCRIBER_METHODS = ['client', 'pubsub', 'psubscribe', 'punsubscribe'];

function makeMethod(name, [first, second, third]) {
  const command = name === 'getBuffer' ? 'GET' : name.toUpperCase();
  const flags = flagsOf(command) | (name === 'getBuffer' ? BUFFERS : 0) | (BOOLEAN_METHODS.includes(name) ? BOOLEAN : 0);
  const find = SUBSCRIBER_METHODS.includes(name) ? connectionOf : connectionFor;
  if (first === undefined) {
    return { [name]() {
      return sendAll(find(this, name), command, [], flags);
    } };
  }
  if (first.endsWith('...')) {
    return { [name](...args) {
      const connection = find(this, name);
      if (first === 'key...' && isMissing(args[0])) throw missingArgument('The "key" argument must be specified');
      let count = 0;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (first === '...' || !isMissing(arg)) args[count++] = argument(arg, 'additional arguments', name);
      }
      if (count !== args.length) args.length = count;
      return sendAll(connection, command, args, flags);
    } };
  }
  return { [name](a, b, c) {
    const connection = find(this, name);
    if (typeof a !== 'string') a = argument(a, first, name);
    if (second !== undefined && typeof b !== 'string') b = argument(b, second, name);
    if (third !== undefined && typeof c !== 'string') c = argument(c, third, name);
    const refusal = connection.refusal();
    if (refusal) return Promise.reject(refusal);
    const { native } = connection;
    return connection.wait(third !== undefined ? native.append(command, a, b, c) : second !== undefined ? native.append(command, a, b) : native.append(command, a), flags);
  } };
}

function RedisClient(url, options) {
  if (!new.target) throw illegalConstructor("RedisClient constructor cannot be invoked without 'new'");
  return Reflect.construct(Client, [url, options], new.target);
}
Object.defineProperty(RedisClient, 'length', { value: 0 });

/* The prototype is as that of Bun: in the order of the alphabet, enumerable, and not configurable */
const properties = Object.getOwnPropertyDescriptors(Client.prototype);
delete properties.constructor;
for (const [name, usage] of Object.entries(COMMANDS)) {
  const [length, ...names] = usage.split(' ');
  properties[name] = { value: makeMethod(name, names)[name], writable: true };
  LENGTHS[name] = Number(length);
}
for (const name of Object.keys(properties).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))) {
  const { value } = properties[name];
  if (value) Object.defineProperty(value, 'length', { value: LENGTHS[name] });
  Object.defineProperty(RedisClient.prototype, name, { ...properties[name], enumerable: true, configurable: false });
}
Object.defineProperty(RedisClient.prototype, Symbol.toStringTag, { value: 'RedisClient', configurable: true });

module.exports = { RedisClient, redis: new RedisClient(CONFIGURATION) };
