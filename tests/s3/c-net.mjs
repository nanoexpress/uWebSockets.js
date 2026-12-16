/* What a server and a network do to one request: statuses, redirects, lengths that lie, chunks, compression, cuts */
import zlib from 'node:zlib';
const all = {};
const P = +process.env.STUB_PORT;
const ERR = '<?xml version="1.0"?><Error><Code>Custom</Code><Message>said so</Message></Error>';
const OPS = {
  get: (c) => c.file('n/k').text(), bytes: (c) => c.file('n/k').bytes(), range: (c) => c.file('n/k').slice(2, 5).text(),
  stream: async (c) => { let s = ''; for await (const p of c.file('n/k').stream()) s += Buffer.from(p).toString('latin1'); return s; },
  exists: (c) => c.exists('n/k'), size: (c) => c.size('n/k'), stat: (c) => c.stat('n/k'), delete: (c) => c.delete('n/k'),
  put: (c) => c.write('n/k', 'hello'), putbig: (c) => c.write('n/k', Buffer.alloc(300000, 'q')), putstream: (c) => c.write('n/k', new Blob(['hello']).stream())
};
const settled = async (x, op, options) => { try { return [await OPS[op](x.client(options))]; } catch (e) { return [e]; } };
const run = (op, answer, times = -1) => async (x) => { await x.rules({ times, answer }); return settled(x, op); };

for (const status of [200, 201, 202, 204, 206, 304, 400, 403, 404, 405, 409, 412, 416, 429, 500, 501, 502, 503, 504, 599]) for (const op of Object.keys(OPS)) for (const [n, body] of [['plain', 'text'], ['xml', ERR], ['empty', '']]) {
  if (n !== 'xml' && !/get|exists|put$|delete/.test(op)) continue;
  all[`status ${status} ${n} ${op}`] = run(op, { status, body });
}
for (const op of ['get', 'stream', 'put', 'exists', 'delete', 'putstream']) all[`once 500 ${op}`] = run(op, { status: 500, body: ERR }, 1);

const LOCATIONS = { relative: '/bkt/n/other', dots: '../n/../m/k?x=1#frag', same: `http://127.0.0.1:${P}/bkt/n/other`, query: '?a=b c', host: `http://localhost:${P}/bkt/n/other`, empty: '', ftp: 'ftp://127.0.0.1/x', bad: 'http://[', noscheme: `//localhost:${P}/z`, user: `http://u:p@localhost:${P}/z`, refused: 'http://127.0.0.1:9/z', loop: '/bkt/n/k' };
for (const status of [300, 301, 302, 303, 304, 305, 307, 308]) for (const op of ['get', 'exists', 'delete', 'put', 'range', 'stream', 'putstream']) for (const [n, Location] of Object.entries(LOCATIONS)) {
  if (status !== 302 && status !== 307 && !/relative|host/.test(n)) continue;
  all[`redirect ${status} ${n} ${op}`] = async (x) => { await x.rules({ times: 1, answer: { status, headers: { Location } } }, { answer: { status: 200, body: 'final answer' } }); return settled(x, op, { sessionToken: 'tok', requestPayer: true, acl: 'private' }); };
}
all['redirect no location'] = run('get', { status: 302, body: 'q' });
all['redirect for ever'] = async (x) => { await x.rules({ answer: { status: 302, headers: { Location: '/again' } } }); const r = await settled(x, 'get'); const n = (await x.take()).filter((q) => q.method).length; return [r, n]; };
all['redirect with a body'] = async (x) => { await x.rules({ times: 1, answer: { status: 302, body: 'moved', headers: { Location: '/x' } } }, { answer: { status: 200, body: 'ok' } }); return settled(x, 'get'); };

