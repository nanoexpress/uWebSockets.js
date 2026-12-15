/* getJoinedHeaders: what getHeaders() returns, as one string with NUL between the items. */
import { App } from 'uWebSockets.js';
import type { HttpRequest, HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/*', (res: HttpResponse, req: HttpRequest) => {
    const joined = req.getJoinedHeaders();
    type Joined = Expect<Equal<typeof joined, string>>;
    const items: string[] = joined === '' ? [] : joined.split('\0');
    if (items.length !== req.getHeaders().length) throw new Error('other items');
    // @ts-expect-error it takes nothing
    req.getJoinedHeaders('host');
    res.end();
});
