'use strict';

/* Loaded only when a Node HTTP channel or performance observer is active. */
const { ServerResponse, OutgoingMessage } = require('http');
const setSocket = Object.getOwnPropertyDescriptor(OutgoingMessage.prototype, 'socket')?.set;
const { channel } = require('diagnostics_channel');
const created = channel('http.server.response.created');
const started = channel('http.server.request.start');
const { responseFinish, setTiming, setAnnounced } = require('./http');
const detached = { value: null, writable: true, configurable: true };

/* The response of node:http that stands for one of the layer in its performance entry. Neither the response nor its request
 * gets a field or a listener for it: some with other fields make the code for all of them slower, for good */
const standIns = new WeakMap();
const timing = {
    /* As node:http ends a response. A Node that does it another way gives no entries */
    end(res) {
        const standIn = standIns.get(res);
        if (standIn === undefined) return;
        standIns.delete(res);
        standIn.statusCode = res.statusCode;
        standIn.statusMessage = res.statusMessage;
        try {
            standIn.getHeaders = standIn.isHeadOnly ? () => ({}) : () => res.getHeaders();
            ServerResponse.prototype._finish.call(standIn);
        } catch {}
    },
    /* node:http keeps what writeHead() is given only where a field was set before */
    headOnly(res) {
        const standIn = standIns.get(res);
        if (standIn !== undefined) standIn.isHeadOnly = true;
    },
};

/* Begins the entry of a request, and tells whether somebody observes */
function time(req, res, nodeResponse) {
    let isObserved = false;
    const standIn = nodeResponse(req.method, req.url, () => {
        isObserved = true;
        return req.headers;
    });
    if (standIn === null || setSocket === undefined) isObserved = false;
    setTiming(isObserved ? timing : null);
    if (isObserved) {
        /* any will do: _finish() asks whether there is one */
        setSocket.call(standIn, {});
        standIns.set(res, standIn);
    }
    return isObserved;
}

/* The responses that have the listener below */
const watched = new WeakSet();

/* What the listener of 'finish' of node:http does, which drops the socket too */
function finishOf(res, socket) {
    const { req } = res;
    const server = res._server._front;
    socket._getpeername();
    watched.add(res);
    return function onFinish() {
        if (responseFinish.hasSubscribers) responseFinish.publish({ request: req, response: res, socket, server });
        Object.defineProperty(res, 'socket', detached);
        Object.defineProperty(res, 'connection', detached);
    };
}

/* The first subscriber came after the request: node:http's listener is before those of the application */
function watchLate(res, socket) {
    if (!watched.has(res)) res.prependListener('finish', finishOf(res, socket));
}

function publish(server, req, res) {
    const { socket } = req;
    /* Node assigns the socket after both channels, before its own 'finish' listener. */
    const previous = setAnnounced(res);
    try {
        if (created.hasSubscribers) created.publish({ request: req, response: res });
        if (started.hasSubscribers) started.publish({ request: req, response: res, socket, server: server._front });
    } finally {
        setAnnounced(previous);
    }
    res.emit('socket', socket);
    res.on('finish', finishOf(res, socket));
}

/* The handler of a request returned: its response may have ended, or its connection was destroyed instead */
function end(res) {
    if (res._ended) timing.end(res);
}

module.exports = { publish, time, end, watchLate };