const H = (h, b = '') => 'HTTP/1.1 200 OK\r\n' + h + '\r\n' + b;
const CHUNKED = 'Transfer-Encoding: chunked\r\n';
const RAW = {
  short: [H('Content-Length: 10\r\n', 'abc'), 1], long: [H('Content-Length: 3\r\n', 'abcdef')], nolength: [H('', 'until the end'), 1], nolengthempty: [H(''), 1], closehdr: [H('Connection: close\r\nContent-Length: 3\r\n', 'abc'), 1], http10: ['HTTP/1.0 200 OK\r\n\r\nold', 1], http10len: ['HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nold', 1],
  chunked: [H(CHUNKED, '3\r\nabc\r\n2;x=y\r\nde\r\n0\r\n\r\n')], chunkedcase: [H('transfer-encoding: CHUNKED\r\n', 'A\r\n0123456789\r\n0\r\n\r\n')], trailers: [H(CHUNKED, '3\r\nabc\r\n0\r\nX-A: b\r\n\r\n')], chunkbad: [H(CHUNKED, 'zz\r\nabc\r\n0\r\n\r\n'), 1], chunkcut: [H(CHUNKED, '5\r\nab'), 1], chunknolast: [H(CHUNKED, '3\r\nabc\r\n'), 1], chunkover: [H(CHUNKED, '3\r\nabcdef\r\n0\r\n\r\n'), 1], chunkhuge: [H(CHUNKED, 'FFFFFFFFFFFFFFFFFF\r\nabc'), 1], chunklen: [H('Content-Length: 99\r\n' + CHUNKED, '3\r\nabc\r\n0\r\n\r\n')], gzipchunked: [H('Transfer-Encoding: gzip, chunked\r\n', '3\r\nabc\r\n0\r\n\r\n'), 1],
  len2: [H('Content-Length: 3\r\nContent-Length: 3\r\n', 'abc')], len2bad: [H('Content-Length: 3\r\nContent-Length: 5\r\n', 'abc'), 1], lenneg: [H('Content-Length: -1\r\n', 'abc'), 1], lentext: [H('Content-Length: abc\r\n', 'abc'), 1], lenplus: [H('Content-Length: +3\r\n', 'abc'), 1], lenempty: [H('Content-Length: \r\n', 'abc'), 1], lenlist: [H('Content-Length: 3, 3\r\n', 'abc'), 1], len0: [H('Content-Length: 0\r\n')], lenhuge: [H('Content-Length: 99999999999999999999\r\n', 'abc'), 1],
  garbage: ['hello\r\n\r\n', 1], nothing: ['', 1], half: ['HTTP/1.1 200', 1], nohead: ['HTTP/1.1 200 OK\r\nX: y\r\n', 1], noreason: ['HTTP/1.1 200\r\nContent-Length: 1\r\n\r\nx'], status99: ['HTTP/1.1 99 X\r\nContent-Length: 1\r\n\r\nx', 1], status1000: ['HTTP/1.1 1000 X\r\nContent-Length: 1\r\n\r\nx', 1], http2: ['HTTP/2.0 200 OK\r\nContent-Length: 1\r\n\r\nx', 1], lf: ['HTTP/1.1 200 OK\nContent-Length: 1\n\nx', 1],
  fold: [H('X: a\r\n b\r\nContent-Length: 1\r\n', 'x'), 1], nocolon: [H('nocolon\r\nContent-Length: 1\r\n', 'x'), 1], spacename: [H('Content-Length : 1\r\n', 'x'), 1], continue: ['HTTP/1.1 100 Continue\r\n\r\n' + H('Content-Length: 2\r\n', 'ok')], early: ['HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n' + H('Content-Length: 2\r\n', 'ok')], upgrade: ['HTTP/1.1 101 Switching\r\nUpgrade: x\r\n\r\n', 1], bighead: [H('X-Big: ' + 'a'.repeat(20000) + '\r\nContent-Length: 2\r\n', 'ok')], manyheads: [H('X-H: y\r\n'.repeat(100) + 'Content-Length: 2\r\n', 'ok')]
};
for (const [n, [raw, close]] of Object.entries(RAW)) for (const op of ['get', 'stream', 'stat', 'put']) {
  if ((op === 'stat' || op === 'put') && /chunk|fold|big|many|http10/.test(n)) continue;
  all[`raw ${n} ${op}`] = run(op, { raw, close });
}
all['raw split'] = run('get', { raw: [...H('Content-Length: 5\r\n', 'hello')], gap: 1 });
all['raw split chunked'] = run('get', { raw: [...H(CHUNKED, '3\r\nabc\r\n2\r\nde\r\n0\r\nA: b\r\n\r\n')], gap: 1 });

