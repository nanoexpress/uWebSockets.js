'use strict';

/* http-errors@2.0.1 with toidentifier@1.0.1: errors with an HTTP status, and a constructor for each 4xx
 * and 5xx status (createError.NotFound, createError[404], ...) */

const { inherits } = require('util');
const deprecate = require('./depd')('http-errors');
const statuses = require('./statuses');

/* "I'm a Teapot" -> "ImATeapot" */
const toIdentifier = (str) => str.split(' ').map((token) => token.slice(0, 1).toUpperCase() + token.slice(1)).join('').replace(/[^ _0-9a-z]/gi, '');

/* 404 -> 400 */
const codeClass = (status) => Number(String(status).charAt(0) + '00');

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
    if (typeof status === 'number' && (status < 400 || status >= 600)) deprecate('non-error status code; use only 4xx or 5xx status codes');
    if (typeof status !== 'number' || (!statuses.message[status] && (status < 400 || status >= 600))) status = 500;

    const CodeError = createError[status] || createError[codeClass(status)];
    if (!err) {
        err = CodeError ? new CodeError(msg) : new Error(msg || statuses.message[status]);
        Error.captureStackTrace(err, createError);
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
    function CodeError(message) {
        const msg = message != null ? message : statuses.message[code];
        const err = new Error(msg);
        Error.captureStackTrace(err, CodeError);
        Object.setPrototypeOf(err, CodeError.prototype);
        Object.defineProperty(err, 'message', { enumerable: true, configurable: true, value: msg, writable: true });
        Object.defineProperty(err, 'name', { enumerable: false, configurable: true, value: className, writable: true });
        return err;
    }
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
