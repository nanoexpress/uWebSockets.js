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

/* The streams of query.readable() and query.writable(), for COPY ... TO STDOUT and COPY ... FROM STDIN. Each is the
 * `copy` of its request, which connection.js tells of the server's answers: opened(), chunk(bytes) and drained() */

const { postgresError, invalidArgType } = require('./errors.js');
const { isBytes, bytesOf } = require('./encode.js');

const { then } = Promise.prototype;
const noop = () => {};

const notACopy = (method, direction) => postgresError('COPY_NOT_SUPPORTED', `${method} needs a COPY ... ${direction} statement`);

class CopyOut {
  constructor(query, request) {
    this.query = query;
    this.request = request;
    this.isIn = false;
    this.isOpen = false;
    this.wasOpened = false;
    this.controller = null;
  }

  start(controller) {
    this.controller = controller;
    then.call(this.query, () => {
      if (this.controller === null) return;
      if (this.wasOpened) controller.close();
      else controller.error(notACopy('readable()', 'TO STDOUT'));
    }, error => {
      if (this.controller === null) return;
      this.controller = null;
      controller.error(error);
    });
    this.request.start();
  }
  pull() {
    this.request.connection?.pause(false);
  }
  cancel() {
    this.controller = null;
    this.query.cancel();
  }

  opened() {
    this.wasOpened = true;
  }
  /* False when the stream has enough: the socket is paused until pull() */
  chunk(bytes) {
    if (this.controller === null) return true;
    this.controller.enqueue(bytes);
    return this.controller.desiredSize > 0;
  }
  drained() {}

  /* The query is cancelled, or what it was made on is over */
  abandon(why) {
    this.request.fail(postgresError('QUERY_CANCELLED', `COPY to stdout failed: ${why}`));
    this.query.cancel();
  }
}

class CopyIn {
  constructor(query, request) {
    this.query = query;
    this.request = request;
    this.isIn = true;
    this.isOpen = false;
    this.controller = null;
    /* of start() until the server asks for the data, then of a write() that the socket has no room for */
    this.waiting = null;
    /* what the server is told once the stream has failed */
    this.failure = null;
  }

  wait() {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }
  go(error) {
    const { waiting } = this;
    if (waiting === null) return false;
    this.waiting = null;
    if (error === undefined) waiting.resolve();
    else waiting.reject(error);
    return true;
  }

  start(controller) {
    this.controller = controller;
    then.call(this.query, () => this.go(notACopy('writable()', 'FROM STDIN')), error => {
      if (!this.go(error)) controller.error(error);
    });
    const waiting = this.wait();
    this.request.start();
    return waiting;
  }
  write(chunk) {
    let hasRoom;
    try {
      let bytes;
      if (isBytes(chunk) || chunk instanceof Int32Array) bytes = bytesOf(chunk);
      else if (typeof chunk === 'string') bytes = Buffer.from(chunk);
      else throw invalidArgType('chunk', 'one of type string, TypedArray, DataView, or ArrayBuffer', chunk);
      hasRoom = !this.isOpen || this.request.connection.copyData(bytes);
    } catch (error) {
      /* the stream calls nothing more, and the server would wait for ever */
      this.abort(error);
      throw error;
    }
    return hasRoom ? undefined : this.wait();
  }
  /* Over when the query is: the rows are in when the server has said so */
  close() {
    if (this.isOpen) {
      this.isOpen = false;
      this.request.connection.endCopy();
    }
    return this.query;
  }
  abort(reason) {
    let why = 'aborted';
    try {
      if (reason !== undefined) why = String(reason);
    } catch { /* a toString() that throws */ }
    this.abandon(why);
    return then.call(this.query, noop, noop);
  }

  opened() {
    if (this.failure !== null) this.abandon(this.failure);
    else this.go();
  }
  chunk() {
    return true;
  }
  drained() {
    this.go();
  }

  /* Tells the server now, or when it asks for the data */
  abandon(why) {
    this.failure ??= why;
    if (!this.isOpen) return;
    this.isOpen = false;
    this.request.connection.endCopy(why);
  }
}

function streamOf(query, request, isWritable) {
  const copy = request.copy = isWritable ? new CopyIn(query, request) : new CopyOut(query, request);
  return isWritable ? new WritableStream(copy) : new ReadableStream(copy, new ByteLengthQueuingStrategy({ highWaterMark: 65536 }));
}

module.exports = { streamOf };
