/* The S3 client with the types of Node.js: a file is a Blob, and streams go in and out. */
import { openAsBlob } from 'node:fs';
import { S3Client } from 'uWebSockets.js';

export async function copies(client: S3Client) {
    const blob: Blob = client.file('key');
    let size = blob.size;
    for await (const chunk of client.file('key').stream()) size += chunk.length;
    await client.write('a', await openAsBlob('file'));
    await client.write('b', client.file('key').stream());
    await client.write('c', new Response('text'));
    await client.write('d', await fetch('http://localhost'));
    await client.write('e', Buffer.from('bytes'));
    const form: FormData = await client.file('form', { type: 'application/x-www-form-urlencoded' }).formData();
    return [size, form.get('name')];
}
