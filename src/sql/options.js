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

/* What `new SQL(address, options)` means: an address, the options and the environment become one object with every
 * setting in it. The same names in the same order of precedence as in Bun */

const { invalidArgValue, invalidArgType, withCode } = require('./errors.js');

const SSL = { disable: 0, prefer: 1, require: 2, verifyCA: 3, verifyFull: 4 };
const SSL_MODES = {
  __proto__: null,
  disable: SSL.disable, disabled: SSL.disable,
  allow: SSL.prefer, prefer: SSL.prefer, preferred: SSL.prefer,
  require: SSL.require, required: SSL.require,
  'verify-ca': SSL.verifyCA, verify_ca: SSL.verifyCA,
  'verify-full': SSL.verifyFull, verify_full: SSL.verifyFull, 'verify-identity': SSL.verifyFull, verify_identity: SSL.verifyFull,
};
const REDACTED = '[REDACTED]';
const ADAPTERS = '"postgres", "sqlite", "mysql", "mariadb"';
const SCHEME = /^[a-z][a-z0-9+.-]*$/i;
const { hasOwn } = Object;

function env(name) {
  return hasOwn(process.env, name) ? process.env[name] : undefined;
}

/* PGHOST and PG_HOST */
function pgEnv(name) {
  return env('PG_' + name) || env('PG' + name);
}

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function sslModeOf(value) {
  if (!value) return SSL.disable;
  const name = String(value).toLowerCase();
  const mode = SSL_MODES[name];
  if (mode === undefined) {
    throw invalidArgValue('sslmode', name, 'must be one of: disable, allow, prefer, require, verify-ca, verify-full');
  }
  return mode;
}

function adapterOfScheme(scheme) {
  switch (scheme) {
    case 'postgres':
    case 'postgresql':
      return 'postgres';
    case 'mysql':
    case 'mysql2':
      return 'mysql';
    case 'mariadb':
      return 'mariadb';
    case 'file':
    case 'sqlite':
      return 'sqlite';
    default:
      return null;
  }
}

function schemeOf(address) {
  if (address instanceof URL) return address.protocol.slice(0, -1);
  if (address === ':memory:' || /^(?:sqlite|file):/i.test(address)) return 'sqlite';
  const end = address.indexOf('://');
  return end === -1 ? '' : address.slice(0, end).trim().toLowerCase();
}

/* The variables that name a server, in the order they are read, and the adapter that each name stands for */
const URL_VARIABLES = [
  [null, 'DATABASE_URL'], [null, 'DATABASEURL'], [null, 'TLS_DATABASE_URL'],
  ['postgres', 'POSTGRES_URL'], ['postgres', 'PGURL'], ['postgres', 'PG_URL'], ['postgres', 'TLS_POSTGRES_DATABASE_URL'],
  ['mysql', 'MYSQL_URL'], ['mysql', 'MYSQLURL'], ['mysql', 'TLS_MYSQL_DATABASE_URL'],
  ['mariadb', 'MARIADB_URL'], ['mariadb', 'MARIADBURL'], ['mariadb', 'TLS_MARIADB_DATABASE_URL'],
  ['sqlite', 'SQLITE_URL'], ['sqlite', 'SQLITEURL'],
];
const isMySQL = adapter => adapter === 'mysql' || adapter === 'mariadb';

/* The address in the environment. `namesServer`: the arguments name a server, and the address only fills in what they
 * leave out. Otherwise, with an `adapter`, the address of another adapter counts as not set; where it has a host it is
 * returned as `other`, for what it asks of TLS still holds for the connection that is made */
function fromEnvironment(adapter, namesServer) {
  const found = { address: null, adapter: null, tls: false, other: null };
  for (const [implied, name] of URL_VARIABLES) {
    if (implied && (adapter ? implied !== adapter : namesServer && implied === 'sqlite')) continue;
    const address = env(name);
    if (!address) continue;
    const tls = name.startsWith('TLS_');
    const named = adapterOfScheme(schemeOf(address));
    const foreign = !namesServer && !implied && adapter && named && named !== adapter && !(isMySQL(named) && isMySQL(adapter));
    if (foreign && adapter !== 'sqlite' && named !== 'sqlite') {
      if (URL.canParse(address) && new URL(address).hostname) {
        found.other ??= { address, tls };
        continue;
      }
    } else if (foreign || (namesServer && named === 'sqlite')) {
      found.tls ||= tls;
      continue;
    }
    found.address = address;
    found.adapter = named === 'sqlite' ? named : implied;
    found.tls ||= tls;
    return found;
  }
  return found;
}

