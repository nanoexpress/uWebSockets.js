/* The JSON Schemas that applications have, as the tools they come from write them: what z.toJSONSchema() of Zod 4 gives,
 * what TypeBox makes, the examples of Ajv's documentation, and the component schemas of public OpenAPI documents.
 * tests/json.js compiles each of them and compares verdicts and errors with Ajv's. Run by itself it counts keywords:
 *
 *   JSON_TEST_MODULES=<a node_modules> JSON_OPENAPI=<a folder> node tests/json-schemas.js
 *
 * The modules (zod, @sinclair/typebox, and ajv with ajv-formats for tests/json.js) and the documents (JSON files) are
 * not part of the tree: benchmark/optimizations/json.md has their versions. What is not there is left out. */
const fs = require('fs');
const path = require('path');

const modules = process.env.JSON_TEST_MODULES && path.resolve(process.env.JSON_TEST_MODULES, '..');
function load(name) {
    for (const from of [__dirname, modules].filter(Boolean)) {
        try {
            return require(require.resolve(name, { paths: [from] }));
        } catch {}
    }
    return null;
}

/* [name, schema] of Zod */
function zodSchemas(z) {
    const address = z.object({ street: z.string().min(1), city: z.string(), zip: z.string().regex(/^\d{5}(-\d{4})?$/), country: z.string().length(2) });
    const user = z.object({
        id: z.uuid(), email: z.email(), name: z.string().min(1).max(100), age: z.number().int().min(0).max(150).optional(), role: z.enum(['admin', 'user', 'guest']),
        website: z.url().nullable(), tags: z.array(z.string()).max(10).default([]), address: address.optional(), createdAt: z.iso.datetime(),
    });
    const category = z.object({ name: z.string(), get subcategories() { return z.array(category); } });
    const tree = z.lazy(() => z.union([z.string(), z.array(tree)]));
    const shape = z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('circle'), radius: z.number().positive() }),
        z.object({ kind: z.literal('square'), side: z.number().positive() }),
        z.object({ kind: z.literal('polygon'), points: z.array(z.tuple([z.number(), z.number()])).min(3) }),
    ]);
    const formats = ['email', 'url', 'httpUrl', 'uuid', 'uuidv4', 'uuidv6', 'uuidv7', 'guid', 'nanoid', 'cuid', 'cuid2', 'ulid', 'xid', 'ksuid', 'emoji', 'base64', 'base64url',
        'e164', 'creditCard', 'iban', 'currencyCode', 'jwt', 'ipv4', 'ipv6', 'mac', 'cidrv4', 'cidrv6', 'hostname', 'hex', 'int', 'int32', 'uint32', 'float32', 'float64'];
    return [
        ...formats.map((name) => [name, z[name]()]),
        ['iso.datetime', z.iso.datetime()], ['iso.datetime offset', z.iso.datetime({ offset: true })], ['iso.datetime local', z.iso.datetime({ local: true })],
        ['iso.datetime precision', z.iso.datetime({ precision: 3 })], ['iso.date', z.iso.date()], ['iso.time', z.iso.time()], ['iso.duration', z.iso.duration()],
        ['hash', z.hash('sha256')], ['stringFormat', z.stringFormat('slug', /^[a-z0-9]+(?:-[a-z0-9]+)*$/)],
        ['string', z.string()], ['string min max', z.string().min(2).max(5)], ['string length', z.string().length(3)], ['string regex', z.string().regex(/^[a-z]+$/)],
        ['string startsWith', z.string().startsWith('usr_')], ['string endsWith', z.string().endsWith('.json')], ['string includes', z.string().includes('@')],
        ['string three checks', z.string().startsWith('a').endsWith('z').includes('m')], ['string lowercase', z.string().lowercase()], ['string uppercase', z.string().uppercase()],
        ['string trim', z.string().trim().toLowerCase().min(1)], ['email html5', z.email({ pattern: z.regexes.html5Email })], ['email unicode', z.email({ pattern: z.regexes.unicodeEmail })],
        ['number', z.number()], ['number bounds', z.number().gt(0).lte(100)], ['number multipleOf', z.number().multipleOf(0.5)], ['number two multipleOf', z.number().multipleOf(2).multipleOf(3)],
        ['boolean', z.boolean()], ['null', z.null()], ['any', z.any()], ['unknown', z.unknown()], ['never', z.never()], ['json', z.json()],
        ['literal', z.literal('a')], ['literals', z.literal(['a', 1, null, true])], ['enum', z.enum(['a', 'b', 'c'])], ['nativeEnum', z.enum({ Up: 1, Down: 'down' })],
        ['template literal', z.templateLiteral(['user_', z.number().int(), '-', z.enum(['a', 'b'])])], ['template literal css', z.templateLiteral([z.number(), z.enum(['px', 'em', 'rem', '%'])])],
        ['object', z.object({ a: z.string(), b: z.number() })], ['strictObject', z.strictObject({ a: z.string(), b: z.number().optional() })], ['looseObject', z.looseObject({ a: z.string() })],
        ['object catchall', z.object({ a: z.string() }).catchall(z.number())], ['object partial', user.partial()], ['object pick', user.pick({ id: true, email: true })],
        ['optional nullable default', z.object({ a: z.string().optional(), b: z.string().nullable(), c: z.string().nullish(), d: z.number().default(1), e: z.string().catch('x'), f: z.string().readonly(), g: z.string().prefault('y') })],
        ['array', z.array(z.int())], ['array bounds', z.array(z.string()).min(1).max(3)], ['array nonempty', z.array(z.string()).nonempty()],
        ['tuple', z.tuple([z.string(), z.number()])], ['tuple rest', z.tuple([z.string()], z.boolean())], ['tuple optional', z.tuple([z.string(), z.number().optional()])],
        ['union', z.union([z.string(), z.number(), z.null()])], ['xor', z.xor([z.object({ a: z.string() }), z.object({ b: z.string() })])], ['discriminatedUnion', shape],
        ['intersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() }))], ['intersection of a union', z.intersection(z.looseObject({ a: z.string() }), z.union([z.object({ b: z.number() }), z.object({ c: z.number() })]))],
        ['record', z.record(z.string(), z.number())], ['record of an enum', z.record(z.enum(['a', 'b']), z.number())], ['partialRecord', z.partialRecord(z.enum(['a', 'b']), z.number())],
        ['record of numbers', z.record(z.number(), z.string())], ['record of uuids', z.record(z.uuid(), z.object({ n: z.int() }))], ['looseRecord', z.looseRecord(z.string().regex(/^x-/), z.string())],
        ['set', z.object({ tags: z.set(z.string()) })], ['map', z.object({ scores: z.map(z.string(), z.number()) })],
        ['branded', z.string().min(1).brand('UserId')], ['recursive', category], ['recursive lazy', tree], ['codec', z.codec(z.iso.datetime(), z.date(), { decode: (s) => new Date(s), encode: (d) => d.toISOString() })],
        ['pipe', z.string().transform(Number).pipe(z.number())], ['stringbool', z.stringbool()], ['file', z.object({ upload: z.file().max(1000).mime(['image/png', 'image/jpeg']) })],
        ['meta', z.object({ a: z.email().meta({ id: 'Email', title: 'Email', examples: ['a@b.co'] }), b: z.array(z.string().describe('A name')) })],
        ['address', address], ['user', user], ['users', z.object({ users: z.array(user), total: z.int().nonnegative(), next: z.url().optional() })],
        ['order', z.strictObject({
            id: z.ulid(), customer: z.object({ id: z.uuid(), email: z.email() }), currency: z.enum(['EUR', 'USD', 'UZS']), placedAt: z.iso.datetime({ offset: true }),
            items: z.array(z.strictObject({ sku: z.string().regex(/^[A-Z0-9-]{4,20}$/), quantity: z.int().positive(), price: z.number().nonnegative().multipleOf(0.01) })).min(1).max(100),
            shipping: z.discriminatedUnion('method', [z.object({ method: z.literal('pickup'), store: z.string() }), z.object({ method: z.literal('post'), to: address, phone: z.e164().optional() })]),
            coupon: z.string().startsWith('C-').nullish(), note: z.string().max(500).optional(),
        })],
        ['post', z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), title: z.string().min(1).max(200), body: z.string(), publishedOn: z.iso.date().nullable(), author: user.pick({ id: true, name: true }), related: z.array(z.uuid()).max(5) })],
        ['config', z.strictObject({ host: z.hostname(), port: z.int().min(1).max(65535), allow: z.array(z.union([z.ipv4(), z.ipv6(), z.cidrv4()])), env: z.record(z.string().regex(/^[A-Z_]+$/), z.string()), timeout: z.iso.duration().optional(), log: z.enum(['debug', 'info', 'error']).default('info') })],
        ['event', z.discriminatedUnion('type', [
            z.object({ type: z.literal('user.created'), data: user }), z.object({ type: z.literal('user.deleted'), data: z.object({ id: z.uuid() }) }),
            z.object({ type: z.literal('invoice.paid'), data: z.object({ amount: z.int(), at: z.iso.datetime() }) }),
        ])],
        ['tool call', z.object({ name: z.string(), arguments: z.record(z.string(), z.json()), result: z.union([z.object({ ok: z.literal(true), value: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })]).optional() })],
    ];
}

