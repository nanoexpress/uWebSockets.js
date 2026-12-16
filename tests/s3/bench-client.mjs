/* One client of S3 for bench.mjs: reads "<operation> <times>" lines, does that, and answers with wall time, CPU time of the
 * process (all its threads) and its memory. node|bun bench-client.mjs uws|aws|s3mini */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const endpoint = `http://127.0.0.1:${process.env.S3_PORT}`;
const bucket = 'bkt', region = 'us-east-1', accessKeyId = 'AKIDTEST', secretAccessKey = 'SECRETtestKEY/+x';
const text = 'x'.repeat(1000);
const large = new Uint8Array(4 * 1024 * 1024).fill(120);
/* 1 GB unless told otherwise */
const GB = +process.env.LARGE || 1024 ** 3, piece = new Uint8Array(65536).fill(120);
/* Where the packages that are compared are installed */
const packages = process.env.CLIENTS && createRequire(process.env.CLIENTS + '/');

/* The large object, made as it is asked for */
function source() {
    let left = GB;
    return new ReadableStream({
        pull(controller) {
            controller.enqueue(piece.slice());
            if ((left -= piece.length) <= 0) controller.close();
        }
    }, { highWaterMark: 0 });
}
async function drain(stream) {
    let size = 0;
    for await (const chunk of stream) size += chunk.length;
    if (size !== GB) throw new Error('read ' + size);
}

const makers = {
    uws() {
        const { S3Client } = process.versions.bun ? Bun : createRequire(import.meta.url)('../../src/s3.js');
        const s3 = new S3Client({ endpoint, bucket, region, accessKeyId, secretAccessKey });
        return {
            presign: key => s3.presign(key), put: (key, data) => s3.write(key, data),
            get: key => s3.file(key).text(), bytes: key => s3.file(key).bytes(),
            exists: key => s3.exists(key), stat: key => s3.stat(key), list: prefix => s3.list({ prefix, maxKeys: 100 }),
            up: key => s3.write(key, new Response(source())), down: key => drain(s3.file(key).stream()), delete: key => s3.delete(key)
        };
    },
    async aws() {
        const A = packages('@aws-sdk/client-s3'), { Upload } = packages('@aws-sdk/lib-storage'), { Readable } = await import('node:stream');
        const { getSignedUrl } = packages('@aws-sdk/s3-request-presigner');
        const s3 = new A.S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, maxAttempts: 1 });
        const Bucket = bucket;
        console.warn = () => {}; // lib-storage gives one for each part
        return {
            presign: Key => getSignedUrl(s3, new A.GetObjectCommand({ Bucket, Key })),
            put: (Key, Body) => s3.send(new A.PutObjectCommand({ Bucket, Key, Body })),
            get: async Key => (await s3.send(new A.GetObjectCommand({ Bucket, Key }))).Body.transformToString(),
            bytes: async Key => (await s3.send(new A.GetObjectCommand({ Bucket, Key }))).Body.transformToByteArray(),
            exists: Key => s3.send(new A.HeadObjectCommand({ Bucket, Key })), stat: Key => s3.send(new A.HeadObjectCommand({ Bucket, Key })),
            list: Prefix => s3.send(new A.ListObjectsV2Command({ Bucket, Prefix, MaxKeys: 100 })),
            up: Key => new Upload({ client: s3, params: { Bucket, Key, Body: Readable.fromWeb(source()) } }).done(),
            down: async Key => drain((await s3.send(new A.GetObjectCommand({ Bucket, Key }))).Body),
            delete: Key => s3.send(new A.DeleteObjectCommand({ Bucket, Key }))
        };
    },
    async s3mini() {
        const { S3mini } = await import(process.env.CLIENTS + '/node_modules/s3mini/dist/index.mjs');
        const s3 = new S3mini({ endpoint: `${endpoint}/${bucket}`, region, accessKeyId, secretAccessKey });
        return {
            presign: key => s3.getPresignedUrl('GET', key), put: (key, data) => s3.putObject(key, data),
            get: key => s3.getObject(key), bytes: key => s3.getObjectArrayBuffer(key),
            exists: key => s3.objectExists(key), list: prefix => s3.listObjects('/', prefix, 100),
            down: async key => drain((await s3.getObjectResponse(key)).body), delete: key => s3.deleteObject(key)
        };
    }
};

const name = process.argv[2], client = await makers[name]();
const many = (n, at, f) => { let i = 0; return Promise.all(Array.from({ length: at }, async () => { while (i < n) await f(i++); })); };
const own = process.pid + '/';
const operations = {
    presign: n => many(n, 1, i => client.presign('dir/key-' + i)),
    'write 1 kB': n => many(n, 1, i => client.put(own + i % 100, text)),
    'read 1 kB': n => many(n, 1, () => client.get('small')),
    'write 4 MiB': n => many(n, 1, () => client.put(own + 'large', large)),
    'read 4 MiB': n => many(n, 1, () => client.bytes('large')),
    exists: n => many(n, 1, () => client.exists('small')),
    stat: client.stat && (n => many(n, 1, () => client.stat('small'))),
    'list 100': n => many(n, 1, () => client.list('list/')),
    'write 1 kB, 64 at once': n => many(n, 64, i => client.put(own + i % 100, text)),
    'read 1 kB, 64 at once': n => many(n, 64, () => client.get('small')),
    'up 1 GB': client.up && (n => many(n, 1, () => client.up('up'))),
    'down 1 GB': n => many(n, 1, () => client.down('gb')),
    /* For the memory table */
    idle: () => client.exists('small'),
    '1000 small': async n => { for (let i = 0; i < n; i++) { await client.put(own + i, text + i); if ((await client.get(own + i)).length !== (text + i).length) throw new Error('wrong'); } },
    '1000 at once': n => Promise.all(Array.from({ length: n }, () => client.bytes('64k'))),
    prepare: async () => {
        await client.put('small', text); await client.put('large', large); await client.put('64k', large.slice(0, 65536));
        for (let i = 0; i < 100; i++) await client.put('list/' + i, '');
    },
    'prepare 1 GB': () => client.up('gb')
};

const memory = () => {
    const status = readFileSync('/proc/self/status', 'utf8'), kb = field => +new RegExp(field + ':\\s+(\\d+)').exec(status)[1];
    return { rss: kb('VmRSS') / 1024, peak: kb('VmHWM') / 1024 };
};

for await (const line of createInterface({ input: process.stdin })) {
    const [, operation, n] = /^(.*) (\d+)$/.exec(line);
    if (!operations[operation]) { console.log('null'); continue; }
    const cpu = process.cpuUsage(), start = performance.now();
    let error;
    try { await operations[operation](+n); } catch (e) { error = String(e.message ?? e); }
    const wall = performance.now() - start, { user, system } = process.cpuUsage(cpu);
    console.log(JSON.stringify({ wall: wall * 1000 / n, cpu: (user + system) / n, error, ...memory() }));
}
process.exit();
