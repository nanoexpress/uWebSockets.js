/* The JSON functions on express.json (parse, validate, compile, get), which Express does not have: express.json() is still
 * the body parser, and the functions are on it through the default import, the named import and the uWS imports. */
import express, { json } from 'express';
import uWS from 'uWebSockets.js';
import * as uWSNamespace from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
const parser: express.RequestHandler = express.json();
app.use(parser, json({ limit: '1mb' }));
app.post('/items', express.json({ strict: true }), (req, res) => {
    res.json(req.body);
});
type Parser = Expect<Equal<ReturnType<typeof express.json>, express.RequestHandler>>;
type NamedParser = Expect<Equal<ReturnType<typeof json>, express.RequestHandler>>;

/* parse: the value of a text, a string or its bytes */
const text = '{"id":1,"address":{"city":"Tashkent"}}';
const bytes = new TextEncoder().encode(text);
const parsed = express.json.parse(bytes);
type Parsed = Expect<Equal<typeof parsed, unknown>>;
express.json.parse(text);
// @ts-expect-error: the reviver of JSON.parse is not taken
express.json.parse(text, (key: string, value: unknown) => value);

/* validate: whether JSON.parse takes the text */
const valid = express.json.validate(bytes);
type Valid = Expect<Equal<typeof valid, boolean>>;
express.json.validate(text);
express.json.validate(bytes.buffer);
express.json.validate(new DataView(bytes.buffer));
express.json.validate(new SharedArrayBuffer(16));
// @ts-expect-error: a number is no JSON text (a TypeError at run time)
express.json.validate(42);
// @ts-expect-error: nor is a value that JSON.parse makes
express.json.validate({ id: 1 });

/* compile: a validator of JSON texts, with the first error of a failure */
const isUser = express.json.compile({ type: 'object', required: ['name'], properties: { name: { type: 'string' } } });
type Validator = Expect<Equal<typeof isUser, express.JsonValidator<{ name: string }>>>;
type Takes = Expect<Equal<Parameters<typeof isUser>, [input: string | ArrayBuffer | SharedArrayBuffer | ArrayBufferView]>>;
type Errors = Expect<Equal<typeof isUser.errors, [express.JsonValidationError, ...express.JsonValidationError[]] | null>>;
const verdict = isUser(text) && isUser(bytes);
type Verdict = Expect<Equal<typeof verdict, boolean>>;
if (!isUser(bytes) && isUser.errors !== null) {
    const [first] = isUser.errors;
    type First = Expect<Equal<typeof first, express.JsonValidationError>>;
    console.log(first.instancePath, first.schemaPath, first.keyword, first.message, first.params['missingProperty']);
}
const fits = isUser.parse(bytes);
type Fits = Expect<Equal<typeof fits, { name: string } | undefined>>;
// @ts-expect-error: the parse of a validator takes a JSON text too
isUser.parse({ name: 'a' });
express.json.compile(true);
const options: express.JsonCompileOptions = { allErrors: true, formats: { phone: true } };
const isPhone = express.json.compile({ type: 'string', format: 'phone' }, options);
type Phone = Expect<Equal<typeof isPhone, express.JsonValidator<string>>>;
if (!isPhone('1')) console.log(isPhone.errors?.map((error) => error.propertyName ?? error.message));
// @ts-expect-error: a format is named, its check is not given (a TypeError at run time)
express.json.compile({ format: 'phone' }, { formats: { phone: /^\+/ } });
// @ts-expect-error: a schema is an object or a boolean, not its text (a TypeError at run time)
express.json.compile('{"type":"object"}');
// @ts-expect-error: a validator takes a JSON text, not a value
isUser({ name: 'a' });

/* get: the values JSON Pointers point to */
const value = express.json.get(text, '/a');
type Value = Expect<Equal<typeof value, unknown>>;
const values = express.json.get(text, ['/a', '/b']);
type Values = Expect<Equal<typeof values, unknown[]>>;
const pointers = ['/id', '/address/city'] as const;
const [id, city] = express.json.get(bytes, pointers);
console.log(id, city);
// @ts-expect-error: a pointer is a string, or an array of them
express.json.get(text, 1);
// @ts-expect-error: and the text a string or bytes
express.json.get(null, '/a');

/* the named import is the same function */
const named = json.get(text, '/id');
type Named = Expect<Equal<typeof named, unknown>>;
type NamedValidate = Expect<Equal<ReturnType<typeof json.validate>, boolean>>;
type NamedCompile = Expect<Equal<ReturnType<typeof json.compile>, express.JsonValidator>>;

/* and uWS.json, as the documentation writes it, on a body of the uWS API */
uWS.App().post('/users', (res) => {
    res.onAborted(() => {});
    res.collectBody(64 * 1024, (body) => {
        if (body === null || !uWS.json.validate(body)) return void res.cork(() => res.writeStatus('400 Bad Request').end());
        const [name, age] = uWS.json.get(body, ['/name', '/age']);
        res.cork(() => res.end(`${String(name)} ${String(age)}`));
    });
});
const isPositive = uWSNamespace.json.compile({ type: 'number', exclusiveMinimum: 0 });
type FromNamespace = Expect<Equal<typeof isPositive, uWSNamespace.JsonValidator<number>>>;
type NamespaceErrors = Expect<Equal<typeof isPositive.errors, [uWSNamespace.JsonValidationError, ...uWSNamespace.JsonValidationError[]] | null>>;

export default app;