const TEXT = 'compress me '.repeat(1000);
const ZIPPED = { gzip: zlib.gzipSync(TEXT), deflate: zlib.deflateSync(TEXT), br: zlib.brotliCompressSync(TEXT), zstd: zlib.zstdCompressSync(TEXT), 'x-gzip': zlib.gzipSync(TEXT), identity: Buffer.from(TEXT), 'gzip, identity': zlib.gzipSync(TEXT), GZIP: zlib.gzipSync(TEXT), unknown: Buffer.from('as it is'), 'gzip, br': Buffer.from('compressed twice'), deflateraw: zlib.deflateRawSync(TEXT) };
const answer = (head, body) => Buffer.concat([Buffer.from(`HTTP/1.1 ${head}\r\n\r\n`), body]).toString('latin1');
for (const [n, body] of Object.entries(ZIPPED)) for (const op of ['get', 'stream']) {
  const head = '200 OK\r\nContent-Encoding: ' + n.replace('raw', '');
  all[`encoding ${n} ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: ${body.length}`, body) });
  if (!/^(gzip|br|zstd|deflate)$/.test(n)) continue;
  all[`encoding ${n} cut ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: ${body.length - 9}`, body.subarray(0, -9)) });
  all[`encoding ${n} wrong ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: 5`, Buffer.from('plain')) });
  all[`encoding ${n} empty ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: 0`, Buffer.alloc(0)) });
  all[`encoding ${n} more behind ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: ${body.length + 4}`, Buffer.concat([body, Buffer.from('more')])) });
  all[`encoding ${n} twice ${op}`] = run(op, { raw: answer(`${head}\r\nContent-Length: ${2 * body.length}`, Buffer.concat([body, body])) });
  all[`encoding ${n} chunked ${op}`] = run(op, { raw: answer(`${head}\r\nTransfer-Encoding: chunked`, Buffer.concat([Buffer.from(body.length.toString(16) + '\r\n'), body, Buffer.from('\r\n0\r\n\r\n')])) });
}
for (const [e, zip] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync]]) all['encoding error ' + e] = run('get', { raw: answer(`404 No\r\nContent-Encoding: ${e}\r\nContent-Length: ${zip(ERR).length}`, zip(ERR)) });

for (const op of ['get', 'exists', 'put', 'putbig', 'delete', 'stream', 'putstream']) {
  all[`drop always ${op}`] = run(op, { drop: 1 });
  all[`drop once ${op}`] = run(op, { drop: 1 }, 1);
  all[`drop kept ${op}`] = async (x) => { await x.client().write('n/k', 'kept'); await x.sleep(20); await x.take(); await x.rules({ times: 1, answer: { drop: 1 } }); return settled(x, op); };
  all[`answer early ${op}`] = run(op, { early: 1, status: 403, body: ERR });
}
all['reuse'] = async (x) => { const c = x.client(); await c.write('n/k', 'v'); await x.take(); for (let i = 0; i < 5; i++) await c.file('n/k').text(); return new Set((await x.take()).filter((q) => q.method).map((q) => q.conn)).size; };
all['refused'] = async (x) => { const o = []; for (const op of ['get', 'stream', 'exists', 'put', 'delete']) o.push(await settled(x, op, { endpoint: 'http://127.0.0.1:9' })); return o; };
all['no such host'] = (x) => settled(x, 'get', { endpoint: 'http://no-such-host.invalid' });
all['stat types'] = async (x) => { await x.rules({ answer: { status: 200, headers: { 'Content-Type': 'Text/HTML; Charset=X', ETag: '"q"', 'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT' } } }); return x.client().stat('n/k'); };
for (const [n, headers] of Object.entries({ nodate: {}, baddate: { 'Last-Modified': 'yesterday' }, notag: { 'Content-Type': 'a/b' }, spaces: { ETag: '   "x"  ' } })) all['stat ' + n] = async (x) => { await x.rules({ answer: { status: 200, headers } }); return x.client().stat('n/k'); };
export default all;
