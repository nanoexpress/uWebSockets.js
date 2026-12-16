/* uWS.hmac: the signature that cookie-signature gives a value, in one call. */
import { hmac } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const signature = hmac('4f2a9c1e7b3d', 'keyboard cat');
type Signature = Expect<Equal<typeof signature, string>>;
if (signature.length !== 43) throw new Error('another length');

/* data and key as bytes */
hmac(new TextEncoder().encode('4f2a9c1e7b3d'), new ArrayBuffer(32));

// @ts-expect-error there is no signature without a key
hmac('4f2a9c1e7b3d');

// @ts-expect-error a number is neither text nor data
hmac(1, 'keyboard cat');
