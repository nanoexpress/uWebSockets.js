/* import = require: the JSON functions on express.json, and on uWS.json, which is the same function. */
import express = require('express');
import uWS = require('uWebSockets.js');
import type { Equal, Expect } from '../assert.js';

const app = express();
app.use(express.json(), uWS.json({ type: 'application/merge-patch+json' }));

const text = '{"id":1}';
const valid = express.json.validate(text);
type Valid = Expect<Equal<typeof valid, boolean>>;
const isId = uWS.json.compile({ type: 'object', properties: { id: { type: 'integer' } } });
type Validator = Expect<Equal<typeof isId, uWS.JsonValidator<{ id?: number }>>>;
type Errors = Expect<Equal<typeof isId.errors, [uWS.JsonValidationError, ...uWS.JsonValidationError[]] | null>>;
const idSchema = { type: 'object', properties: { id: { type: 'integer' } } } as const;
type Id2 = Expect<Equal<express.FromJsonSchema<typeof idSchema>, { id?: number }>>;
const id = express.json.get(text, '/id');
type Id = Expect<Equal<typeof id, unknown>>;
const ids = uWS.json.get(text, ['/a', '/b']);
type Ids = Expect<Equal<typeof ids, unknown[]>>;
// @ts-expect-error: a JSON text is a string or bytes, not a number
uWS.json.validate(1);

export = app;
