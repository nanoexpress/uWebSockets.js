/* Files that browsers keep, and that are compressed beforehand: the options `cache` and `precompressed` of express.static()
 * and res.sendFile(), which Express does not have.
 * Reload http://localhost:9001/ with the network panel of the browser open, or:
 *
 *   curl -I localhost:9001/assets/app.3f9a1c.js   max-age=31536000, immutable: never asked for again
 *   curl -I -H 'Accept-Encoding: br' localhost:9001/assets/app.3f9a1c.js   the same file as app.3f9a1c.js.br
 *   curl -I localhost:9001/                       no-cache, and an ETag: asked for each time, 304 while it is the same
 */

import express from '../dist/index.mjs';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
const port = 9001;

/* What a bundler leaves: assets whose names change with their content, and a page with a fixed name that has them */
const dist = mkdtempSync(join(tmpdir(), 'file-cache-example-'));
mkdirSync(join(dist, 'assets'));
const script = 'document.body.append("Hello from a file that is never asked for again");\n';
writeFileSync(join(dist, 'assets', 'app.3f9a1c.js'), script);
writeFileSync(join(dist, 'assets', 'app.3f9a1c.js.br'), brotliCompressSync(script));
writeFileSync(join(dist, 'index.html'), '<!DOCTYPE html><title>Files in caches</title><body><script src="/assets/app.3f9a1c.js"></script>\n');
writeFileSync(join(dist, 'report.txt'), 'Yours alone\n');

const app = express();

app.use('/assets', express.static(join(dist, 'assets'), { cache: 'immutable', precompressed: true }));
/* The page is asked for each time, so the next deployment, with other assets in it, shows at once */
app.use(express.static(dist, { cache: true }));

/* For one user: their browser keeps it for ten minutes, a CDN does not */
app.get('/my/report', (req, res) => {
  res.sendFile(join(dist, 'report.txt'), { cache: { private: true, maxAge: '10m' } });
});

app.listen(port, () => {
  console.log('Listening to port ' + port);
});
