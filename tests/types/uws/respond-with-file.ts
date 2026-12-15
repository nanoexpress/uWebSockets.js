/* res.respondWithFile: a file as the whole response, sent by the kernel where it can. */
import { App } from 'uWebSockets.js';
import type { HttpResponse } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/film.mp4', (res: HttpResponse) => {
    const taken = res.respondWithFile('206 Partial Content', 'Content-Range: bytes 5-9/10\r\n', '/srv/www/film.mp4', 5, 5, false, (sent) => {
        type Sent = Expect<Equal<typeof sent, boolean>>;
    });
    type Taken = Expect<Equal<typeof taken, boolean>>;
    if (!taken) res.writeStatus('501 Not Implemented').end();
});

App().get('/', (res: HttpResponse) => {
    /* What was written before stays */
    res.writeStatus('200 OK').writeHeader('Content-Type', 'text/html');
    res.respondWithFile(undefined, undefined, '/srv/www/index.html', 0, 100, undefined, () => {});
});
