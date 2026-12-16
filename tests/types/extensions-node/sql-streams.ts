/* The streams of COPY, the bytes of raw(), and disposal, with Node's types. */
import { SQL } from 'uWebSockets.js';
import { Readable } from 'node:stream';

const db = new SQL(new URL('postgres://localhost/shop'));

async function main() {
    for await (const chunk of db`COPY users TO STDOUT`.readable()) process.stdout.write(chunk);
    const writer = db`COPY users FROM STDIN`.writable().getWriter();
    await writer.write('1\tAda\n');
    await writer.close();
    Readable.from(['2\tGrace\n']);

    const [row] = await db`SELECT 1`.raw();
    const bytes: Buffer | null | undefined = row?.[0];
    return bytes?.toString('hex');
}
main();

const dispose: () => Promise<void> = db[Symbol.asyncDispose];
db.reserve().then((reserved) => reserved[Symbol.dispose]());
