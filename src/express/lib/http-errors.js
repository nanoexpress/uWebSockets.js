'use strict';

/* http-errors@2.0.1 with toidentifier@1.0.1: errors with an HTTP status, and a constructor for each 4xx
 * and 5xx status (createError.NotFound, createError[404], ...) */

const statuses = require('./statuses');

/* depd, loaded by the first deprecation */
let deprecate;

/* util.inherits(): under Bun it takes 0.5 ms to load util, which nothing else here needs */
const inherits = (constructor, parent) => {
    Object.defineProperty(constructor, 'super_', { value: parent, writable: true, configurable: true });
    Object.setPrototypeOf(constructor.prototype, parent.prototype);
};

/* "I'm a Teapot" -> "ImATeapot" */
const toIdentifier = (str) => str.split(' ').map((token) => token.slice(0, 1).toUpperCase() + token.slice(1)).join('').replace(/[^ _0-9a-z]/gi, '');

/* 404 -> 400 */
const codeClass = (status) => Number(String(status).charAt(0) + '00');

/* How often the frames of the stack are collected for one error.
 *
 * http-errors makes an Error, which collects them, and has Error.captureStackTrace() collect them again: in the
 * constructor of the class, and once more in createError(). Each collection takes a few microseconds, the three are
 * most of what the error costs, and an object whose stack was replaced V8 keeps as a dictionary. But V8 leaves out
 * the frames down to the function that Error is given as new.target: under V8 the Error is made so, they are
 * collected once, and they are the same frames. JavaScriptCore has no such rule: under Bun it is as in http-errors */
const isV8 = process.versions.bun === undefined && process.versions.v8 !== undefined;

/* Under V8, for each constructor of this file: (from, message) => its error, the stack from the caller of `from` */
const makers = new Map();

/* Arguments in any order: a status (first only), a message, an Error to extend, an object of properties */
function createError() {
    let err;
    let msg;
    let status = 500;
    let props = {};
    for (let i = 0; i < arguments.length; i++) {
        const arg = arguments[i];
        const type = typeof arg;
        if (type === 'object' && arg instanceof Error) {
            err = arg;
            status = err.status || err.statusCode || status;
        } else if (type === 'number' && i === 0) {
            status = arg;
        } else if (type === 'string') {
            msg = arg;
        } else if (type === 'object') {
            props = arg;
        } else {
            throw new TypeError('argument #' + (i + 1) + ' unsupported type ' + type);
        }
    }
    if (typeof status === 'number' && (status < 400 || status >= 600)) (deprecate ??= require('./depd')('http-errors'))('non-error status code; use only 4xx or 5xx status codes');
    if (typeof status !== 'number' || (!statuses.message[status] && (status < 400 || status >= 600))) status = 500;

    const CodeError = createError[status] || createError[codeClass(status)];
    if (!err) {
        const make = makers.get(CodeError);
        if (make !== undefined) {
            err = make(createError, msg);
        } else if (isV8 && !CodeError) {
            err = Object.setPrototypeOf(Reflect.construct(Error, [msg || statuses.message[status]], createError), Error.prototype);
        } else {
            /* JavaScriptCore, and a constructor that somebody put there */
            err = CodeError ? new CodeError(msg) : new Error(msg || statuses.message[status]);
            Error.captureStackTrace(err, createError);
        }
    }
    if (!CodeError || !(err instanceof CodeError) || err.status !== status) {
        err.expose = status < 500;
        err.status = err.statusCode = status;
    }
    for (const key in props) {
        if (key !== 'status' && key !== 'statusCode') err[key] = props[key];
    }
    return err;
}

function HttpError() {
    throw new TypeError('cannot construct abstract class');
}
inherits(HttpError, Error);

/* an HttpError, or an Error that carries the same properties */
function isHttpError(val) {
    if (!val || typeof val !== 'object') return false;
    if (val instanceof HttpError) return true;
    return val instanceof Error && typeof val.expose === 'boolean' && typeof val.statusCode === 'number' && val.status === val.statusCode;
}

/* An Error whose prototype is CodeError.prototype, so that it stays a real Error ([[Class]], stack) */
function createConstructor(name, code, expose) {
    const className = name.slice(-5) === 'Error' ? name : name + 'Error';
    /* what an Error becomes: one of this class, with the message as it was given */
    const dress = (err, msg) => {
        Object.setPrototypeOf(err, CodeError.prototype);
        Object.defineProperty(err, 'message', { enumerable: true, configurable: true, value: msg, writable: true });
        Object.defineProperty(err, 'name', { enumerable: false, configurable: true, value: className, writable: true });
        return err;
    };
    /* Under V8: the error, its stack from the caller of `from`, a function that is being called. A string is the
     * message as it is, and dress() defines it, after the stack either way: Error need not make a property that is
     * replaced. Anything else Error turns into a string, which may call into the program, or throw */
    const make = (from, message) => {
        const msg = message != null ? message : statuses.message[code];
        return dress(Reflect.construct(Error, [typeof msg === 'string' ? undefined : msg], from), msg);
    };
    function CodeError(message) {
        if (isV8) return make(CodeError, message);
        const msg = message != null ? message : statuses.message[code];
        const err = new Error(msg);
        Error.captureStackTrace(err, CodeError);
        return dress(err, msg);
    }
    if (isV8) makers.set(CodeError, make);
    inherits(CodeError, HttpError);
    Object.defineProperty(CodeError, 'name', { value: className });
    CodeError.prototype.status = code;
    CodeError.prototype.statusCode = code;
    CodeError.prototype.expose = expose;
    return CodeError;
}

module.exports = createError;
createError.HttpError = HttpError;
createError.isHttpError = isHttpError;
for (const code of statuses.codes) {
    const kind = codeClass(code);
    if (kind !== 400 && kind !== 500) continue;
    const name = toIdentifier(statuses.message[code]);
    const CodeError = createConstructor(name, code, kind === 400);
    createError[code] = CodeError;
    createError[name] = CodeError;
}
