/* respondWithETag: respond() with the entity tag of the body, which it returns. */
import { App, etag, fastETag } from 'uWebSockets.js';
import type { HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/page', (res: HttpResponse) => {
    const tag = res.respondWithETag('200 OK', 'Content-Type: text/html; charset=utf-8\r\n', '<p>Hello</p>', true);
    type Tag = Expect<Equal<typeof tag, string>>;
    if (tag !== etag('<p>Hello</p>', true)) throw new Error('another tag');
});

App().get('/bytes', (res: HttpResponse) => {
    res.respondWithETag(undefined, undefined, new Uint8Array([1, 2, 3]), false, true);
});

App().get('/fast', (res: HttpResponse) => {
    const body = new TextEncoder().encode('<p>Hello</p>');
    const tag = res.respondWithETag('200 OK', '', body, true, false, true);
    if (tag !== etag(body, true, true) || tag !== fastETag(body)) throw new Error('another tag');
});

App().get('/nothing', (res: HttpResponse) => {
    // @ts-expect-error the body is what the tag is made of
    res.respondWithETag('204 No Content', '');
});
