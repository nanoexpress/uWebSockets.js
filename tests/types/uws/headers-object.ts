/* getHeadersObject: the headers of getJoinedHeadersWithCapitals as an object, or undefined. */
import { App, getHeadersObject } from 'uWebSockets.js';
import type { HttpRequest, HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/*', (res: HttpResponse, req: HttpRequest) => {
    const headers = getHeadersObject(req.getJoinedHeadersWithCapitals());
    type Headers = Expect<Equal<typeof headers, { [key: string]: string } | undefined>>;
    // @ts-expect-error it takes the string, not the list
    getHeadersObject(req.getHeaders());
    res.end(headers === undefined ? req.getHeader('host') : headers.host);
});
