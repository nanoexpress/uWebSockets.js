/* fastETag, an ETag function for app.set('etag', ...) that Express does not have. */
import express, { fastETag } from 'express';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
app.set('etag', express.fastETag);
app.set('etag', fastETag);
app.set('etag', uWS.fastETag);
/* as Express calls the function of an application */
const tag = fastETag('café', 'latin1');
type Tag = Expect<Equal<typeof tag, string>>;
fastETag(new Uint8Array([1, 2, 3]));
fastETag('a string', undefined);

// @ts-expect-error: a body is text or bytes (an Error at run time)
fastETag({ id: 1 });