/* [name, schema] of TypeBox */
function typeboxSchemas(Type) {
    const user = Type.Object({ id: Type.String({ format: 'uuid' }), email: Type.String({ format: 'email' }), name: Type.Optional(Type.String({ minLength: 1 })), born: Type.Optional(Type.String({ format: 'date' })) });
    const library = Type.Module({ User: Type.Object({ id: Type.Integer(), friends: Type.Array(Type.Ref('User')) }), Post: Type.Object({ author: Type.Ref('User'), title: Type.String() }) });
    return [
        ['Any', Type.Any()], ['Unknown', Type.Unknown()], ['String', Type.String()], ['Number', Type.Number()], ['Integer', Type.Integer()], ['Boolean', Type.Boolean()], ['Null', Type.Null()],
        ['Never', Type.Never()], ['Literal', Type.Literal('a')], ['String options', Type.String({ minLength: 1, maxLength: 10, pattern: '^[a-z]+$' })], ['Integer options', Type.Integer({ minimum: 0, exclusiveMaximum: 10, multipleOf: 2 })],
        ...['date-time', 'date', 'time', 'email', 'uri', 'uuid', 'ipv4', 'ipv6', 'hostname', 'regex', 'json-pointer'].map((format) => [`String ${format}`, Type.String({ format })]),
        ['Enum', Type.Enum({ A: 0, B: 'x' })], ['Union', Type.Union([Type.String(), Type.Number(), Type.Null()])], ['Union of literals', Type.Union([Type.Literal('a'), Type.Literal('b')])],
        ['Not', Type.Not(Type.String())], ['Array', Type.Array(Type.Number())], ['Array options', Type.Array(Type.Number(), { minItems: 1, maxItems: 5, uniqueItems: true })],
        ['Array contains', Type.Array(Type.Number(), { contains: Type.Literal(5), minContains: 1, maxContains: 2 })], ['Tuple', Type.Tuple([Type.String(), Type.Number()])],
        ['Object', Type.Object({ a: Type.String(), b: Type.Optional(Type.Number()), c: Type.Readonly(Type.Boolean()) })], ['Object closed', Type.Object({ a: Type.String() }, { additionalProperties: false })],
        ['Object options', Type.Object({ a: Type.String() }, { additionalProperties: Type.Number(), minProperties: 1, maxProperties: 4 })], ['Partial', Type.Partial(user)], ['Pick', Type.Pick(user, ['id'])], ['Omit', Type.Omit(user, ['born'])],
        ['KeyOf', Type.KeyOf(user)], ['Index', Type.Index(user, ['id', 'name'])], ['Const', Type.Const({ x: 1, y: 'z' })], ['Composite', Type.Composite([user, Type.Object({ admin: Type.Boolean() })])],
        ['Intersect', Type.Intersect([Type.Object({ a: Type.String() }), Type.Object({ b: Type.Number() })])], ['Intersect closed', Type.Intersect([Type.Object({ a: Type.String() }), Type.Object({ b: Type.Number() })], { unevaluatedProperties: false })],
        ['Record', Type.Record(Type.String(), Type.Number())], ['Record of integers', Type.Record(Type.Integer(), Type.String())], ['Record of literals', Type.Record(Type.Union([Type.Literal('a'), Type.Literal('b')]), Type.Number())],
        ['Record of a template', Type.Record(Type.TemplateLiteral('x-${string}'), Type.String(), { additionalProperties: false })], ['TemplateLiteral', Type.TemplateLiteral('user-${string}-${number}')],
        ['TemplateLiteral of a union', Type.TemplateLiteral([Type.Literal('on'), Type.Union([Type.Literal('Open'), Type.Literal('Close')])])],
        ['Recursive', Type.Recursive((This) => Type.Object({ id: Type.String(), nodes: Type.Array(This) }), { $id: 'Node' })], ['Recursive inside', Type.Object({ tree: Type.Recursive((This) => Type.Object({ value: Type.Number(), nodes: Type.Array(This) })) })],
        ['Module', library.Import('Post')], ['Unsafe', Type.Unsafe({ type: 'string', enum: ['a', 'b'] })], ['user', user],
        ['page', Type.Object({ items: Type.Array(user, { maxItems: 100 }), page: Type.Integer({ minimum: 1 }), filter: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number()]))) }, { additionalProperties: false })],
    ];
}

