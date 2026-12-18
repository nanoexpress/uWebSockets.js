/* The S3 client, s3 and S3Client, against a small S3 server of this file, which checks the signature of every request with code
 * of its own. On Bun the exports are Bun's client, and the same has to hold. Nothing has to be installed; the comparison with
 * Bun, request by request against a real server, is in tests/s3 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    delete process.env[name];
    delete process.env[name.toUpperCase()];
}
for (const name of Object.keys(process.env)) if (/^(S3|AWS)_/.test(name)) delete process.env[name];
const { s3, S3Client } = require('../dist/index.js');

const isBun = typeof Bun !== 'undefined';
const MIB = 1024 * 1024;
let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}
const failure = (promise) => promise.then((value) => ['no error', value], ({ name, code, message, path }) => [name, code, message, path]);

const ACCESS = 'AKIDEXAMPLE', SECRET = 'a/secret+key';
const objects = new Map(), uploads = new Map();
/* what the next requests get instead of an answer: [pattern of "METHOD /path?query", how often, (req, res) => ...] */
let rules = [];
const log = [];

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const percent = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* Signature Version 4 from the request as it arrived: null, or what is wrong */
function verify(req, url) {
    const query = [...url.searchParams].filter(([name]) => name !== 'X-Amz-Signature').map(([name, value]) => [percent(name), percent(value)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((pair) => pair.join('=')).join('&');
    const presigned = url.searchParams.has('X-Amz-Signature');
    const header = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization || '');
    if (!presigned && !header) return 'MissingSecurityHeader';
    const [credential, names, signature] = presigned ? ['X-Amz-Credential', 'X-Amz-SignedHeaders', 'X-Amz-Signature'].map((name) => url.searchParams.get(name)) : header.slice(1);
    const date = presigned ? url.searchParams.get('X-Amz-Date') : req.headers['x-amz-date'];
    const [id, day, region, service, end] = credential.split('/');
    if (id !== ACCESS) return 'InvalidAccessKeyId';
    const time = Date.UTC(date.slice(0, 4), date.slice(4, 6) - 1, date.slice(6, 8), date.slice(9, 11), date.slice(11, 13), date.slice(13, 15));
    if (presigned ? Date.now() > time + url.searchParams.get('X-Amz-Expires') * 1000 : Math.abs(Date.now() - time) > 900000) return 'RequestTimeTooSkewed';
    const headers = names.split(';').map((name) => `${name}:${Buffer.from(req.headers[name], 'latin1').toString().trim()}\n`).join('');
    const canonical = [req.method, url.pathname, query, headers, names, presigned ? 'UNSIGNED-PAYLOAD' : req.headers['x-amz-content-sha256']].join('\n');
    const text = ['AWS4-HMAC-SHA256', date, `${day}/${region}/${service}/${end}`, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
    const key = [region, service, end].reduce(hmac, hmac('AWS4' + SECRET, day));
    return hmac(key, text).toString('hex') === signature ? null : 'SignatureDoesNotMatch';
}

const xml = (text) => String(text).replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
const refuse = (res, status, code, message = code) => {
    res.statusCode = status;
    res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`);
};

function answer(req, res, body) {
    const url = new URL(req.url, 'http://' + req.headers.host);
    const wrong = verify(req, url);
    if (wrong) return refuse(res, 403, wrong);
    const query = url.searchParams;
    const [, bucket, name] = /^\/([^/]*)\/?(.*)$/s.exec(url.pathname);
    const key = decodeURIComponent(name);
    if (bucket !== 'bucket') return refuse(res, 404, 'NoSuchBucket');
    if (query.has('list-type')) {
        const start = query.get('continuation-token') || query.get('start-after') || '';
        const all = [...objects.keys()].sort().filter((key) => key.startsWith(query.get('prefix') || '') && key > start);
        const page = all.slice(0, Number(query.get('max-keys') || 1000));
        const more = page.length < all.length;
        return res.end(`<ListBucketResult><Name>bucket</Name><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${xml(page.at(-1))}</NextContinuationToken>` : ''}${page.map((key) => `<Contents><Key>${xml(key)}</Key><Size>${objects.get(key).body.length}</Size></Contents>`).join('')}</ListBucketResult>`);
    }
    if (query.has('uploads')) {
        const id = 'upload-' + (uploads.size + 1);
        uploads.set(id, { parts: new Map(), type: req.headers['content-type'] });
        return res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    const upload = uploads.get(query.get('uploadId'));
    if (query.has('uploadId') && !upload) return refuse(res, 404, 'NoSuchUpload');
    if (req.method === 'PUT') {
        const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
        if (upload) upload.parts.set(Number(query.get('partNumber')), { body, etag });
        else objects.set(key, { body, etag, type: req.headers['content-type'] });
        res.setHeader('ETag', etag);
        return res.end();
    }
    if (req.method === 'POST') {
        const parts = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g)].map(([, number, etag]) => upload.parts.get(Number(number))?.etag === etag.replaceAll('&quot;', '"') && upload.parts.get(Number(number)).body);
        if (parts.includes(false)) return refuse(res, 400, 'InvalidPart');
        objects.set(key, { body: Buffer.concat(parts), etag: '"whole"', type: upload.type });
        uploads.delete(query.get('uploadId'));
        return res.end('<CompleteMultipartUploadResult><ETag>"whole"</ETag></CompleteMultipartUploadResult>');
    }
    if (req.method === 'DELETE') {
        if (upload) uploads.delete(query.get('uploadId'));
        else objects.delete(key);
        res.statusCode = 204;
        return res.end();
    }
    const object = objects.get(key);
    if (!object) return refuse(res, 404, 'NoSuchKey', 'The specified key does not exist.');
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const part = range ? object.body.subarray(Number(range[1]), range[2] === '' ? undefined : Number(range[2]) + 1) : object.body;
    res.writeHead(range ? 206 : 200, { 'Content-Length': part.length, 'Content-Type': query.get('response-content-type') || object.type, ETag: object.etag, 'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT' });
    res.end(part);
}

