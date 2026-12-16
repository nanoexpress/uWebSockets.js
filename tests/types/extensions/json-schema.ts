/* The type of the values that a JSON Schema takes: what json.compile infers for a schema in the call, and
 * FromJsonSchema gives for the type of one. Every value that the schema takes has to be of it. */
import express, { type FromJsonSchema, type JsonValidator } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const { compile } = express.json;

/* type: by name, and several */
const text = compile({ type: 'string', minLength: 1, pattern: '^a', format: 'email' });
type Text = Expect<Equal<typeof text, JsonValidator<string>>>;
const several = compile({ type: ['integer', 'string', 'null'] });
type Several = Expect<Equal<typeof several, JsonValidator<number | string | null>>>;
const nullable = compile({ type: 'boolean', nullable: true });
type Nullable = Expect<Equal<typeof nullable, JsonValidator<boolean | null>>>;

/* without a type there is none: { minimum: 1 } takes a string, { properties } a number */
const bounded = compile({ minimum: 1 });
type Bounded = Expect<Equal<typeof bounded, JsonValidator>>;
const loose = compile({ properties: { a: { type: 'string' } }, required: ['a'] });
type Loose = Expect<Equal<typeof loose, JsonValidator>>;
const everything = compile(true);
type Everything = Expect<Equal<typeof everything, JsonValidator>>;
const nothing = compile(false);
type Nothing = Expect<Equal<typeof nothing, JsonValidator<never>>>;

/* objects: what required names is there, also where properties does not name it */
const user = compile({
    type: 'object',
    required: ['id', 'role', 'extra'],
    properties: {
        id: { type: 'integer' },
        role: { enum: ['admin', 'user', null] },
        name: { type: ['string', 'null'] },
        address: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
        10: { const: 10 },
        any: {},
    },
});
interface User {
    id: number;
    role: 'admin' | 'user' | null;
    name?: string | null;
    address?: { city: string };
    10?: 10;
    any?: unknown;
    extra: unknown;
}
type OfUser = typeof user extends JsonValidator<infer T> ? T : never;
type Members = Expect<Equal<{ [K in keyof OfUser]: OfUser[K] }, { [K in keyof User]: User[K] }>>;
const record = compile({ type: 'object', additionalProperties: { type: 'number' } });
type Record_ = Expect<Equal<typeof record, JsonValidator<{ [name: string]: number }>>>;
const object = compile({ type: 'object' });
type Object_ = Expect<Equal<typeof object, JsonValidator<{ [name: string]: unknown }>>>;
/* additionalProperties is not for the names that a pattern matches */
const headers = compile({ type: 'object', patternProperties: { '^x-': { type: 'string' } }, additionalProperties: false });
type Headers = Expect<Equal<typeof headers, JsonValidator<{ [name: string]: unknown }>>>;

/* arrays: a tuple may be shorter than prefixItems, down to minItems */
const list = compile({ type: 'array', items: { type: 'string' }, uniqueItems: true });
type List = Expect<Equal<typeof list, JsonValidator<string[]>>>;
const array = compile({ type: 'array' });
type Array_ = Expect<Equal<typeof array, JsonValidator<unknown[]>>>;
const point = compile({ type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }], minItems: 2, items: false });
type Point = Expect<Equal<typeof point, JsonValidator<[number, number]>>>;
const short = compile({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: { type: 'boolean' }, minItems: 1 });
type Short = Expect<Equal<typeof short, JsonValidator<[string, number?, ...boolean[]]>>>;

/* const, enum, anyOf, oneOf, allOf */
const constant = compile({ const: { a: [1, 'x'] } });
type Constant = Expect<Equal<typeof constant, JsonValidator<{ a: [1, 'x'] }>>>;
const union = compile({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'integer' } }, { type: 'null' }] });
type Union = Expect<Equal<typeof union, JsonValidator<string | number[] | null>>>;
const shape = compile({
    oneOf: [
        { type: 'object', properties: { kind: { const: 'circle' }, radius: { type: 'number' } }, required: ['kind', 'radius'] },
        { type: 'object', properties: { kind: { const: 'square' }, side: { type: 'number' } }, required: ['kind', 'side'] },
    ],
});
type Shape = Expect<Equal<typeof shape, JsonValidator<{ kind: 'circle'; radius: number } | { kind: 'square'; side: number }>>>;
const both = compile({ allOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, { type: 'object', properties: { b: { type: 'number' } } }] });
type Both = Expect<Equal<typeof both, JsonValidator<{ a: string } & { b?: number }>>>;

/* $ref, also round in a circle */
const categorySchema = {
    $ref: '#/$defs/category',
    $defs: {
        category: { type: 'object', properties: { name: { $ref: '#/$defs/name' }, parent: { $ref: '#/$defs/category' }, all: { type: 'array', items: { $ref: '#/$defs/category' } } }, required: ['name'] },
        name: { type: 'string' },
    },
} as const;
declare const category: FromJsonSchema<typeof categorySchema>;
const far: string | undefined = category.parent?.parent?.all?.[0]?.parent?.all?.[1]?.name;
// @ts-expect-error: name is a string
const wrong: number = category.name;
const value = compile({ anyOf: [{ type: ['string', 'number', 'boolean', 'null'] }, { type: 'array', items: { $ref: '#' } }, { type: 'object', additionalProperties: { $ref: '#' } }] });
const values: typeof value extends JsonValidator<infer T> ? T : never = ['a', 1, null, [true], { b: { c: [1, { d: null }] } }];
const elsewhere = compile({ $ref: 'other', $defs: { o: { $id: 'other', type: 'string' } } });
type Elsewhere = Expect<Equal<typeof elsewhere, JsonValidator>>;

/* a schema whose type does not say what is in it */
declare const given: { schema: object; loaded: Record<string, unknown>; any: any; widened: { type: string; required: string[] } };
const given1 = compile(given.schema), given2 = compile(given.loaded), given3 = compile(given.any), given4 = compile(given.widened);
type Given1 = Expect<Equal<typeof given1, JsonValidator>>;
type Given2 = Expect<Equal<typeof given2, JsonValidator>>;
type Given3 = Expect<Equal<typeof given3, JsonValidator>>;
type Given4 = Expect<Equal<typeof given4, JsonValidator>>;

/* a schema of a thousand definitions that refer to one another, as an OpenAPI document has them: what is not looked at
 * costs nothing */
type Digit = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
type Large = {
    readonly $ref: '#/$defs/n000';
    readonly $defs: {
        readonly [Name in `n${Digit}${Digit}${Digit}`]: {
            readonly type: 'object';
            readonly properties: {
                readonly id: { readonly const: Name };
                readonly next: Name extends `n${infer A}${infer B}${infer C}` ? { readonly $ref: `#/$defs/n${C}${A}${B}` | `#/$defs/n${B}${C}${A}` } : never;
                readonly all: { readonly type: 'array'; readonly items: { readonly oneOf: readonly [{ readonly $ref: '#/$defs/n123' }, { readonly $ref: '#/$defs/n456' }, { readonly $ref: '#/$defs/n789' }] } };
            };
            readonly required: readonly ['id', 'all'];
        };
    };
};
declare const large: FromJsonSchema<Large>;
const id: 'n312' | 'n231' | undefined = large.all[0]?.id === 'n123' ? large.all[0].next?.id : undefined;

export { wrong, far, values, id };
