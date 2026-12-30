/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.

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

/* What these scripts and the addon call of each other: one more with each change of that, here and in addon.cpp */
const INTERFACE = 1;

const uWS = (() => {
	/* Bun does not load the addon: there uWS.App is built on Bun.serve */
	if (process.versions.bun) {
		return require('./bun.js');
	}
	/* Linux has a binary for glibc and one for musl libc (Alpine), and musl must never be given the one for glibc: with
	 * gcompat it loads it and dies inside dlopen. A Node.js built for musl has no RTLD_DEEPBIND, which only glibc has */
	const libc = process.platform === 'linux' && !('RTLD_DEEPBIND' in require('os').constants.dlopen) ? '_musl' : '';
	let native;
	try {
		native = require('./uws_' + process.platform + '_' + process.arch + libc + '_' + process.versions.modules + '.node');
		/* fs.stat() resolves a path on Windows before libuv sees it: . and .. go as text, and \\?\ lets it be long */
		if (process.platform === 'win32') {
			const { readFile } = native, { toNamespacedPath } = require('path');
			native.readFile = (path, ...rest) => readFile(typeof path === 'string' ? toNamespacedPath(path) : path, ...rest);
		}
	} catch (e) {
		return withoutAddon(e, libc);
	}
	/* not left to the first request that calls what is not there */
	const given = native[Symbol.for('uWS.interface')];
	if (given !== INTERFACE) {
		throw new Error(`uWebSockets.js: its scripts (interface ${INTERFACE}) and its addon (interface ${given ?? 'none'}) are of different builds. Install the package again, or build the addon from the same sources.`);
	}
	return native;
})();

/* Where the addon does not load (musl libc, a Node.js or a platform it is not built for, an x64 processor without
 * AVX2), the package is still Express: app.listen() serves with node:http, as Express's does, and tells the process
 * why the first time (application.js takes its server from here). Of the uWS API, what needs the addon throws when
 * used, saying why; etag, hmac, getParts and readFile work (the last two of bun.js, loaded when first called), as do the
 * JSON functions (json.js) and the constants */
