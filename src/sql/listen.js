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

/* listen(): one connection of its own for all the channels of a client, dialed again when it is lost, which then listens
 * to all of them again. Until that has worked notifications are missed: `onlisten` says when to look for oneself */

const { Request, FLAG } = require('./query.js');
const { Dialer, connectionClosed } = require('./pool.js');
const { invoke } = require('./connection.js');

const MIN_DELAY = 250, MAX_DELAY = 32000;

const quoted = channel => `"${channel.replaceAll('"', '""')}"`;

class Session extends Dialer {
  constructor(listener) {
    const { pool } = listener;
    super({ ...pool.settings, idleTimeout: 0, maxLifetime: 0 }, pool.isPrepared === true);
    this.listener = listener;
    this.ready = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  opened() {
    const { listener, connection } = this;
    const { pool } = listener;
    if (pool.isClosed || listener.session !== this) {
      connection.close();
      return this.reject(connectionClosed());
    }
    connection.onNotification = (channel, payload) => listener.onNotification(channel, payload);
    connection.keep();
    this.resolve();
    listener.onOpen();
    pool.tell(pool.settings.onconnect, null);
  }
  ended(error) {
    this.reject(error);
    this.listener.onLost(this);
    const { pool } = this.listener;
    if (this.isOpen) pool.tell(pool.settings.onclose, error);
  }
  destroy() {
    if (this.connection !== null) return this.connection.close();
    this.isOver = true;
    this.reject(connectionClosed());
  }

  run(text) {
    return new Promise((resolve, reject) => {
      const request = new Request(text, [], FLAG.simple, null, null, resolve, reject);
      request.text = text;
      request.isSimple = true;
      try {
        if (!this.isOpen || this.isOver) throw connectionClosed();
        this.connection.run(request);
      } catch (error) {
        request.fail(error);
      }
    });
  }
}

/* What one call of listen() made */
class ListenSubscription {
  #listener;
  #onnotify;
  #onlisten;
  constructor(listener, channel, onnotify, onlisten) {
    this.channel = channel;
    this.#listener = listener;
    this.#onnotify = onnotify;
    this.#onlisten = onlisten;
  }
  /* For Listener: calls it, unless unlisten() was called */
  static notify(subscription, payload) {
    if (subscription.#listener !== null) invoke(subscription.#onnotify, payload);
  }
  static listens(subscription) {
    if (subscription.#onlisten !== undefined) invoke(subscription.#onlisten);
  }

  async unlisten() {
    const listener = this.#listener;
    this.#listener = null;
    await listener?.remove(this);
  }
  [Symbol.asyncDispose]() {
    return this.unlisten();
  }
}

class Channel {
  constructor() {
    /* all that a notification is for, and those whose listen() is through, which hear of every new LISTEN. Sets are copied
     * before they are gone through: a callback can change them */
    this.subscriptions = new Set();
    this.settled = new Set();
    /* the LISTEN on the session that there is, null when there is none */
    this.ready = null;
  }
}

class Listener {
  constructor(pool) {
    this.pool = pool;
    this.channels = new Map();
    this.session = null;
    this.timer = null;
    this.delay = MIN_DELAY;
  }

  async listen(name, onnotify, onlisten) {
    let channel = this.channels.get(name);
    if (channel === undefined) this.channels.set(name, channel = new Channel());
    const subscription = new ListenSubscription(this, name, onnotify, onlisten);
    channel.subscriptions.add(subscription);
    try {
      await (channel.ready ??= this.subscribe(name, channel));
    } catch (error) {
      if (channel.subscriptions.delete(subscription) && this.channels.get(name) === channel) {
        if (channel.subscriptions.size === 0) {
          this.channels.delete(name);
          this.closeIfIdle();
        } else {
          /* the others on the channel have lost the LISTEN as well */
          this.tryLater();
        }
      }
      throw error;
    }
    /* close() came meanwhile */
    if (this.channels.get(name) !== channel) throw connectionClosed();
    channel.settled.add(subscription);
    ListenSubscription.listens(subscription);
    return subscription;
  }

  async remove(subscription) {
    const name = subscription.channel;
    const channel = this.channels.get(name);
    if (channel === undefined || !channel.subscriptions.delete(subscription)) return;
    channel.settled.delete(subscription);
    if (channel.subscriptions.size > 0) return;
    this.channels.delete(name);
    if (this.channels.size === 0) return this.closeIfIdle();
    /* a connection that is lost listens to nothing any more */
    if (this.session?.isOpen) await this.session.run(`UNLISTEN ${quoted(name)}`).catch(() => {});
  }

  async subscribe(name, channel) {
    try {
      if (this.session === null) {
        this.session = new Session(this);
        this.session.dial();
      }
      const { session } = this;
      await session.ready;
      if (this.channels.get(name) !== channel) return this.closeIfIdle();
      await session.run(`LISTEN ${quoted(name)}`);
      if (this.channels.get(name) !== channel) return;
      for (const subscription of [...channel.settled]) ListenSubscription.listens(subscription);
    } catch (error) {
      channel.ready = null;
      throw error;
    }
  }

  onNotification(name, payload) {
    const channel = this.channels.get(name);
    if (channel === undefined) return;
    for (const subscription of [...channel.subscriptions]) ListenSubscription.notify(subscription, payload);
  }
  onOpen() {
    this.delay = MIN_DELAY;
    clearTimeout(this.timer);
    this.timer = null;
    this.subscribeAll();
  }
  onLost(session) {
    if (this.session !== session) return;
    this.session = null;
    if (!session.isOpen) return;
    for (const channel of this.channels.values()) channel.ready = null;
    this.tryLater();
  }

  /* LISTEN for every channel without one. Those that fail are tried again */
  subscribeAll() {
    const tries = [];
    for (const [name, channel] of this.channels) {
      if (channel.ready !== null) continue;
      channel.ready = this.subscribe(name, channel);
      tries.push(channel.ready.then(() => true, error => {
        if (this.channels.get(name) === channel) {
          console.warn(`uWebSockets.js: LISTEN ${quoted(name)} failed, retrying: ${error?.message ?? error}`);
        }
        return false;
      }));
    }
    Promise.all(tries).then(results => {
      if (results.includes(false)) this.tryLater();
      else this.delay = MIN_DELAY;
    });
  }
  /* The timer keeps the process alive, as the connection does */
  tryLater() {
    if (this.timer !== null || this.pool.isClosed || this.channels.size === 0) return;
    const delay = this.delay * (0.75 + Math.random() * 0.5);
    this.delay = Math.min(this.delay * 2, MAX_DELAY);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.subscribeAll();
    }, delay);
  }

  /* A login under way is left alone: the subscribe() that waits for it comes here again */
  closeIfIdle() {
    if (this.channels.size === 0 && (this.session === null || this.session.isOpen)) this.close();
  }
  close() {
    clearTimeout(this.timer);
    this.timer = null;
    this.delay = MIN_DELAY;
    this.channels.clear();
    const { session } = this;
    this.session = null;
    session?.destroy();
  }
}

module.exports = { Listener };
