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

/* Passwords: the answers to the server's requests for one. SCRAM-SHA-256 is RFC 5802 and 7677, its channel binding
 * RFC 5929 (tls-server-end-point) */

const crypto = require('crypto');
const { postgresError } = require('./errors.js');

function md5(password, user, salt) {
  const hash = data => crypto.createHash('md5').update(data);
  return 'md5' + hash(hash(password + user).digest('hex')).update(salt).digest('hex');
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/* The hash of the server's certificate that a channel is bound to: the one of its signature, but SHA-256 for MD5 and
 * SHA-1. Undefined for a signature whose name says no hash (Ed25519, RSA-PSS) */
const SIGNATURE_HASHES = {
  __proto__: null,
  '2a864886f70d010104': 'sha256', '2a864886f70d010105': 'sha256', '2a8648ce3d0401': 'sha256', /* MD5 and SHA-1 */
  '2a864886f70d01010e': 'sha224', '2a864886f70d01010b': 'sha256', '2a864886f70d01010c': 'sha384', '2a864886f70d01010d': 'sha512',
  '2a8648ce3d040301': 'sha224', '2a8648ce3d040302': 'sha256', '2a8648ce3d040303': 'sha384', '2a8648ce3d040304': 'sha512',
};
function certificateHash(der) {
  /* Certificate ::= SEQUENCE { tbsCertificate SEQUENCE, signatureAlgorithm SEQUENCE { algorithm OBJECT IDENTIFIER */
  const contents = at => {
    const length = der[at + 1];
    if (length < 128) return [at + 2, at + 2 + length];
    const size = length & 127;
    return [at + 2 + size, at + 2 + size + der.readUIntBE(at + 2, size)];
  };
  const [certificate] = contents(0);
  const [, signatureAlgorithm] = contents(certificate);
  const [oid] = contents(signatureAlgorithm);
  const [start, end] = contents(oid);
  const name = SIGNATURE_HASHES[der.toString('hex', start, end)];
  return name && crypto.createHash(name).update(der).digest();
}

function refused(message) {
  return postgresError('CHANNEL_BINDING_REQUIRED', message);
}

/* Concurrent logins can share the derivation, but each needs its own nonce, proof and signature.
 * Only cache a password the pool already keeps, never the result of a password callback. */
const derivations = new WeakMap();
function derive(pool, password, salt, salt64, iterations, done) {
  if (!pool || pool.isClosed || pool.settings.password !== password) {
    return crypto.pbkdf2(password, salt, iterations, 32, 'sha256', done);
  }
  const { username } = pool.settings;
  const key = pool.scramCache ??= {};
  const previous = derivations.get(key);
  if (previous && previous.username === username && previous.password === password
    && previous.iterations === iterations && previous.salt64 === salt64) {
    if (previous.waiting) previous.waiting.push(done);
    else queueMicrotask(() => done(null, previous.salted));
    return;
  }
  const entry = { username, password, salt64, iterations, waiting: [done], salted: null };
  crypto.pbkdf2(password, salt, iterations, 32, 'sha256', (error, salted) => {
    if (error && derivations.get(key) === entry) derivations.delete(key);
    const { waiting } = entry;
    entry.waiting = null;
    entry.salted = salted;
    for (const callback of waiting) callback(error, salted);
  });
  derivations.set(key, entry);
}

/* One exchange. Every step throws what the connection is to fail with. `binding` is disable, prefer or require */
class Scram {
  constructor(mechanisms, binding, transport) {
    const { socket, isEncrypted } = transport;
    const plain = mechanisms.includes('SCRAM-SHA-256'), plus = mechanisms.includes('SCRAM-SHA-256-PLUS');
    this.pool = transport.user.user.pool;
    this.nonce = crypto.randomBytes(18).toString('base64');
    this.isBound = false;
    /* "n": the client binds no channel. "y": it would, and the server has not offered it */
    this.header = Buffer.from(isEncrypted && binding === 'prefer' ? 'y,,' : 'n,,');
    this.signature = null;
    if (!isEncrypted) {
      if (binding === 'require') throw refused('channel binding required, but SSL not in use');
      if (plus && transport.sslMode !== 0 && binding !== 'disable') {
        throw postgresError('CHANNEL_BINDING_FAILED', 'server offered SCRAM-SHA-256-PLUS authentication over a non-SSL connection. channelBinding: "disable" connects without channel binding');
      }
    } else if (plus && binding !== 'disable') {
      const hash = certificateHash(socket.getPeerCertificate().raw);
      if (!hash) {
        throw postgresError('CHANNEL_BINDING_FAILED', 'could not get the hash of the server\'s certificate for channel binding: its signature algorithm names no digest. channelBinding: "disable" connects without channel binding');
      }
      this.isBound = true;
      this.header = Buffer.concat([Buffer.from('p=tls-server-end-point,,'), hash]);
      this.headerLength = this.header.length - hash.length;
      return;
    } else if (binding === 'require') {
      throw refused('channel binding is required, but server did not offer an authentication method that supports channel binding');
    }
    if (!plain) throw postgresError('SASL_NO_KNOWN_MECHANISM', 'none of the server\'s SASL authentication mechanisms are supported');
    this.headerLength = this.header.length;
  }

  get mechanism() {
    return this.isBound ? 'SCRAM-SHA-256-PLUS' : 'SCRAM-SHA-256';
  }
  get first() {
    return `${this.header.toString('latin1', 0, this.headerLength)}n=*,r=${this.nonce}`;
  }

  /* `challenge` is r=<nonce>,s=<salt>,i=<iterations>. `done(error, message)` comes later: the iterations are run on
   * another thread */
  answer(challenge, password, done) {
    const invalid = (code = 'INVALID_MESSAGE') => postgresError(code, 'Failed to read data');
    let nonce, salt64, rounds;
    for (const part of challenge.split(',')) {
      if (part.startsWith('m=')) throw invalid(); /* a mandatory extension, and none is known */
      if (part.length <= 2) continue;
      if (part[0] === 'r') nonce = part.slice(2);
      else if (part[0] === 's') salt64 = part.slice(2);
      else if (part[0] === 'i') rounds = part.slice(2);
    }
    if (nonce === undefined || salt64 === undefined || !/^\d+$/.test(rounds)) throw invalid();
    if (!nonce.startsWith(this.nonce)) throw invalid();
    const iterations = Number(rounds);
    /* RFC 7677 asks for 4096. The other bound keeps a server from making the client count for ever */
    if (iterations > 0xffffffff) throw invalid();
    if (iterations < 4096 || iterations > 10000000) {
      throw postgresError('SASL_ITERATION_COUNT_OUT_OF_RANGE', `SCRAM-SHA-256 iteration count ${iterations} is out of range: it must be between 4096 and 10000000`);
    }
    if (salt64.length > 2048) throw invalid();
    const salt = Buffer.from(salt64, 'base64');
    /* Keep the canonical string instead of pinning the slab that contains the decoded salt. */
    const canonical = salt.toString('base64');
    if (canonical.replace(/=+$/, '') !== salt64.replace(/=+$/, '')) throw invalid('SASL_SIGNATURE_INVALID_BASE64');
    if (salt.length === 0 || salt.length > 1024) throw invalid();

    derive(this.pool, password, salt, canonical, iterations, (error, salted) => {
      if (error) return done(error);
      const last = `c=${this.header.toString('base64')},r=${nonce}`;
      const text = `n=*,r=${this.nonce},${challenge},${last}`;
      const clientKey = hmac(salted, 'Client Key');
      const proof = hmac(crypto.createHash('sha256').update(clientKey).digest(), text);
      for (let i = 0; i < proof.length; i++) proof[i] ^= clientKey[i];
      this.signature = Buffer.from(hmac(hmac(salted, 'Server Key'), text).toString('base64'));
      done(null, `${last},p=${proof.toString('base64')}`);
    });
  }

  /* `final` is v=<signature>: the server knows the password too */
  verify(final) {
    if (this.signature === null) throw postgresError('UNEXPECTED_MESSAGE', 'Failed to read data');
    const signature = final.subarray(2);
    if (signature.length !== this.signature.length || !crypto.timingSafeEqual(signature, this.signature)) {
      throw postgresError('SASL_SIGNATURE_MISMATCH', 'The server did not return the correct signature');
    }
  }
}

/* RFC 4013, as far as it changes a password that people type. The server made its verifier from the prepared password, or
 * from the password as it is where it could not prepare it (pool.js tries both) */
function saslprep(password) {
  return password
    .replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000]/g, ' ')
    .replace(/\u034f|\u200d|[\ufe00-\ufe0f]|[\u00ad\u1806\u180b-\u180d\u200c\u2060\ufeff]/g, '')
    .normalize('NFKC');
}

module.exports = { md5, Scram, saslprep };