const TARGET_OPTIONS = ['adapter', 'filename', 'url'];
const SERVER_OPTIONS = ['hostname', 'host', 'port', 'username', 'user', 'password', 'pass', 'database', 'db', 'path',
  'socket', 'tls', 'ssl', 'connection', 'max', 'idleTimeout', 'idle_timeout', 'connectionTimeout', 'connection_timeout',
  'connectTimeout', 'connect_timeout', 'maxLifetime', 'max_lifetime', 'bigint', 'prepare', 'allowPublicKeyRetrieval',
  'foundRows', 'channelBinding', 'transform', 'onconnect', 'onclose'];
const SQLITE_OPTIONS = ['readonly', 'create', 'safeIntegers'];
const NAMES_A_SERVER = ['hostname', 'host', 'port', 'username', 'user', 'password', 'pass', 'database', 'db', 'path',
  'socket', 'tls', 'ssl'];

/* Whether `object` has `name` from Object.prototype only: what somebody put there is not the caller's */
function isPolluted(object, name) {
  if (!hasOwn(Object.prototype, name)) return false;
  while (object && object !== Object.prototype && !hasOwn(object, name)) object = Object.getPrototypeOf(object);
  return !object || object === Object.prototype;
}

/* An options object that stands alone also gives what it inherits: an instance of a class of settings */
function readInherited(options, source, names) {
  for (const name of names) {
    if (hasOwn(options, name) || isPolluted(source, name)) continue;
    const value = source[name];
    if (value !== undefined) options[name] = value;
  }
}

/* Which server: [options, address or null, whether the name of a variable asks for TLS, the address passed over] */
function resolveTarget(first, second) {
  let address = null;
  if (typeof first === 'string' || first instanceof URL) {
    address = first;
    first = undefined;
  }
  const readsEnvironment = address === null;
  const options = { __proto__: null, ...first, ...second };
  const inherits = first ? null : second;
  if (inherits) readInherited(options, inherits, TARGET_OPTIONS);

  const asked = options.adapter || null;
  if (asked && asked !== 'postgres' && asked !== 'sqlite' && !isMySQL(asked)) {
    throw new Error(`Unsupported adapter: ${asked}. Supported adapters: ${ADAPTERS}`);
  }
  const filename = !asked || asked === 'sqlite' ? options.filename : undefined;
  address = filename || options.url || address || null;
  let adapter = asked || (address && adapterOfScheme(schemeOf(address)));

  if (inherits) {
    const implied = !asked && adapter !== 'sqlite' && readsEnvironment ? fromEnvironment(null, false).adapter : null;
    if (asked === 'sqlite') readInherited(options, inherits, SQLITE_OPTIONS);
    else if (asked || (implied && implied !== 'sqlite')) readInherited(options, inherits, SERVER_OPTIONS);
  }
  if (!adapter && filename && !NAMES_A_SERVER.some(name => options[name])) adapter = 'sqlite';

  let tls = false, other = null;
  if (readsEnvironment) {
    const namesServer = adapter !== 'sqlite'
      && !!(address || options.hostname || options.host || options.path || options.socket);
    const found = fromEnvironment(asked, namesServer);
    ({ tls, other } = found);
    address ||= found.address;
    if (address) other = null;
    if (!adapter || (!asked && found.adapter && isMySQL(adapter) && isMySQL(found.adapter))) adapter = found.adapter;
  }

  if (!adapter) {
    const scheme = address === null ? '' : schemeOf(address);
    adapter = ['', 'http', 'https', 'ftp'].includes(scheme) ? 'postgres' : adapterOfScheme(scheme);
    if (!adapter) {
      /* without a scheme, what is in front of a :// further back can be anything, a password too */
      throw new Error(`Unsupported protocol: ${SCHEME.test(scheme) ? scheme : REDACTED}. Supported adapters: ${ADAPTERS}`);
    }
  }
  if (isMySQL(adapter)) {
    throw new Error('SQL of uWebSockets.js is a client for PostgreSQL and SQLite only under Node.js: it does not connect to MySQL or MariaDB');
  }
  return { adapter, options, address, tls, other };
}

