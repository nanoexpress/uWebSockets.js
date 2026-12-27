/* depd: deprecate(message) for a namespace, written to stderr once per pair of deprecated site and
 * caller, or emitted as a "deprecation" event of process when that has listeners; .function() and
 * .property() wrap a function or a property. NO_DEPRECATION and TRACE_DEPRECATION (and the flags
 * --no-deprecation and --trace-deprecation) name the namespaces to silence or to trace.
 *
 * The sites come from V8's structured stack trace, so the frames have to be those of depd: the same
 * depth, and not strict, because below a strict frame no frame tells its receiver (getThis()), from
 * which a message is made. Only the wrapper of .function() is strict, as in depd. */

const { relative } = require('path');

const basePath = process.cwd();

function containsNamespace(str, namespace) {
    const lower = String(namespace).toLowerCase();
    for (const value of str.split(/[ ,]+/)) {
        if (value && (value === '*' || value.toLowerCase() === lower)) return true;
    }
    return false;
}

function isIgnored(namespace) {
    return process.noDeprecation ? true : containsNamespace(process.env.NO_DEPRECATION || '', namespace);
}

function isTraced(namespace) {
    return process.traceDeprecation ? true : containsNamespace(process.env.TRACE_DEPRECATION || '', namespace);
}

function prepareObjectStackTrace(holder, stack) {
    return stack;
}

/* the call sites of the stack, from the caller of getStack() on */
function getStack() {
    const limit = Error.stackTraceLimit;
    const prepare = Error.prepareStackTrace;
    const holder = {};
    Error.prepareStackTrace = prepareObjectStackTrace;
    Error.stackTraceLimit = Math.max(10, limit);
    Error.captureStackTrace(holder);
    const stack = holder.stack.slice(1);
    Error.prepareStackTrace = prepare;
    Error.stackTraceLimit = limit;
    return stack;
}

/* [file, line, column] with the call site and its function name */
function callSiteLocation(callSite) {
    let file = callSite.getFileName() || '<anonymous>';
    if (callSite.isEval()) file = callSite.getEvalOrigin() + ', ' + file;
    const site = [file, callSite.getLineNumber(), callSite.getColumnNumber()];
    site.callSite = callSite;
    site.name = callSite.getFunctionName();
    return site;
}

function formatLocation(site) {
    return relative(basePath, site[0]) + ':' + site[1] + ':' + site[2];
}

/* "Type.method", "function" or "<anonymous@file:line:column>" */
function defaultMessage(site) {
    const callSite = site.callSite;
    const funcName = site.name || '<anonymous@' + formatLocation(site) + '>';
    const context = callSite.getThis();
    let typeName = context && callSite.getTypeName();
    if (typeName === 'Object') typeName = undefined;
    if (typeName === 'Function') typeName = context.name || typeName;
    return typeName && callSite.getMethodName() ? typeName + '.' + funcName : funcName;
}

function formatPlain(msg, caller, stack) {
    let formatted = new Date().toUTCString() + ' ' + this._namespace + ' deprecated ' + msg;
    if (this._traced) {
        for (const callSite of stack) formatted += '\n    at ' + callSite.toString();
        return formatted;
    }
    return caller ? formatted + ' at ' + formatLocation(caller) : formatted;
}

function formatColor(msg, caller, stack) {
    let formatted = '\x1b[36;1m' + this._namespace + '\x1b[22;39m \x1b[33;1mdeprecated\x1b[22;39m \x1b[0m' + msg + '\x1b[39m';
    if (this._traced) {
        for (const callSite of stack) formatted += '\n    \x1b[36mat ' + callSite.toString() + '\x1b[39m';
        return formatted;
    }
    return caller ? formatted + ' \x1b[36m' + formatLocation(caller) + '\x1b[39m' : formatted;
}

