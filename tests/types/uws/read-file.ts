/* uWS.readFile: a small file with its stat in one call, sent when it was read. */
import { App, readFile } from 'uWebSockets.js';
import type { HttpResponse, ReadFileError } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

App().get('/index.html', (res: HttpResponse) => {
    let aborted = false;
    res.onAborted(() => {
        aborted = true;
    });
    readFile('/srv/www/index.html', 64 * 1024, (error, data, stat) => {
        type Failure = Expect<Equal<typeof error, ReadFileError | null>>;
        type Bytes = Expect<Equal<typeof data, ArrayBuffer | undefined>>;
        type Numbers = Expect<Equal<typeof stat, number[] | undefined>>;
        if (aborted) return;
        res.cork(() => {
            if (error !== null) {
                res.writeStatus(error.code === 'ENOENT' ? '404 Not Found' : '500 Internal Server Error').end(`${error.syscall} ${error.errno}`);
            } else if (data !== undefined && stat !== undefined) {
                res.writeHeader('Last-Modified', new Date(stat[11]).toUTCString()).end(data);
            } else {
                res.writeStatus('404 Not Found').end();
            }
        });
    }, () => {
        if (!aborted) res.cork(() => res.writeStatus('404 Not Found').end());
    });
});