/* What an error may say of an address that is none: anything behind the scheme can be a password */
function withoutSecrets(address) {
  const start = address.indexOf('://') + 3;
  if (!SCHEME.test(address.slice(0, start - 3))) return REDACTED;
  return address.slice(0, start) + (address.startsWith(':memory:', start) ? ':memory:' : REDACTED);
}

/* The settings of SQLite: the options as they came, and the file. In the address, ?mode= says how it is opened: ro,
 * rw or rwc, the least of them where there are several; memory is no mode of the file */
function parseSQLiteOptions(address, options) {
  if ('readOnly' in options) throw new TypeError('Misspelled option "readOnly" should be "readonly"');
  let filename = (address instanceof URL ? address.href : address || '').trim();
  const prefix = /^(?:sqlite|file):(?:\/\/)?/i.exec(filename.slice(0, 9))?.[0] ?? '';
  let access = 0, { channelBinding } = options;
  const queryStart = filename.indexOf('?');
  if (queryStart !== -1) {
    let query = filename.slice(queryStart + 1);
    filename = filename.slice(0, queryStart);
    const hashStart = query.indexOf('#');
    if (hashStart !== -1) {
      if (new URLSearchParams(query.slice(hashStart + 1)).getAll('mode').includes('ro')) access = 1;
      query = query.slice(0, hashStart);
    }
    const parameters = new URLSearchParams(query);
    channelBinding ||= parameters.get('channel_binding');
    for (const mode of parameters.getAll('mode')) {
      if (mode === 'memory') continue;
      const rank = mode === 'ro' ? 1 : mode === 'rw' ? 2 : mode === 'rwc' ? 3 : 0;
      if (rank === 0) throw invalidArgValue('mode', mode, 'must be one of: ro, rw, rwc, memory');
      if (access === 0 || rank < access) access = rank;
    }
  }
  if (channelBinding === 'require') {
    throw invalidArgValue('channelBinding', channelBinding, 'is not supported by the sqlite adapter: channel binding is a PostgreSQL feature');
  }
  if (filename.toLowerCase() === 'sqlite:memory') {
    filename = ':memory:';
  } else if (prefix.toLowerCase() === 'file://') {
    try {
      filename = require('url').fileURLToPath(filename);
    } catch {
      filename = filename.slice(prefix.length);
    }
  } else {
    filename = filename.slice(prefix.length);
  }
  const settings = { ...options, adapter: 'sqlite', filename: filename || ':memory:' };
  if (access !== 0) {
    if (options.readonly === undefined) settings.readonly = access === 1;
    if (access !== 1 && options.create === undefined) settings.create = access === 3;
  }
  if (options.readwrite !== undefined && !options.readwrite) settings.readonly = true;
  const safeIntegers = options.safeIntegers ?? options.bigint;
  if (safeIntegers !== undefined) settings.safeIntegers = safeIntegers;
  if (options.transform != null) settings.transform = parseTransform(options.transform);
  return settings;
}