function DeprecationError(namespace, message, stack) {
    const error = new Error();
    let stackString;
    return Object.defineProperties(error, {
        constructor: { value: DeprecationError },
        message: { configurable: true, enumerable: false, value: message, writable: true },
        name: { configurable: true, enumerable: false, value: 'DeprecationError', writable: true },
        namespace: { configurable: true, enumerable: false, value: namespace, writable: true },
        stack: {
            configurable: true,
            enumerable: false,
            get: function () {
                if (stackString === undefined) {
                    stackString = this.name + ': ' + this.namespace + (this.message ? ' deprecated ' + this.message : '');
                    for (const callSite of stack) stackString += '\n    at ' + callSite.toString();
                }
                return stackString;
            },
            set: function setter(value) {
                stackString = value;
            }
        }
    });
}

/* this is the deprecate function; site is given by the wrappers of .function() and .property() */
function log(message, site) {
    const haslisteners = process.listenerCount('deprecation') > 0;
    if (!haslisteners && this._ignored) return;

    const stack = getStack();
    let file = this._file;
    let index = 0;
    let depSite;
    let callSite;
    if (site) {
        depSite = site;
        callSite = callSiteLocation(stack[1]);
        callSite.name = depSite.name;
        file = callSite[0];
    } else {
        index = 2;
        depSite = callSite = callSiteLocation(stack[index]);
    }

    /* the caller: the first frame past the deprecated thing's file and the namespace's file */
    let caller;
    let seen = false;
    for (; index < stack.length; index++) {
        caller = callSiteLocation(stack[index]);
        const callFile = caller[0];
        if (callFile === file) {
            seen = true;
        } else if (callFile === this._file) {
            file = this._file;
        } else if (seen) {
            break;
        }
    }

    const key = caller ? depSite.join(':') + '__' + caller.join(':') : undefined;
    if (key !== undefined && key in this._warned) return;
    this._warned[key] = true;

    const msg = message || (callSite === depSite || !callSite.name ? defaultMessage(depSite) : defaultMessage(callSite));
    if (haslisteners) {
        process.emit('deprecation', DeprecationError(this._namespace, msg, stack.slice(index)));
        return;
    }
    const format = process.stderr.isTTY ? formatColor : formatPlain;
    process.stderr.write(format.call(this, msg, caller, stack.slice(index)) + '\n', 'utf8');
}

function wrapfunction(fn, message) {
    if (typeof fn !== 'function') throw new TypeError('argument fn must be a function');
    const site = callSiteLocation(getStack()[1]);
    site.name = fn.name;
    const deprecate = this;
    return Object.defineProperty(function () {
        'use strict';
        log.call(deprecate, message, site);
        return fn.apply(this, arguments);
    }, 'length', { value: fn.length });
}

function wrapproperty(obj, prop, message) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) throw new TypeError('argument obj must be object');
    const descriptor = Object.getOwnPropertyDescriptor(obj, prop);
    if (!descriptor) throw new TypeError('must call property on owner object');
    if (!descriptor.configurable) throw new TypeError('property must be configurable');
    const deprecate = this;
    const site = callSiteLocation(getStack()[1]);
    site.name = prop;

    /* a value becomes a getter, and a setter if it is writable */
    if ('value' in descriptor) {
        let value = descriptor.value;
        descriptor.get = function getter() {
            return value;
        };
        if (descriptor.writable) {
            descriptor.set = function setter(val) {
                return (value = val);
            };
        }
        delete descriptor.value;
        delete descriptor.writable;
    }
    const get = descriptor.get;
    const set = descriptor.set;
    if (typeof get === 'function') {
        descriptor.get = function getter() {
            log.call(deprecate, message, site);
            return get.apply(this, arguments);
        };
    }
    if (typeof set === 'function') {
        descriptor.set = function setter() {
            log.call(deprecate, message, site);
            return set.apply(this, arguments);
        };
    }
    Object.defineProperty(obj, prop, descriptor);
}

function depd(namespace) {
    if (!namespace) throw new TypeError('argument namespace is required');
    const site = callSiteLocation(getStack()[1]);
    function deprecate(message) {
        log.call(deprecate, message);
    }
    deprecate._file = site[0];
    deprecate._ignored = isIgnored(namespace);
    deprecate._namespace = namespace;
    deprecate._traced = isTraced(namespace);
    deprecate._warned = Object.create(null);
    deprecate.function = wrapfunction;
    deprecate.property = wrapproperty;
    return deprecate;
}

module.exports = depd;