/* The examples of https://github.com/ajv-validator/ajv/blob/v8.20.0/docs (json-schema.md, strict-mode.md,
 * guide/combining-schemas.md, guide/getting-started.md), those of older drafts and of plugins left out */
const AJV_DOCS = [
    ['type', { type: 'number' }], ['type integer', { type: 'integer' }], ['type of two', { type: ['number', 'string'] }], ['nullable', { type: 'string', nullable: true }],
    ['maximum', { type: 'number', maximum: 5 }], ['minimum', { type: 'number', minimum: 5 }], ['exclusiveMinimum', { type: 'number', exclusiveMinimum: 5 }], ['multipleOf', { type: 'number', multipleOf: 5 }], ['multipleOf 2.5', { type: 'number', multipleOf: 2.5 }],
    ['maxLength', { type: 'string', maxLength: 5 }], ['minLength', { type: 'string', minLength: 2 }], ['pattern', { type: 'string', pattern: '[abc]+' }], ['format', { type: 'string', format: 'ipv4' }],
    ['maxItems', { type: 'array', maxItems: 3 }], ['uniqueItems', { type: 'array', uniqueItems: true }], ['items', { type: 'array', items: { type: 'integer' } }],
    ['prefixItems and items false', { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'integer' }], minItems: 2, items: false }], ['prefixItems and items', { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'integer' }], items: { type: 'string' } }],
    ['prefixItems', { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }] }], ['contains', { type: 'array', contains: { type: 'integer' } }], ['minContains', { type: 'array', contains: { type: 'integer' }, minContains: 2, maxContains: 3 }],
    ['unevaluatedItems', { type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }], unevaluatedItems: false, anyOf: [{ prefixItems: [true, true, { type: 'number' }] }, { prefixItems: [true, true, { type: 'boolean' }] }] }],
    ['maxProperties', { type: 'object', maxProperties: 2 }], ['required', { type: 'object', required: ['a', 'b'] }], ['properties', { type: 'object', properties: { foo: { type: 'string' }, bar: { type: 'number', minimum: 2 } } }],
    ['patternProperties', { type: 'object', patternProperties: { '^fo.*$': { type: 'string' }, '^ba.*$': { type: 'number' } } }],
    ['additionalProperties false', { type: 'object', properties: { foo: { type: 'number' } }, patternProperties: { '^.*r$': { type: 'number' } }, additionalProperties: false }],
    ['additionalProperties', { type: 'object', properties: { foo: { type: 'number' } }, patternProperties: { '^.*r$': { type: 'number' } }, additionalProperties: { type: 'string' } }],
    ['additionalProperties and anyOf', { type: 'object', properties: { foo: { type: 'number' } }, additionalProperties: false, anyOf: [{ properties: { bar: { type: 'number' } } }, { properties: { baz: { type: 'number' } } }] }],
    ['dependentRequired', { type: 'object', dependentRequired: { foo: ['bar', 'baz'] } }], ['dependentSchemas', { type: 'object', dependentSchemas: { foo: { properties: { bar: { type: 'number' } } } } }],
    ['dependencies', { type: 'object', dependencies: { foo: ['bar', 'baz'] } }], ['propertyNames', { type: 'object', propertyNames: { format: 'email' } }],
    ['unevaluatedProperties', { type: 'object', required: ['foo'], properties: { foo: { type: 'number' } }, unevaluatedProperties: false, anyOf: [{ required: ['bar'], properties: { bar: { type: 'number' } } }, { required: ['baz'], properties: { baz: { type: 'number' } } }] }],
    ['discriminator', { type: 'object', discriminator: { propertyName: 'foo' }, required: ['foo'], oneOf: [{ properties: { foo: { const: 'x' }, a: { type: 'string' } }, required: ['a'] }, { properties: { foo: { enum: ['y', 'z'] }, b: { type: 'string' } }, required: ['b'] }] }],
    ['enum', { enum: [2, 'foo', { foo: 'bar' }, [1, 2, 3]] }], ['const', { const: 'foo' }], ['not', { type: 'number', not: { minimum: 3 } }], ['oneOf', { type: 'number', oneOf: [{ maximum: 3 }, { type: 'integer' }] }],
    ['anyOf', { type: 'number', anyOf: [{ maximum: 3 }, { type: 'integer' }] }], ['allOf', { type: 'number', allOf: [{ maximum: 3 }, { type: 'integer' }] }],
    ['if', { type: 'object', if: { properties: { foo: { minimum: 10 } } }, then: { required: ['bar'] }, else: { required: ['baz'] } }],
    ['if in else', { type: 'integer', minimum: 1, maximum: 1000, if: { minimum: 100 }, then: { multipleOf: 100 }, else: { if: { minimum: 10 }, then: { multipleOf: 10 } } }],
    ['tree', { $id: 'https://example.com/tree', type: 'object', required: ['data'], properties: { data: true, children: { type: 'array', items: { $ref: '#' } } } }],
    ['dynamic tree', { $id: 'https://example.com/tree', $dynamicAnchor: 'node', type: 'object', required: ['data'], properties: { data: true, children: { type: 'array', items: { $dynamicRef: '#node' } } } }],
    ['getting started', { type: 'object', properties: { foo: { type: 'integer' }, bar: { type: 'string' } }, required: ['foo'], additionalProperties: false }],
    ['getting started, nullable', { type: 'object', properties: { foo: { type: 'integer' }, bar: { type: 'string', nullable: true } }, required: ['foo'], additionalProperties: false }],
    ['strict tuple', { type: 'array', prefixItems: [{ type: 'number' }, { type: 'boolean' }], minItems: 2, items: false }],
];