/* [URL, host name] */
function parseAddress(address, adapter) {
  let url = address;
  if (!(address instanceof URL)) {
    const text = address.includes('://') ? address : 'postgres://' + address;
    if (!URL.canParse(text)) {
      /* URL refuses credentials or a port without a host, which libpq takes from elsewhere */
      const start = text.indexOf('://') + 3;
      let end = text.slice(start).search(/[/?#]/);
      end = end === -1 ? text.length : start + end;
      const host = Math.max(start, text.lastIndexOf('@', end) + 1);
      if (end > start && (host === end || text[host] === ':')) {
        const withHost = `${text.slice(0, host)}localhost${text.slice(host)}`;
        if (URL.canParse(withHost)) return [new URL(withHost), ''];
      }
      const input = withoutSecrets(text);
      if (adapter && text.includes('sqlite')) {
        throw new Error(`Invalid URL '${input}' for ${adapter}. Did you mean to specify \`{ adapter: "sqlite" }\`?`);
      }
      const error = withCode(new TypeError('Invalid URL'), 'ERR_INVALID_URL');
      error.input = input;
      throw error;
    }
    url = new URL(text);
  }
  /* as in libpq, the percent-encoded directory of a unix socket */
  return [url, /^%2f/i.test(url.hostname) ? decodeURIComponent(url.hostname) : url.hostname];
}

const QUERY_OPTIONS = {
  __proto__: null,
  path: 'path', socket: 'path', connect_timeout: 'connectionTimeout', idle_timeout: 'idleTimeout',
  max_lifetime: 'maxLifetime', max: 'max', prepare: 'prepare', foundrows: 'foundRows', channel_binding: 'channelBinding',
  /* of libpq */
  host: 'hostname', port: 'port', user: 'username', password: 'password', dbname: 'database',
};
const QUERY_TLS_OPTIONS = {
  __proto__: null, sslrootcert: 'caFile', sslcert: 'certFile', sslkey: 'keyFile', sslpassword: 'passphrase',
};
/* These tune libpq itself. The server would refuse them as parameters of the session */
const LIBPQ_ONLY = new Set(['keepalives', 'keepalives_idle', 'keepalives_interval', 'keepalives_count', 'tcp_user_timeout',
  'target_session_attrs', 'load_balance_hosts', 'fallback_application_name', 'sslnegotiation', 'sslcompression']);

function setParameter(parameters, name, key, raw) {
  const value = `${raw}`;
  if (key.includes('\0') || value.includes('\0')) throw invalidArgValue(name, REDACTED, 'must not contain null bytes');
  parameters[key] = value;
}

/* The part of the address behind the ?. What is no option of the client is a parameter of the session */
function readQuery(url, parameters) {
  const query = { __proto__: null };
  const values = { __proto__: null };
  for (const [key, value] of url.searchParams) values[key] = key in values ? [].concat(values[key], value) : value;
  for (const key in values) {
    const value = `${values[key]}`;
    const name = key.toLowerCase();
    if (name === 'sslmode' || name === 'ssl-mode' || name === 'ssl_mode') {
      query.sslMode = sslModeOf(value);
    } else if (name === 'ssl' || name === 'tls') {
      const flag = value.toLowerCase();
      if (flag === 'true' || flag === '1') query.tls ||= true;
      else if (flag === 'false' || flag === '0') query.sslMode = SSL.disable;
      else if (flag) query.sslMode = sslModeOf(flag);
    } else if (QUERY_OPTIONS[name]) {
      if (value) query[QUERY_OPTIONS[name]] ||= value;
    } else if (QUERY_TLS_OPTIONS[name]) {
      if (!value) continue;
      if (!isObject(query.tls)) query.tls = { __proto__: null };
      if (name === 'sslrootcert' && value === 'system') query.tls.rejectUnauthorized = true;
      else query.tls[QUERY_TLS_OPTIONS[name]] = value;
    } else if (!LIBPQ_ONLY.has(name) && !(name === 'gssencmode' && value !== 'require')) {
      setParameter(parameters, `options.${key}`, key, value);
    }
  }
  return query;
}

function isDirectory(path) {
  try {
    return require('fs').statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function seconds(name, value) {
  if (value == null) return undefined;
  const number = Number(value);
  if (!(number >= 0 && number <= 2 ** 31)) throw invalidArgValue(name, number, 'must be a non-negative integer less than 2^31');
  return number * 1000;
}

/* { undefined, column: { from, to } }. A function is one of SQL.toCamel ... SQL.fromKebab, whose `column` says which
 * direction it is for */
function parseTransform(transform) {
  const column = isObject(transform) ? transform.column : undefined;
  if (!isObject(transform) || (typeof transform === 'function' && column === undefined)) {
    throw invalidArgType('transform', 'of type object', transform);
  }
  let from, to;
  if (typeof column === 'function') from = column;
  else if (isObject(column)) ({ from, to } = column);
  else if (column != null) throw invalidArgType('transform.column', 'one of type function or object', column);
  if (from != null && typeof from !== 'function') throw invalidArgType('transform.column.from', 'of type function', from);
  if (to != null && typeof to !== 'function') throw invalidArgType('transform.column.to', 'of type function', to);
  return { undefined: transform.undefined, column: { from: from ?? undefined, to: to ?? undefined } };
}

/* util.inspect() and console.log() of the options, and of a client, which has them: no secret is printed */
function inspectOptions() {
  const copy = { ...this };
  if (copy.password) copy.password = REDACTED;
  if (isObject(copy.tls)) {
    copy.tls = { ...copy.tls };
    if (copy.tls.key) copy.tls.key = REDACTED;
    if (copy.tls.passphrase) copy.tls.passphrase = REDACTED;
  }
  return copy;
}

function parseOptions(first, second) {
  const { adapter, options, address, tls: tlsByName, other } = resolveTarget(first, second);
  if (adapter === 'sqlite') return parseSQLiteOptions(address, options);

  const parameters = { __proto__: null };
  if (env('PGAPPNAME')) parameters.application_name = env('PGAPPNAME');
  if (env('PGOPTIONS')) parameters.options = env('PGOPTIONS');

  let url = null, urlHost = '', query = { __proto__: null };
  if (address !== null) {
    [url, urlHost] = parseAddress(address, options.adapter);
    query = readQuery(url, parameters);
  }
  const isUnixUrl = url !== null && url.protocol === 'unix:';

  const { connection } = options;
  if (isObject(connection)) {
    for (const key in connection) {
      if (connection[key] !== undefined && !isPolluted(connection, key)) {
        setParameter(parameters, `options.connection.${key}`, key, connection[key]);
      }
    }
  }
  let startup = '';
  for (const key in parameters) startup += `${key}\0${parameters[key]}\0`;

  /* An option, its other name, the address, the environment, a default: the first that is there. Only for the database
   * is the environment above the address */
  let hostname = options.hostname || options.host || query.hostname || urlHost || pgEnv('HOST') || 'localhost';
  const port = Number(options.port || query.port || url?.port || pgEnv('PORT') || 5432);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw invalidArgValue('port', port, 'must be a non-negative integer between 1 and 65535');
  }
  const username = options.username || options.user || query.username || decodeURIComponent(url?.username || '')
    || env('PGUSERNAME') || pgEnv('USER') || env('USER') || env('USERNAME') || 'postgres';
  const password = options.password || options.pass || query.password || decodeURIComponent(url?.password || '')
    || pgEnv('PASSWORD') || '';
  const database = options.database || options.db || pgEnv('DATABASE') || query.database
    || (!isUnixUrl && url !== null && decodeURIComponent(url.pathname.slice(1))) || username;

  let path = options.path || (typeof options.socket === 'string' && options.socket) || query.path
    || (isUnixUrl && url.pathname) || '';
  /* as in libpq, a host that starts with / is the directory of the socket */
  const hostIsPath = !path && hostname.startsWith('/');
  if (hostIsPath) {
    path = hostname;
    hostname = 'localhost';
  }
  if (path && !path.includes('/.s.PGSQL.') && (hostIsPath || isDirectory(path))) path = `${path}/.s.PGSQL.${port}`;

  const idleTimeout = seconds('options.idle_timeout', options.idleTimeout ?? options.idle_timeout ?? query.idleTimeout);
  const connectionTimeout = seconds('options.connection_timeout', options.connectionTimeout ?? options.connection_timeout
    ?? options.connectTimeout ?? options.connect_timeout ?? query.connectionTimeout ?? (env('PGCONNECT_TIMEOUT') || undefined));
  const maxLifetime = seconds('options.max_lifetime', options.maxLifetime ?? options.max_lifetime ?? query.maxLifetime);
  const max = Number(options.max ?? query.max ?? 10);
  if (!(max >= 1 && max <= 2 ** 31)) {
    throw invalidArgValue('options.max', max, 'must be a non-negative integer between 1 and 2^31');
  }
  const queryPrepare = query.prepare ? query.prepare !== 'false' && query.prepare !== '0' : undefined;
  const prepare = (options.prepare ?? queryPrepare) !== false;
  const channelBinding = options.channelBinding || query.channelBinding || env('PGCHANNELBINDING') || 'disable';
  if (!['disable', 'prefer', 'require'].includes(channelBinding)) {
    throw invalidArgValue('channelBinding', channelBinding, 'must be one of: disable, prefer, require');
  }
  const { onconnect, onclose } = options;
  if (onconnect !== undefined && typeof onconnect !== 'function') throw invalidArgType('onconnect', 'of type function', onconnect);
  if (onclose !== undefined && typeof onclose !== 'function') throw invalidArgType('onclose', 'of type function', onclose);
  const transform = options.transform != null ? parseTransform(options.transform) : undefined;

  const [sslMode, tls] = parseTLS(options, query, hostname, path, tlsByName, other);

  const settings = {
    adapter: 'postgres', hostname, port, username, password, database, tls, prepare,
    allowPublicKeyRetrieval: options.allowPublicKeyRetrieval === true,
    foundRows: !!(options.foundRows ?? (query.foundRows ? query.foundRows !== 'false' && query.foundRows !== '0' : undefined)),
    channelBinding, bigint: options.bigint, sslMode, query: startup, max,
  };
  Object.defineProperty(settings, Symbol.for('nodejs.util.inspect.custom'), {
    value: inspectOptions, configurable: true, writable: true,
  });
  if (idleTimeout !== undefined) settings.idleTimeout = idleTimeout;
  if (connectionTimeout !== undefined) settings.connectionTimeout = connectionTimeout;
  if (maxLifetime !== undefined) settings.maxLifetime = maxLifetime;
  if (onconnect !== undefined) settings.onconnect = onconnect;
  if (onclose !== undefined) settings.onclose = onclose;
  if (transform !== undefined) settings.transform = transform;
  if (path) settings.path = path;
  return settings;
}

/* [mode, options of TLS]. A certificate is verified only where something asks for it: a verify-* mode, a `ca`, a
 * `checkServerIdentity` or `rejectUnauthorized: true` */
function parseTLS(options, query, hostname, path, tlsByName, other) {
  let mode = query.sslMode ?? Math.max(tlsByName ? SSL.require : SSL.disable, sslModeOf(pgEnv('SSLMODE')));

  /* The address of another adapter's server is not used, but what it asks for still holds */
  let otherMode = SSL.disable;
  if (other !== null) {
    if (other.tls) otherMode = SSL.require;
    try {
      const asked = readQuery(parseAddress(other.address, 'postgres')[0], { __proto__: null });
      otherMode = asked.sslMode ?? otherMode;
      if (asked.tls && otherMode <= SSL.prefer) otherMode = SSL.require;
    } catch { /* one that cannot be read asks for nothing */ }
  }

  let tls;
  const option = options.tls || options.ssl;
  if (typeof option === 'string' && option) {
    mode = sslModeOf(option);
    otherMode = SSL.disable;
  } else if (!option && (options.tls === false || options.ssl === false)) {
    mode = otherMode = SSL.disable;
  } else {
    tls = option || query.tls;
  }
  if (tls && mode <= SSL.prefer) mode = SSL.require;

  const merged = { __proto__: null, ...query.tls, ...tls };
  const { rejectUnauthorized, checkServerIdentity } = merged;
  if (checkServerIdentity !== undefined && typeof checkServerIdentity !== 'function') {
    throw invalidArgType('tls.checkServerIdentity', 'of type function', checkServerIdentity);
  }
  if (mode !== SSL.disable && mode < SSL.verifyCA && (rejectUnauthorized === true
    || (rejectUnauthorized !== false && (merged.ca || merged.caFile || checkServerIdentity)))) {
    mode = SSL.verifyFull;
  }
  mode = Math.max(mode, otherMode);
  if (options.tls && typeof options.ssl === 'string') mode = Math.max(mode, sslModeOf(options.ssl));

  /* as in libpq: "sslmode is ignored for Unix domain socket communication" */
  if (path) return [SSL.disable, undefined];
  if (mode !== SSL.disable && (tls === undefined || tls === true || isObject(tls))) {
    merged.serverName ||= merged.servername || hostname;
    tls = merged;
  }
  return [mode, tls];
}

module.exports = { parseOptions, SSL };
