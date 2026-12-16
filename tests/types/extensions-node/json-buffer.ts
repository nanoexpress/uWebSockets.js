/* With Node's types: a Buffer, as express.raw() makes the body, is a JSON text for the functions on express.json. */
import { Buffer } from 'node:buffer';
import express from 'express';
import type { Equal, Expect } from '../assert.js';

const app = express();
app.post('/events', express.raw({ type: 'application/json', limit: '1mb' }), (req, res) => {
    const body: Buffer = req.body;
    const valid = express.json.validate(body);
    type Valid = Expect<Equal<typeof valid, boolean>>;
    if (!valid) return void res.status(400).end();
    const [kind, at] = express.json.get(body, ['/kind', '/at']);
    res.json({ kind, at });
});

const isEvent = express.json.compile({ type: 'object', required: ['kind'] });
type Event = Expect<Equal<typeof isEvent, express.JsonValidator<{ [name: string]: unknown; kind: unknown }>>>;
const checked = isEvent(Buffer.from('{"kind":"click"}'));
type Checked = Expect<Equal<typeof checked, boolean>>;
const kind = express.json.get(Buffer.from('{"kind":"click"}'), '/kind');
type Kind = Expect<Equal<typeof kind, unknown>>;

export default app;