function withoutAddon(cause, libc) {
	/* What dlopen of glibc says where the processor lacks what the addon is linked to need (build.c) */
	const noAvx2 = cause.message.includes('CPU ISA level');
	const message = (noAvx2
		? 'uWebSockets.js cannot run here: on x64 it needs a processor with AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator), which this one or the virtual machine lacks.'
		: 'This version of uWS.js (v20.70.0) supports only Node.js versions 22, 24 and 26 on (glibc) Linux, macOS and Windows, on Tier 1 platforms (https://github.com/nodejs/node/blob/master/BUILDING.md#platform-list).')
		+ ' Its Express API works without the addon, served by node:http.\n\n' + cause.toString();
	/* why, in a few words. The loader of musl, given the binary for glibc: "Error loading shared library ld-linux-..." */
	const reason = noAvx2 ? 'this processor lacks AVX2'
		: cause.code === 'MODULE_NOT_FOUND' ? `it has no binary for Node.js ${process.versions.node} on ${process.platform} ${process.arch}${libc && ' musl'}`
		: cause.message.startsWith('Error loading shared library ') ? 'it has no binary for musl libc'
		: `its binary for ${process.platform} ${process.arch} does not load here`;
	const unavailable = () => {
		throw new Error(message);
	};
	let crypto;
	const bytesOf = (value) => {
		const data = value instanceof ArrayBuffer || value instanceof SharedArrayBuffer ? new Uint8Array(value) : value;
		if (typeof data !== 'string' && !ArrayBuffer.isView(data)) throw new Error('Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
		return data;
	};
	/* the warning comes once in the process, whatever copies of the package it loads */
	const warned = Symbol.for('uWS.noAddonWarning');
	const api = {
		/* the entity tag of the addon (bun.js makes it on Bun.SHA1). Not its fast one: node has no such hash, and one in
		 * JavaScript takes 20 times as long as the SHA-1 of node */
		etag(entity, weak) {
			const data = bytesOf(entity);
			const length = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
			return `${weak ? 'W/' : ''}"${length.toString(16)}-${(crypto ??= require('crypto')).hash('sha1', data, 'base64').slice(0, 27)}"`;
		},
		hmac(data, key) {
			return (crypto ??= require('crypto')).createHmac('sha256', bytesOf(key)).update(bytesOf(data)).digest('base64').slice(0, 43);
		},
		getParts: (body, contentType) => require('./bun.js').getParts(body, contentType),
		readFile: (path, maxSize, callback, missing, forms) => require('./bun.js').readFile(path, maxSize, callback, missing, forms),
		DISABLED: 0, SHARED_COMPRESSOR: 1, SHARED_DECOMPRESSOR: 256, DEDICATED_COMPRESSOR: 248, DEDICATED_DECOMPRESSOR: 3840,
		DEDICATED_COMPRESSOR_3KB: 145, DEDICATED_COMPRESSOR_4KB: 146, DEDICATED_COMPRESSOR_8KB: 163, DEDICATED_COMPRESSOR_16KB: 180,
		DEDICATED_COMPRESSOR_32KB: 197, DEDICATED_COMPRESSOR_64KB: 214, DEDICATED_COMPRESSOR_128KB: 231, DEDICATED_COMPRESSOR_256KB: 248,
		DEDICATED_DECOMPRESSOR_512B: 2304, DEDICATED_DECOMPRESSOR_1KB: 2560, DEDICATED_DECOMPRESSOR_2KB: 2816, DEDICATED_DECOMPRESSOR_4KB: 3072,
		DEDICATED_DECOMPRESSOR_8KB: 3328, DEDICATED_DECOMPRESSOR_16KB: 3584, DEDICATED_DECOMPRESSOR_32KB: 3840,
		LIBUS_LISTEN_EXCLUSIVE_PORT: 1,
		/* the server app.listen(...args) serves an application with: http.createServer(app). app.listen(uwsApp, ...) throws */
		[Symbol.for('uWS.nodeHttpServer')](app, args) {
			const first = args[0];
			if (first !== null && typeof first === 'object' && typeof first.any === 'function' && typeof first.ws === 'function') throw new Error(message);
			if (process[warned] === undefined) {
				process[warned] = true;
				process.emitWarning(`uWebSockets.js does not serve with uWS: ${reason}. app.listen() serves with node:http instead.`, {
					code: 'UWS_NO_ADDON',
					detail: cause.toString().split('\n')[0],
				});
			}
			return require('http').createServer(app);
		},
	};
	for (const name of ['App', 'SSLApp', 'H3App', 'us_listen_socket_close', 'us_socket_local_port', 'getString', 'setString', 'getInteger',
		'setInteger', 'incInteger', 'getIntegerKeys', 'getStringKeys', 'deleteString', 'deleteInteger', 'deleteStringCollection',
		'deleteIntegerCollection', 'lock', 'unlock', 'setTimeout', 'clearTimeout', 'arm', '_cfg', 'us_listen_socket_ref', 'us_listen_socket_unref', 'getHeadersObject',
		'connect', '_resp', 'RedisClient']) {
		api[name] = unavailable;
	}
	/* a client whose methods and properties throw */
	api.redis = new Proxy({}, { get: unavailable });
	return api;
}

/* The package is Express 5 as well: express() makes an application, and the exports of Express are
 * next to those of uWS, so an application runs unchanged when 'express' resolves to this package.
 * The layer (./express) is loaded when express() is first called or an export of Express first read */
let layer = null;
const loadLayer = () => (layer ??= require('./express/index.js'));

module.exports = Object.assign(function express() {
  return loadLayer()();
}, uWS);

/* For app.set('etag', fastETag): the tag of etag(body, true, true). The layer knows it and has uWS make that tag as it
 * sends the body (express/response.js); this is what anyone else calls, Express with it too */
module.exports.fastETag = function fastETag(body, encoding) {
  const asItIs = typeof body !== 'string' || !encoding || encoding === 'utf8' || encoding === 'utf-8';
  return uWS.etag(asItIs ? body : Buffer.from(body, encoding), true, true);
};

/* An SSLApp is marked, for app.listen(sslApp, ...) of Express to serve it as TLS: on Bun an App and an
 * SSLApp are of one class */
const sslAppMark = Symbol.for('uWS.SSLApp');
module.exports.SSLApp = function SSLApp(options) {
  return Object.defineProperty(uWS.SSLApp(options), sslAppMark, { value: true });
};

/* A form with files read from the res of the raw API, loaded when first called */
let readForm;
module.exports.readForm = (res, contentType, options, callback) => {
  readForm ??= require('./express/lib/read-form.js');
  readForm(res, contentType, options, callback);
};

/* An export that is loaded when first read */
const lazy = (name, load) => {
  const define = (value) => Object.defineProperty(module.exports, name, { configurable: true, enumerable: true, writable: true, value });
  Object.defineProperty(module.exports, name, {
    configurable: true,
    enumerable: true,
    get() {
      const value = load();
      define(value);
      return value;
    },
    set: define,
  });
};

for (const name of ['application', 'request', 'response', 'Route', 'Router', 'compression', 'cookieParser', 'multipart', 'raw', 'static', 'text', 'urlencoded', 'validate']) {
  lazy(name, () => loadLayer()[name]);
}
/* express.json(), with the JSON functions of ./json.js on it: json.parse(), json.validate(), json.compile(), json.get() */
lazy('json', () => Object.assign(loadLayer().json, require('./json.js')));

/* The S3 client of Bun: there its own, on Node.js that of ./s3.js */
for (const name of ['s3', 'S3Client']) {
  lazy(name, () => (process.versions.bun ? Bun : require('./s3.js'))[name]);
}

/* uWS.sqlite is the module `bun:sqlite`: on Bun itself, on Node.js from a package that has SQLite and that only those
 * install who use it. Not enumerable, so that nothing that lists the exports (esm.js) loads it */
const SQLITE_PACKAGE = '@nanoexpress/sqlite';
Object.defineProperty(module.exports, 'sqlite', {
  configurable: true,
  get() {
    try {
      return require(process.versions.bun ? 'bun:sqlite' : SQLITE_PACKAGE);
    } catch (error) {
      /* Any other error is of the package itself */
      if (error.code !== 'MODULE_NOT_FOUND' || !error.message.includes(`'${SQLITE_PACKAGE}'`)) throw error;
      throw new Error(`uWS.sqlite needs the package ${SQLITE_PACKAGE}, which is not installed: npm install ${SQLITE_PACKAGE}`, { cause: error });
    }
  },
});

/* The PostgreSQL and SQLite client of Bun, SQL and sql: on Bun its own, elsewhere the one of ./sql, which needs no addon
 * (SQLite the package that uWS.sqlite is) */
for (const name of ['SQL', 'sql']) {
  lazy(name, () => (process.versions.bun ? Bun : require('./sql/index.js'))[name]);
}

/* The Redis client (redis.js), on Bun its own. Without the addon see withoutAddon */
if (!('RedisClient' in uWS)) {
  for (const name of ['redis', 'RedisClient']) {
    Object.defineProperty(module.exports, name, {
      configurable: true,
      enumerable: true,
      get() {
        if (!process.versions.bun) return require('./redis.js')[name];
        try {
          return Bun[name];
        } catch {
          /* Bun.redis throws for a bad REDIS_URL, and index.mjs reads every export: let it throw when it is used */
          return new Proxy({}, { get: () => Bun[name] });
        }
      },
    });
  }
}

const MAX_U8 = Math.pow(2, 8) - 1;
const MAX_U16 = Math.pow(2, 16) - 1;
const textEncoder = new TextEncoder();

/**
 * @param {RecognizedString|undefined} value
 * @return {Uint8Array<ArrayBuffer>}
 */
const toUint8Array = (value) => {
  if (value === undefined) return new Uint8Array(0);
  else if (typeof value === 'string') return textEncoder.encode(value);
  else if (value instanceof ArrayBuffer) return new Uint8Array(value);
  else if (value instanceof SharedArrayBuffer) return new Uint8Array(value);
  else return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
};

module.exports.DeclarativeResponse = class DeclarativeResponse {
  constructor() {
    this.instructions = [];
  }

  // Append instruction and 1-byte length values
  _appendInstruction(opcode, ...values) {
    this.instructions.push(opcode);
    values.forEach(value => {
      const uint8Array = toUint8Array(value);
      if (uint8Array.byteLength > MAX_U8) throw new RangeError('Data length exceeds '+ MAX_U8);
      this.instructions.push(uint8Array.byteLength, ...uint8Array);
    });
  }

  // Append instruction and 2-byte length value
  _appendInstructionWithLength(opcode, value) {
    const uint8Array = toUint8Array(value);
    if (uint8Array.byteLength > MAX_U16) throw new RangeError('Data length exceeds '+ MAX_U16);
    this.instructions.push(opcode, uint8Array.byteLength & 0xff, (uint8Array.byteLength >> 8) & 0xff, ...uint8Array);
  }

  writeHeader(key, value) { return this._appendInstruction(1, key, value), this; }
  writeBody() { return this.instructions.push(2), this; }
  writeQueryValue(key) { return this._appendInstruction(3, key), this; }
  writeHeaderValue(key) { return this._appendInstruction(4, key), this; }
  write(value) { return this._appendInstructionWithLength(5, value), this; }
  writeParameterValue(key) { return this._appendInstruction(6, key), this; }
  writeStatus(status) { return this._appendInstruction(7, status), this; }

  end(value) {
    this._appendInstructionWithLength(0, value);
    return new Uint8Array(this.instructions).buffer;
  }
}

/* What only the addon has is undefined on Bun, not absent: index.mjs has the same names everywhere, and import { H3App }
 * of a name that a module lacks is an error */
if (process.versions.bun) {
  for (const name of ['H3App', 'getString', 'setString', 'getInteger', 'setInteger', 'incInteger', 'getIntegerKeys', 'getStringKeys',
    'deleteString', 'deleteInteger', 'deleteStringCollection', 'deleteIntegerCollection', 'lock', 'unlock', 'setTimeout', 'clearTimeout',
    'arm', '_cfg', 'getHeadersObject', '_resp']) {
    module.exports[name] = undefined;
  }
}