const server = http.createServer((req, res) => {
    const body = [];
    req.on('error', () => {});
    req.on('data', (chunk) => body.push(chunk));
    req.on('end', () => {
        const line = `${req.method} ${req.url}`;
        log.push({ line, headers: req.headers, length: Buffer.concat(body).length });
        const rule = rules.find(([pattern, times]) => times > 0 && pattern.test(line));
        if (rule) {
            rule[1]--;
            return rule[2](req, res);
        }
        answer(req, res, Buffer.concat(body));
    });
});
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/* a client that does not answer must not hold the suites */
setTimeout(() => {
    console.error('Test failed: the test did not end');
    process.exit(1);
}, 60000).unref();

(async () => {
    const port = await listen(server);
    const options = { accessKeyId: ACCESS, secretAccessKey: SECRET, bucket: 'bucket', region: 'eu-1', endpoint: 'http://127.0.0.1:' + port };
    const client = new S3Client(options);

    check('s3 is an S3Client', s3 instanceof S3Client, true);
    for (const key of ['plain.txt', 'a b/ü+&?#%25.json', "q'(*)!~", 'deep/er/日本/😀']) {
        check(`write() gives the size (${key})`, await client.write(key, 'text of ' + key), Buffer.byteLength('text of ' + key));
        check(`and text() the object (${key})`, await client.file(key).text(), 'text of ' + key);
        check(`presign() for others (${key})`, await fetch(client.presign(key, { expiresIn: 60 })).then((response) => response.text()), 'text of ' + key);
    }
    await client.write('data.json', JSON.stringify({ a: [1, 'ü'] }));
    const file = client.file('data.json');
    check('name, bucket, type and size of a file nobody asked the server about', [file.name, file.bucket, file.type, String(file.size), file instanceof Blob], ['data.json', 'bucket', '', 'NaN', true]);
    check('json()', await file.json(), { a: [1, 'ü'] });
    check('bytes() and arrayBuffer()', [Buffer.from(await file.bytes()).toString(), Buffer.from(await file.arrayBuffer()).toString()], ['{"a":[1,"ü"]}', '{"a":[1,"ü"]}']);
    check('slice() asks for its range', [await file.slice(2, 5).text(), log.at(-1).headers.range], ['a":', 'bytes=2-4']);
    const stat = await file.stat();
    check('stat()', [stat.size, stat.etag.length, stat.type, stat.lastModified.toISOString()], [14, 34, 'application/json;charset=utf-8', '2015-10-21T07:28:00.000Z']);
    check('exists() and size()', [await client.exists('data.json'), await client.exists('nothing'), await client.size('data.json')], [true, false, 14]);
    for (const [name, data, size] of [['Buffer', Buffer.from('abc'), 3], ['ArrayBuffer', new ArrayBuffer(4), 4], ['Blob', new Blob(['ab', 'c']), 3], ['Response', new Response('body'), 4], ['file', client.file('data.json'), 14], ['nothing', '', 0]]) check('write() of ' + name, [await client.write('kind', data), objects.get('kind').body.length], [size, size]);
    check('type of a write', [await client.write('typed', 'x', { type: 'a/b' }), objects.get('typed').type], [1, 'a/b']);
    check('delete()', [await client.file('typed').delete(), await client.exists('typed')], [true, false]);
    check('a static function takes the options of a client', await S3Client.exists('data.json', options), true);

    /* errors */
    check('the error of a missing object', await failure(client.file('nothing').text()), ['S3Error', 'NoSuchKey', 'The specified key does not exist.', 'nothing']);
    check('the error of a wrong secret', (await failure(new S3Client({ ...options, secretAccessKey: 'other' }).file('plain.txt').text())).slice(0, 2), ['S3Error', 'SignatureDoesNotMatch']);
    check('the error without credentials', (await failure(new S3Client({ bucket: 'bucket', endpoint: options.endpoint }).file('a').text())).slice(0, 2), ['S3Error', 'ERR_S3_MISSING_CREDENTIALS']);
    const shown = (isBun ? Bun.inspect : require('util').inspect)([client, client.file('x'), client.file('x').slice(1)], { showHidden: true, depth: 9 });
    check('what inspect() shows has no secret', [shown.includes(SECRET), shown.includes(ACCESS), shown.includes('[REDACTED]')], [false, false, true]);

    /* listing */
    const pages = [];
    let token;
    for (let i = 0; i < 9; i++) objects.set(`list/${i}&<`, { body: Buffer.alloc(i), etag: '"x"' });
    do {
        const page = await client.list({ prefix: 'list/', maxKeys: 4, continuationToken: token });
        pages.push(page.contents.map(({ key, size }) => key + size));
        token = page.nextContinuationToken;
    } while (token !== undefined && pages.length < 9);
    check('list() page by page', pages.map((page) => page.length).concat(pages[2]), [4, 4, 1, 'list/8&<8']);
    check('list() of nothing', await client.list({ prefix: 'none/' }), { name: 'bucket', isTruncated: false, keyCount: 0 });

    /* large objects: in parts, whole, as a stream */
    const large = crypto.randomBytes(12 * MIB + 5);
    const writer = client.file('large').writer({ type: 'x/large' });
    for (let at = 0; at < large.length; at += 700001) writer.write(large.subarray(at, at + 700001));
    check('writer().end()', await writer.end(), large.length);
    check('the parts make the object', [large.equals(objects.get('large').body), objects.get('large').type, uploads.size], [true, 'x/large', 0]);
    const chunks = [];
    for await (const chunk of client.file('large').stream()) chunks.push(chunk);
    check('stream()', large.equals(Buffer.concat(chunks)), true);
    check('bytes() of a large object', large.equals(Buffer.from(await client.file('large').bytes())), true);
    check('write() of a stream', [await client.write('copy', client.file('large').stream()), large.equals(objects.get('copy').body)], [large.length, true]);
    const small = client.file('small').writer();
    small.write('in one ');
    small.write('request');
    log.length = 0;
    check('a small writer() is one PUT', [await small.end(), objects.get('small').body.toString(), log.length], [14, 'in one request', 1]);

    /* faults */
    const status = (code, name) => (req, res) => refuse(res, code, name);
    rules = [[/partNumber=2/, 1, status(503, 'SlowDown')]];
    const again = client.file('again').writer();
    again.write(large);
    check('a part that fails once is sent again', [await again.end(), large.equals(objects.get('again').body)], [large.length, true]);
    rules = [[/partNumber=2/, 9, status(403, 'AccessDenied')]];
    const broken = client.file('broken').writer({ retry: 1 });
    broken.write(large);
    check('a part that fails for good fails the upload', (await failure(broken.end())).slice(0, 2), ['S3Error', 'AccessDenied']);
    for (let i = 0; i < 100 && uploads.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    check('and leaves nothing on the server', [uploads.size, objects.has('broken')], [0, false]);
    /* Twice: once a kept connection may take, once is not counted */
    rules = [[/partNumber=2/, 2, (req) => req.socket.destroy()]];
    const dropped = client.file('dropped').writer({ retry: 0 });
    dropped.write(large);
    check('a part whose connection drops is sent once more without counting that, as in Bun', [await dropped.end().catch((e) => e.code), objects.has('dropped') && large.equals(objects.get('dropped').body)], [large.length, true]);
    rules = [];
    const characters = client.file('characters').writer();
    check("write() returns the length of a string, as in Bun, and the bytes of the rest", [characters.write('ü'), characters.write(Buffer.from('ü'))], [1, 2]);
    await characters.end();
    check('a source that fails fails the upload', (await failure(client.write('source', new ReadableStream({ pull() { throw new RangeError('broke'); } })))).slice(0, 3), ['RangeError', null, 'broke'].map((value) => value ?? undefined));
    rules = [[/GET/, 1, (req, res) => req.socket.destroy()]];
    await client.exists('plain.txt');
    check('a kept connection that closes is no error', await client.file('plain.txt').text(), 'text of plain.txt');
    rules = [[/GET/, 1, (req, res) => { res.writeHead(200, { 'Content-Length': 100 }); res.write('too short'); setTimeout(() => req.socket.destroy(), 20); }]];
    check('a body that ends too early is one', (await failure(client.file('plain.txt').text())).slice(0, 2), ['S3Error', 'ConnectionClosed']);
    const elsewhere = [];
    const other = http.createServer((req, res) => { elsewhere.push(req.headers); res.end('from elsewhere'); });
    const otherPort = await listen(other);
    rules = [[/GET/, 1, (req, res) => { res.writeHead(307, { Location: `http://127.0.0.1:${otherPort}/x` }); res.end(); }]];
    check('a redirect is followed, without the signature', [await client.file('plain.txt').text(), 'authorization' in elsewhere[0]], ['from elsewhere', false]);
    rules = [];
    check('1000 at once', (await Promise.all(Array.from({ length: 1000 }, () => client.file('plain.txt').text()))).every((text) => text === 'text of plain.txt'), true);

    if (!isBun) {
        /* the example of "Authenticating Requests: Using Query Parameters" in the documentation of Amazon S3 */
        const { now } = Date;
        Date.now = () => Date.UTC(2013, 4, 24);
        const example = new S3Client({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', bucket: 'examplebucket', endpoint: 'https://examplebucket.s3.amazonaws.com', virtualHostedStyle: true }).presign('test.txt');
        Date.now = now;
        check('the presigned URL of the documentation of AWS', new URL(example).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');

        /* TLS is verified; a client can have an authority of its own */
        const read = (name) => fs.readFileSync(path.join(__dirname, 'tls', name));
        let reached = 0;
        const secure = https.createServer({ key: read('a.test-key.pem'), cert: read('a.test.pem') }, (req, res) => { reached++; res.end('secure'); });
        const endpoint = 'https://127.0.0.1:' + await listen(secure);
        const refused = await failure(new S3Client({ ...options, endpoint }).file('a').text());
        check('a certificate of nobody we know is refused before a request is sent', [refused[0], reached], ['S3Error', 0]);
        check('a certificate for another host as well', [(await failure(new S3Client({ ...options, endpoint, tls: { ca: read('ca.pem') } }).file('a').text())).slice(0, 2), reached], [['S3Error', 'ERR_TLS_CERT_ALTNAME_INVALID'], 0]);
        check('the option tls', await new S3Client({ ...options, endpoint, tls: { ca: read('ca.pem'), servername: 'a.test' } }).file('a').text(), 'secure');

        /* a stream nobody reads does not fill the memory */
        let sent = 0;
        rules = [[/GET/, 1, (req, res) => {
            const chunk = Buffer.alloc(MIB);
            res.writeHead(200, { 'Content-Length': 1024 * MIB });
            const more = () => { while (!res.destroyed) { sent++; if (!res.write(chunk)) return res.once('drain', more); } };
            more();
        }]];
        const reader = client.file('endless').stream().getReader();
        await reader.read();
        await new Promise((resolve) => setTimeout(resolve, 300));
        check('a stream that is not read on holds the server back', sent < 64, true);
        await reader.cancel();
    }
    process.exitCode = failures ? 1 : 0;
    console.log(failures ? `${failures} tests failed` : 'All tests passed');
    process.exit();
})();
