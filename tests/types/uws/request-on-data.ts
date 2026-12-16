/* HttpRequest.onData: as HttpResponse.onData, also when the response has ended, and what it returns holds the body back. */
import { App } from 'uWebSockets.js';
import type { HttpRequest, HttpRequestBody, HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().post('/*', (res: HttpResponse, req: HttpRequest) => {
    res.end('accepted');
    let received = 0;
    const body = req.onData((chunk, isLast, trailers) => {
        type Chunk = Expect<Equal<typeof chunk, ArrayBuffer>>;
        type IsLast = Expect<Equal<typeof isLast, boolean>>;
        type Trailers = Expect<Equal<typeof trailers, string[] | undefined>>;
        received += chunk.byteLength;
        if (!isLast) setTimeout(() => body.resume(), 10);
        body.pause();
    });
    type Body = Expect<Equal<typeof body, HttpRequestBody>>;
    body.pause().resume();
    // @ts-expect-error it takes a function
    req.onData();
    // @ts-expect-error it is no HttpResponse
    body.end();
});
