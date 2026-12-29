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

/* The socket of a connection to a server, TLS included. node:net and node:tls are loaded when the first one is opened.
 * `user` hears of it: opened(), data(bytes, view, length), drained(), refused() when nothing was reached, closed(), and
 * failed(error) when TLS did not come about */

const { invalidArgValue, withCode, received } = require('./errors.js');
const { SSL } = require('./options.js');

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

/* One read of any socket of this thread goes here, and is used up before the next one: an idle connection holds no
 * memory for what it may read. On Windows libuv hands the memory to the system before there is something to read */
const READ = 65536;
let shared = null, sharedView = null;
function readBuffer() {
  if (process.platform === 'win32') return Buffer.allocUnsafeSlow(READ);
  return shared ??= Buffer.allocUnsafeSlow(READ);
}

class Transport {
  constructor({ hostname, port, path, sslMode, tls }, user) {
    this.user = user;
    this.sslMode = sslMode;
    this.tls = tls;
    this.isOpen = false;
    this.isOver = false;
    this.isEncrypted = false;
    /* the socket has not taken yet what it was given last */
    this.isBlocked = false;
    this.onWritten = () => {
      if (this.isBlocked && this.socket.writableLength === 0) {
        this.isBlocked = false;
        if (!this.isOver) user.drained();
      }
    };
    /* made here, so that an option that node refuses fails before anything is dialed */
    this.tlsOptions = sslMode === SSL.disable ? null : tlsOptionsOf(tls, sslMode);
    const options = path ? { path } : { host: hostname, port, noDelay: true, keepAlive: true, keepAliveInitialDelay: 60000 };
    if (sslMode === SSL.disable) {
      const buffer = readBuffer();
      const view = buffer === shared ? sharedView ??= new DataView(shared.buffer) : new DataView(buffer.buffer);
      options.onread = {
        buffer,
        callback: length => {
          if (!this.isOver) user.data(buffer, view, length);
          return true;
        },
      };
    }
    const socket = this.socket = require('net').connect(options);
    const end = () => this.end();
    socket.on('error', end);
    socket.on('end', end);
    socket.on('close', end);
    socket.once('connect', () => {
      if (this.isOver) return;
      this.isOpen = true;
      if (sslMode === SSL.disable) return user.opened();
      /* answered by one byte, the only message without a length */
      socket.once('data', answer => this.startTLS(answer[0]));
      socket.write(SSL_REQUEST);
    });
  }

  end() {
    if (this.isOver) return;
    this.isOver = true;
    this.socket.destroy();
    if (this.isOpen) this.user.closed();
    else this.user.refused();
  }
  fail(error) {
    if (this.isOver) return;
    this.isOver = true;
    this.socket.destroy();
    this.user.failed(error);
  }

  listen(socket) {
    socket.on('data', chunk => {
      if (!this.isOver) this.user.data(chunk, new DataView(chunk.buffer, chunk.byteOffset, chunk.length), chunk.length);
    });
  }

  startTLS(answer) {
    if (this.isOver) return;
    const { socket, user, tls } = this;
    if (answer === 78 && this.sslMode === SSL.prefer) { /* N */
      this.listen(socket);
      return user.opened();
    }
    if (answer !== 83) return user.notEncrypted(answer === 78);
    /* What came in the clear behind the S is dropped: nothing the server says before TLS counts */
    socket.pause();
    const secure = require('tls').connect({ ...this.tlsOptions, socket });
    this.socket = secure;
    secure.on('error', error => {
      /* a peer that went away, as opposed to one that could not be agreed with */
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') this.end();
      else this.fail(error);
    });
    const end = () => this.end();
    secure.on('end', end);
    secure.on('close', end);
    secure.once('secureConnect', () => {
      if (this.isOver) return;
      const refusal = refusalOf(tls, secure);
      if (refusal !== undefined) return this.fail(refusal);
      if (this.isOver) return;
      this.isEncrypted = true;
      this.listen(secure);
      user.opened();
    });
  }

  /* Returns whether the socket took it all. `writer` is given back then, or let go of */
  write(writer) {
    const { socket } = this;
    socket.write(writer.bytes.subarray(0, writer.length), this.onWritten);
    if (socket.writableLength === 0) {
      writer.giveBack();
      return true;
    }
    this.isBlocked = true;
    return false;
  }

  /* Where a cancel request goes: to the peer itself, for its name can stand for another server by now */
  get peer() {
    const { remoteAddress, remotePort } = this.socket;
    return { hostname: remoteAddress, port: remotePort };
  }

  destroy() {
    this.isOver = true;
    this.socket.destroy();
  }
}

/* For the connections of one client. Reading the certificates takes longer than the handshake */
const madeOptions = new WeakMap();
function tlsOptionsOf(tls, sslMode) {
  let options = madeOptions.get(tls);
  if (options === undefined) madeOptions.set(tls, options = tlsOptions(tls, sslMode));
  return options;
}

/* The options of tls.connect(), out of `tls` as options.js leaves it. Whoever asks for verification gets the one of node:
 * the chain with the mode verify-ca, the name of the server as well with verify-full */
function tlsOptions(tls, sslMode) {
  const { serverName, servername, caFile, certFile, keyFile, checkServerIdentity, rejectUnauthorized, ...options } = tls;
  const read = file => require('fs').readFileSync(file);
  if (caFile) options.ca = read(caFile);
  if (certFile) options.cert = read(certFile);
  if (keyFile) options.key = read(keyFile);
  for (const name of ['socket', 'host', 'port', 'path', 'onread', 'lookup']) delete options[name];
  options.rejectUnauthorized = sslMode >= SSL.verifyCA && rejectUnauthorized !== false;
  if (serverName.includes('\0')) throw invalidArgValue('hostname', serverName, 'must not contain null bytes');
  /* an address is no name that TLS asks for */
  if (require('net').isIP(serverName)) options.host = serverName;
  else options.servername = serverName;
  /* refusalOf() asks the caller's own */
  if (checkServerIdentity || sslMode !== SSL.verifyFull) options.checkServerIdentity = () => undefined;
  options.secureContext = require('tls').createSecureContext(options);
  return options;
}

/* What `checkServerIdentity` of the options says against the certificate. As in Bun it is asked with every mode, but not
 * with `rejectUnauthorized: false` */
function refusalOf({ checkServerIdentity, serverName, rejectUnauthorized }, socket) {
  if (!checkServerIdentity || rejectUnauthorized === false) return undefined;
  let verdict;
  try {
    verdict = checkServerIdentity(serverName, socket.getPeerCertificate(true));
  } catch (error) {
    return error;
  }
  if (!verdict) return undefined;
  if ((typeof verdict === 'object' || typeof verdict === 'function') && !(verdict instanceof Promise)) return verdict;
  return withCode(new TypeError(`Expected undefined or an Error to be returned from the "tls.checkServerIdentity" function but got ${received(verdict)}.`), 'ERR_INVALID_RETURN_VALUE');
}

module.exports = { Transport };
