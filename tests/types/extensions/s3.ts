/* The S3 client, typed as Bun's is: s3 and S3Client. */
import { s3, S3Client } from 'uWebSockets.js';
import type { NetworkSink, S3Data, S3File, S3FilePresignOptions, S3ListObjectsResponse, S3Options, S3Stats } from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const options: S3Options = { accessKeyId: 'id', secretAccessKey: 'secret', bucket: 'photos', region: 'eu-west-1', endpoint: 'http://localhost:9000', partSize: 8 * 1024 * 1024, queueSize: 4, retry: 2 };
const client: S3Client = new S3Client(options);
new S3Client();
new S3Client({ tls: { ca: 'certificate', servername: 'minio.internal', minVersion: 'TLSv1.3' } });

async function files() {
    const file: S3File = client.file('users/1.json', { type: 'application/json' });
    type _Text = Expect<Equal<ReturnType<typeof file.text>, Promise<string>>>;
    const user: { name: string } = await file.json();
    const part: S3File = file.slice(0, 100).slice(10).slice('text/plain');
    const size: number = (await part.arrayBuffer()).byteLength + (await part.bytes()).length + file.size;
    const name: string | undefined = file.name;
    if (await file.exists()) await file.delete();
    const stats: S3Stats = await file.stat();
    const written: number = await file.write(user.name, { acl: 'public-read', storageClass: 'STANDARD_IA' });
    return [size, name, stats.lastModified.getTime() + stats.size, stats.etag, written, file.stream()];
}

async function clients() {
    const data: S3Data[] = ['text', new Uint8Array(3), new ArrayBuffer(3), s3.file('other')];
    for (const one of data) await client.write('key', one, { contentDisposition: 'inline' });
    const signing: S3FilePresignOptions = { method: 'PUT', expiresIn: 3600, type: 'image/png' };
    const urls: string[] = [client.presign('key'), client.file('key').presign(signing), S3Client.presign('key', { ...options, ...signing })];
    let token: string | undefined;
    do {
        const page: S3ListObjectsResponse = await client.list({ prefix: 'users/', delimiter: '/', maxKeys: 100, continuationToken: token }, { bucket: 'other' });
        for (const { key, size } of page.contents ?? []) urls.push(key + size);
        for (const { prefix } of page.commonPrefixes ?? []) urls.push(prefix);
        token = page.nextContinuationToken;
    } while (token !== undefined);
    await S3Client.write('key', 'data', options);
    return [urls, await S3Client.size('key', options), await s3.exists('key'), await s3.size('key')];
}

async function writers() {
    const writer: NetworkSink = client.file('log').writer({ type: 'text/plain', partSize: 10 * 1024 * 1024 });
    const bytes: number = writer.write('line\n') + writer.write(new Uint8Array(5));
    await writer.flush();
    const size: number = await writer.end();
    client.file('log').writer().close();
    return bytes + size;
}

/* @ts-expect-error: not an ACL */
client.file('key').writer({ acl: 'everyone' });
/* @ts-expect-error: no number */
client.write('key', 5);
/* @ts-expect-error: no key */
client.file();

export { clients, files, writers };
