/* getHeadersWithCapitals and getJoinedHeadersWithCapitals: getHeaders() and getJoinedHeaders() with the spelling of the keys. */
import { App } from 'uWebSockets.js';
import type { HttpRequest, HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/*', (res: HttpResponse, req: HttpRequest) => {
    const list = req.getHeadersWithCapitals();
    type List = Expect<Equal<typeof list, string[]>>;
    const joined = req.getJoinedHeadersWithCapitals();
    type Joined = Expect<Equal<typeof joined, string>>;
    // @ts-expect-error it takes nothing
    req.getHeadersWithCapitals('host');
    // @ts-expect-error it takes nothing
    req.getJoinedHeadersWithCapitals('host');
    res.end(list.length % 2 === 0 ? joined : list[list.length - 1]);
});
