/* Presigned URLs used by others against the server that verifies them: curl and fetch, every method and option, an expired one,
 * a changed one, a wrong clock. with.sh runs it, on Node.js and on Bun; both print the same */
import { execFileSync } from 'node:child_process';
import { ctx as x } from './run.mjs';
setTimeout(() => process.exit(2), 60000).unref();
const curl = (url, ...args) => execFileSync('curl', ['-s', '-g', '--max-time', '10', '-o', '-', '-w', '|%{http_code}|%{content_type}|%header{content-disposition}', ...args, url]).toString().replace(/<RequestId>.*?<\/RequestId>|<HostId>.*?<\/HostId>|<\?xml.*?\?>\s*/g, '').replace(/^.*?<Code>(\w+)<\/Code>.*(?=\|\d+\|)/s, '$1');
const c = x.client(), bodies = [];
const show = (name, value) => console.log(name.padEnd(34), value);
for (const key of ['plain.txt', 'a b/ü+&?#%25.json', "q'(*)!~.txt", '日本/😀', 'a//b', 'x='.repeat(120)]) {
  const name = key.slice(0, 20);
  show('PUT ' + name, curl(c.presign(key, { method: 'PUT' }), '-X', 'PUT', '--data-binary', 'body of ' + name, '-H', 'Content-Type: text/plain'));
  show('GET ' + name, curl(c.presign(key)));
  show('GET by fetch', await fetch(c.file(key).presign({ expiresIn: 60 })).then(async (r) => r.status + ' ' + await r.text()));
  show('read by the client', await c.file(key).text());
  show('HEAD', curl(c.presign(key, { method: 'HEAD' }), '-I').split('\r\n')[0]);
  show('with type and disposition', curl(c.presign(key, { type: 'text/x-y', contentDisposition: 'attachment; filename="a b.txt"' })));
  show('DELETE where GET was signed', curl(c.presign(key), '-X', 'DELETE'));
  show('changed', curl(c.presign(key).replace(/Signature=./, (s) => s.slice(0, -1) + (s.endsWith('0') ? '1' : '0'))));
  show('DELETE', curl(c.presign(key, { method: 'DELETE' }), '-X', 'DELETE'));
  show('GET after it', curl(c.presign(key)));
}
const virtual = x.client({ endpoint: `http://bkt.s3.localhost:${x.GWP}`, virtualHostedStyle: true });
await virtual.write('v.txt', 'virtual'); show('virtual host', curl(virtual.presign('v.txt')));
show('wrong secret', curl(x.client({ secretAccessKey: 'no' }).presign('v.txt'))); show('wrong region', curl(x.client({ region: 'eu-1' }).presign('v.txt')));
const short = c.presign('v.txt', { expiresIn: 1 }); show('in time', curl(short)); await x.sleep(2300); show('expired', curl(short));
if (!x.isBun) {
  /* Bun has the clock of the system */
  const now = Date.now; for (const minutes of [-20, -5, 5, 20]) { Date.now = () => now() + minutes * 60000; show(`~clock ${minutes} minutes`, await x.client().file('v.txt').text().catch((e) => e.code + ': ' + e.message)); } Date.now = now;
  show('~after the clock was set right', await x.client().file('v.txt').text());
}
process.exit(0);
