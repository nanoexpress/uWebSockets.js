'use strict';

/* The channel by which tools follow a request through an application, "express.router.request" of router 2, as its
 * README describes it: a message for each call of a middleware, of a handler of a route and of a router.param()
 * callback, published where it starts and ends, where the promise it returned is settled, and with its error. An error
 * is published once, for the call it came from, not for those it only passes through */

const { tracingChannel } = require('diagnostics_channel');

const { start, end, asyncStart, asyncEnd, error } = tracingChannel('express.router.request');

const tracing = {
    /* whether a tool listens, as of the last look(): the server looks for each request, and a router for one of
     * node:http. In a router for all of them it took the place of functions V8 inlines there: in two of three
     * processes a request cost about 300 instructions more */
    isOn: false,
    look() {
        tracing.isOn = start.hasSubscribers || end.hasSubscribers || asyncStart.hasSubscribers || asyncEnd.hasSubscribers || error.hasSubscribers;
        return tracing.isOn;
    },
    PATTERN: Symbol('pattern'),
    noteError,
    traceRequest,
    traceError,
    traceParam,
};

/* On a request that is traced, PATTERN: the pattern that its path matched last; and here the errors known, under the
 * name router 2 has for them, as a router of another copy of Express may be among those of the application */
const { PATTERN } = tracing;
const ERRORS = Symbol.for('router.tracing.publishedErrors');

/* next('route') and next('router') */
const isSignal = (err) => err === 'route' || err === 'router';

/* Notes an error, so that none of those it passes through is taken for its origin. False when it was known */
function noteError(req, err) {
    if (!err || isSignal(err)) return false;
    const known = (req[ERRORS] ??= new Set());
    if (known.has(err)) return false;
    known.add(err);
    return true;
}

/* the module that requires this one */
let Layer;

/* Calls a handler, with a next() that looks at what passes through */
function trace(message, next, call) {
    const { req, errorHandler, incomingError } = message;
    if (errorHandler) noteError(req, incomingError);
    const tracedNext = (err) => {
        /* an error handler that goes on without its error is done with it: when it comes again, it is a new one */
        if (errorHandler && err !== incomingError) req[ERRORS]?.delete(incomingError);
        if (noteError(req, err)) {
            message.error = err;
            error.publish(message);
        }
        next(err);
    };
    const failed = (err) => {
        tracedNext(err);
        if (!isSignal(err)) message.error ??= err;
    };
    start.runStores(message, () => {
        let returned;
        let isPromise;
        try {
            returned = call(tracedNext);
            /* (a getter of then may throw) */
            isPromise = (Layer ??= require('./router-layer')).isPromise(returned);
        } catch (err) {
            failed(err);
            if (isSignal(err)) message.result = undefined;
            end.publish(message);
            return;
        }
        if (isPromise) {
            traceSettled(message, returned, failed);
        } else {
            message.result = returned;
            end.publish(message);
        }
    });
}

/* The end of a call that returned a promise, and the first outcome of that */
function traceSettled(message, promise, failed) {
    /* at "end" an error or a result says that nothing follows: one that next() was given already is not there then */
    const { error: given } = message;
    delete message.error;
    end.publish(message);
    if (given !== undefined) message.error = given;
    let isSettled = false;
    const settled = () => {
        isSettled = true;
        asyncStart.runStores(message, () => asyncEnd.publish(message));
    };
    const rejected = (err) => {
        failed(err);
        if (!isSettled) settled();
    };
    try {
        promise.then((value) => {
            if (isSettled) return;
            message.result = value;
            settled();
        }, (err) => rejected(err || new Error('Rejected promise')));
    } catch (err) {
        rejected(err);
    }
}

/* What Layer.handleRequest() and handleError() and the router do with a handler, traced */

function traceRequest(layer, handler, req, res, next) {
    trace({ req, res, layer, handler, route: req[PATTERN] }, next, (tracedNext) => handler(req, res, tracedNext));
}

function traceError(layer, handler, incomingError, req, res, next) {
    trace({ req, res, incomingError, layer, handler, route: req[PATTERN], errorHandler: true }, next,
        (tracedNext) => handler(incomingError, req, res, tracedNext));
}

function traceParam(layer, handler, req, res, next, value, param) {
    trace({ req, res, layer, handler, route: req[PATTERN], param }, next, (tracedNext) => handler(req, res, tracedNext, value, param));
}

module.exports = tracing;
