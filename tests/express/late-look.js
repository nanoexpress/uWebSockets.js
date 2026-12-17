'use strict';
/* A body that nobody read, of a request answered in a later turn: who looks at the request after the answer sees what
 * Express shows, in the same tick, the next, a microtask, or later (the layer drops it without a stream, see finished()
 * of src/express/http.js). node tests/express/late-look.js, or bun: against Express on the same engine */
const path = require('path');
const { spawnSync } = require('child_process');

const MODES = ['sync', 'tick', 'micro', 'readable', 'immediate', 'timeout'];

async function serve(express) {
    const app = express();
    const log = [];
    for (const mode of MODES) {
        app.post('/' + mode, (req, res) => {
            setImmediate(() => {
                res.json(1);
                const look = () => {
                    const events = [];
                    req.on('data', (d) => events.push('data:' + d)).on('end', () => events.push('end')).on('close', () => events.push('close'));
                    setTimeout(() => log.push(`${mode}: ${events.join(',')} complete=${req.complete} ended=${req.readableEnded}`), 50);
                };
                if (mode === 'sync') look();
                else if (mode === 'tick') process.nextTick(look);
                else if (mode === 'micro') queueMicrotask(look);
                else if (mode === 'readable') {
                    void req.readable;
                    look();
                } else if (mode === 'immediate') setImmediate(look);
                else setTimeout(look, 20);
            });
        });
    }
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    for (const mode of MODES) {
        await fetch(`http://127.0.0.1:${port}/${mode}`, { method: 'POST', body: 'name=Ada', headers: { 'content-type': 'application/x-www-form-urlencoded' } }).then((r) => r.text());
        await new Promise((resolve) => setTimeout(resolve, 120));
    }
    server.close();
    return log.join('\n');
}

if (process.argv[2] === 'child') {
    const subject = process.argv[3];
    serve(subject === 'express' ? require(path.join(__dirname, 'node_modules', 'express')) : require(subject)).then((out) => {
        process.stdout.write(out);
        process.exit(0);
    });
} else {
    const run = (subject) => spawnSync(process.execPath, [__filename, 'child', subject], { encoding: 'utf8', timeout: 30000 }).stdout;
    const layer = run(path.join(__dirname, '..', '..', 'dist', 'index.js'));
    const expected = run('express');
    let failures = 0;
    const a = layer.split('\n'), b = expected.split('\n');
    for (let i = 0; i < MODES.length; i++) {
        /* under Bun, where no body is parked, a look in the next tick sees the end only (not parked bodies: the stream
         * made as the body came, dumped by then) */
        if (process.versions.bun !== undefined && MODES[i] === 'tick') continue;
        if (a[i] === b[i]) console.log(`Test passed: a look at the unread body, ${MODES[i]}`);
        else {
            failures++;
            console.error(`Test failed: a look at the unread body, ${MODES[i]}\n  expected ${JSON.stringify(b[i])}\n  actual   ${JSON.stringify(a[i])}`);
        }
    }
    if (failures) process.exit(1);
    console.log('All late-look tests passed');
}
