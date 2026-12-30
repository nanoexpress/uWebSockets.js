/* express.validate({ body: schema }, options): a middleware that lets a request pass when a JSON Schema, as
 * json.compile() takes it with its options, takes its body, and else calls next() with an error, as the body parsers do:
 * status 400, type "entity.validate.failed", and the errors of the validator.
 *
 * express.json() comes first, for all routes or for one. Once an application has made a middleware of this kind, the
 * addon keeps the bodies it makes the value of, with their structure, and the schema is checked against that: the text
 * is read once. That holds as long as nobody could have changed the value: once something has read or set req.body, it
 * is the value itself that is validated, as the handler gets it, in JavaScript. So req.body is an accessor then, on the
 * prototype of the requests; without such a middleware it is the plain property it is in Express. */
'use strict';

const createError = require('./http-errors');
const { internal } = require('../../json.js');
const { bodies } = require('./body-parser');

/* Of the body of a request: its value, the number it is kept under in the addon, 0 once it was read and for one that came
 * another way than from there, and the length of its text if that is known. On the request itself: on Node 22 an object
 * for the three was soon allocated among the old ones, where each kept its value alive after the request, until the next
 * full collection */
const VALUE = Symbol('body'), NUMBER = Symbol('number'), LENGTH = Symbol('length');

function keepBodies() {
    Object.defineProperty(require('../request'), 'body', {
        configurable: true,
        enumerable: true,
        get() {
            if (this[NUMBER]) {
                internal.spare.push(this[NUMBER]);
                this[NUMBER] = 0;
            }
            return this[VALUE];
        },
        set(value) {
            this[VALUE] = value;
            this[NUMBER] = 0;
            this[LENGTH] = undefined;
        },
    });
    /* req.body was set just now: where that did not come here, the request is one of node:http that a parser was called
     * with, or has a property of its own */
    bodies.keep = (req, value, number, length) => {
        if (req[VALUE] !== value) return;
        req[NUMBER] = number;
        req[LENGTH] = length;
    };
}

function errorsOf(req, validator) {
    if (req[NUMBER] && !Object.hasOwn(req, 'body')) {
        const errors = validator.inKept(req[NUMBER]);
        if (errors !== undefined) return errors;
    }
    /* a validation may take so many steps per byte of the text. That of another value than the parser made is not known */
    return validator.inValue(req.body, req[LENGTH]);
}

module.exports = function validate(schemas, options) {
    if (typeof schemas !== 'object' || schemas === null || Object.keys(schemas).join() !== 'body') {
        throw new TypeError('express.validate() takes an object with the JSON Schema of the body: { body: schema }');
    }
    const validator = internal.validatorOf(schemas.body, options);
    if (bodies.keep === null) keepBodies();
    return function validateBody(req, res, next) {
        const errors = errorsOf(req, validator);
        if (errors === null) next();
        else next(createError(400, `body${errors[0].instancePath} ${errors[0].message}`, { type: 'entity.validate.failed', errors }));
    };
};
