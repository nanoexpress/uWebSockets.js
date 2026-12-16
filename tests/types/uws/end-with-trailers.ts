/* HttpResponse.endWithTrailers: end with header lines behind the body. */
import { App } from 'uWebSockets.js';
import type { HttpResponse } from 'uWebSockets.js';

App().get('/sum', (res: HttpResponse) => {
    res.writeHeader('Trailer', 'X-Sum').write('some ');
    const ended: HttpResponse = res.endWithTrailers('data', 'X-Sum: 9\r\n');
});

App().get('/bytes', (res: HttpResponse) => {
    res.endWithTrailers(undefined, new Uint8Array([88, 58, 121, 13, 10]), true);
    // @ts-expect-error the lines, where end has closeConnection
    res.endWithTrailers('data', true);
});