/* Where a keyword holds schemas: one, a list of them, or an object of them */
const ONE = ['items', 'additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties', 'additionalItems', 'contentSchema'];
const LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'], MAPS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];

/* Calls visit with each schema object in a schema */
function walk(schema, visit) {
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return;
    visit(schema);
    for (const keyword of ONE) walk(schema[keyword], visit);
    for (const keyword of LISTS) if (Array.isArray(schema[keyword])) for (const s of schema[keyword]) walk(s, visit);
    for (const keyword of MAPS) if (typeof schema[keyword] === 'object' && schema[keyword] !== null) for (const s of Object.values(schema[keyword])) walk(s, visit);
}

/* Each component schema of an OpenAPI document as a schema of its own: what it refers to goes into $defs */
function componentSchemas(document) {
    const schemas = document.components.schemas, prefix = '#/components/schemas/';
    const texts = new Map(Object.entries(schemas).map(([name, schema]) => [name, JSON.stringify(schema)])), uses = new Map();
    for (const [name, schema] of Object.entries(schemas)) {
        const names = new Set();
        walk(schema, (s) => typeof s.$ref === 'string' && s.$ref.startsWith(prefix) && names.add(s.$ref.slice(prefix.length)));
        uses.set(name, names);
    }
    return Object.keys(schemas).map((name) => {
        const names = new Set([name]);
        for (const used of names) for (const next of uses.get(used) || []) names.add(next);
        const $defs = [...names].map((used) => `${JSON.stringify(used)}:${texts.get(used)}`).join();
        return [name, JSON.parse(`{"$ref":${JSON.stringify(prefix + name)},"$defs":{${$defs}}}`.replaceAll(`"$ref":"${prefix}`, '"$ref":"#/$defs/'))];
    });
}

