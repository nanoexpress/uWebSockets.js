/* on-finished: onFinished(msg, listener) calls listener(error, msg) once a request or response is done,
 * in the async context of the call: on the first "end" or "finish" of the message or "error" or "close"
 * of its socket, or in setImmediate() if it is done already (or is neither). isFinished(msg) tells
 * which (undefined for neither). The listeners of a message are queued on a function at
 * msg.__onFinished, as on-finished does, so that both can listen on the same message. */
const { AsyncResource } = require('async_hooks');

/* taken at load, as on-finished does: fake timers installed later do not apply */
const defer = setImmediate;

/* ee-first for one emitter: the first of the events removes the listeners of all and calls
 * done(error), with the argument of an "error" event, else null; returns the removal */
const first = (emitter, a, b, done) => {
    const listen = (event) => {
        const onevent = (arg) => {
            cancel();
            done(event === 'error' ? arg : null);
        };
        emitter.on(event, onevent);
        return onevent;
    };
    const one = listen(a);
    const two = listen(b);
    const cancel = () => {
        emitter.removeListener(a, one);
        emitter.removeListener(b, two);
    };
    return cancel;
};

function isFinished(msg) {
    const socket = msg.socket;
    const finished = typeof msg.writableEnded === 'boolean' ? msg.writableEnded : msg.finished;
    if (typeof finished === 'boolean') return Boolean(finished || (socket && !socket.writable));
    if (typeof msg.complete === 'boolean') return Boolean(msg.upgrade || !socket || !socket.readable || (msg.complete && !msg.readable));
    return undefined;
}

function attachFinishedListener(msg, callback) {
    let finished = false;
    const onFinish = (error) => {
        cancelMessage();
        cancelSocket();
        finished = true;
        callback(error);
    };
    const cancelMessage = first(msg, 'end', 'finish', onFinish);
    /* the message's until a socket is listened to, as in on-finished */
    let cancelSocket = cancelMessage;
    const onSocket = (socket) => {
        msg.removeListener('socket', onSocket);
        if (finished || cancelSocket !== cancelMessage) return;
        cancelSocket = first(socket, 'error', 'close', onFinish);
    };
    if (msg.socket) {
        onSocket(msg.socket);
        return;
    }
    msg.on('socket', onSocket);
    /* as on-finished does for Node.js 0.8, whose assignSocket() emitted no "socket" */
    const assignSocket = msg.socket === undefined && msg.assignSocket;
    if (typeof assignSocket === 'function') {
        /* through a variable, which keeps V8 from making it in the old generation: see Walk in ../router.js */
        const withEvent = function _assignSocket(socket) {
            assignSocket.call(this, socket);
            onSocket(socket);
        };
        msg.assignSocket = withEvent;
    }
}

function createListener(msg) {
    function listener(error) {
        if (msg.__onFinished === listener) msg.__onFinished = null;
        if (!listener.queue) return;
        const queue = listener.queue;
        listener.queue = null;
        for (let i = 0; i < queue.length; i++) queue[i](error, msg);
    }
    listener.queue = [];
    return listener;
}

function onFinished(msg, listener) {
    if (isFinished(msg) !== false) {
        defer(listener, null, msg);
        return msg;
    }
    const resource = new AsyncResource(listener.name || 'bound-anonymous-fn');
    const bound = resource.runInAsyncScope.bind(resource, listener, null);
    let attached = msg.__onFinished;
    if (!attached || !attached.queue) {
        attached = msg.__onFinished = createListener(msg);
        attachFinishedListener(msg, attached);
    }
    attached.queue.push(bound);
    return msg;
}

module.exports = onFinished;
module.exports.isFinished = isFinished;
