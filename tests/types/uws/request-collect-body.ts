/* HttpRequest.collectBody: undefined for a body it does not collect, else what gives the body, whole or in parts. */
import { App } from 'uWebSockets.js';
import type { HttpRequest, HttpRequestBody, HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().post('/*', (res: HttpResponse, req: HttpRequest) => {
    const body = req.collectBody(100000, () => {
        const whole = body!.take();
        type Whole = Expect<Equal<typeof whole, ArrayBuffer | undefined>>;
        const length = body!.take(new Uint8Array(100));
        type Length = Expect<Equal<typeof length, number | undefined>>;
        res.end(String(whole!.byteLength));
    });
    type Body = Expect<Equal<typeof body, HttpRequestBody | undefined>>;
    if (body === undefined) {
        res.end('too long');
        return;
    }
    const same = body.pause().resume().onData((chunk, isLast, trailers) => {
        type Chunk = Expect<Equal<typeof chunk, ArrayBuffer>>;
        type IsLast = Expect<Equal<typeof isLast, boolean>>;
        type Trailers = Expect<Equal<typeof trailers, string[] | undefined>>;
    });
    type Same = Expect<Equal<typeof same, HttpRequestBody>>;
    // @ts-expect-error it takes the most it may collect first
    req.collectBody(() => {});
    // @ts-expect-error the handler gets no body, take() gives it
    req.collectBody(100, (all: ArrayBuffer) => {});
    // @ts-expect-error it copies into a view
    body.take('a string');
});