/* All that can be had here: { source, name, schema } with the Zod schema as zod where there is one */
function collect() {
    const out = [], add = (source, list) => out.push(...list.map(([name, schema, zod]) => ({ source, name, schema, zod })));
    const z = load('zod'), typebox = load('@sinclair/typebox');
    /* what JSON Schema cannot say (a Set, a Date) as {} */
    if (z) add('zod', zodSchemas(z).map(([name, zod]) => [name, z.toJSONSchema(zod, { unrepresentable: 'any' }), zod]));
    if (typebox) add('typebox', typeboxSchemas(typebox.Type).map(([name, schema]) => [name, JSON.parse(JSON.stringify(schema))]));
    add('ajv docs', AJV_DOCS);
    for (const file of process.env.JSON_OPENAPI ? fs.readdirSync(process.env.JSON_OPENAPI).filter((f) => f.endsWith('.json')).sort() : []) {
        add('openapi ' + path.basename(file, '.json'), componentSchemas(JSON.parse(fs.readFileSync(path.join(process.env.JSON_OPENAPI, file), 'utf8'))));
    }
    return out;
}

module.exports = { collect, walk, load };

if (require.main === module) {
    const schemas = collect(), sources = [...new Set(schemas.map((s) => s.source))], count = new Map();
    for (const { source, schema } of schemas) {
        const used = new Set();
        walk(schema, (s) => {
            for (const [keyword, value] of Object.entries(s)) used.add(keyword === 'format' ? `format ${value}` : keyword === '$ref' ? `$ref ${String(value)[0] === '#' ? '#' : 'to an $id'}` : /^x-/.test(keyword) ? 'x-…' : keyword);
        });
        for (const keyword of used) {
            if (!count.has(keyword)) count.set(keyword, Object.fromEntries(sources.map((s) => [s, 0])));
            count.get(keyword)[source]++;
        }
    }
    const total = (row) => Object.values(row).reduce((a, b) => a + b);
    console.log(`| keyword | ${sources.join(' | ')} | all |\n|---|${'--:|'.repeat(sources.length + 1)}`);
    console.log(`| schemas | ${sources.map((s) => schemas.filter((x) => x.source === s).length).join(' | ')} | ${schemas.length} |`);
    for (const [keyword, row] of [...count].sort((a, b) => total(b[1]) - total(a[1]))) console.log(`| ${keyword} | ${sources.map((s) => row[s]).join(' | ')} | ${total(row)} |`);
}
