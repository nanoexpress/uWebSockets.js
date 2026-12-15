/* The frame of the checks of send.js and serve-static.js. `<engine> <check>.js <part>` runs one part
 * and prints its result as JSON on the last line; `<engine> <check>.js` runs every part in a process
 * of its own on the same engine (the parts resolve modules differently), prints one summary line and
 * exits non-zero on any difference. A test of the project's own suite that fails here counts only
 * when the reference passes it on the same engine. */

'use strict';

const { spawnSync } = require('child_process');

const ENGINE = process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;

function run(file, part) {
    const child = spawnSync(process.execPath, [file, part], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000 });
    const last = (child.stdout || '').trim().split('\n').pop();
    try {
        return JSON.parse(last);
    } catch {
        return { crashed: `${part} exited with ${child.status}${child.signal ? ' on ' + child.signal : ''}: ${(child.stdout || '').slice(-2000)}` };
    }
}

/* `parts`: { suite, 'suite-reference', express, differential, kernel }, each a function resolving to a result */
function check(name, file, parts) {
    const part = process.argv[2];
    if (part) {
        parts[part]().then((result) => {
            console.log(JSON.stringify(result));
            process.exit(0);
        }, (err) => {
            console.log(JSON.stringify({ crashed: `${part}: ${err.stack}` }));
            process.exit(1);
        });
        return;
    }
    const problems = [];
    const results = {};
    for (const key of Object.keys(parts)) {
        results[key] = run(file, key);
        if (results[key].crashed) problems.push(results[key].crashed);
    }
    const { suite, 'suite-reference': reference, express, differential, kernel } = results;
    const line = [];
    if (suite.failures) {
        const alsoReference = suite.failures.filter((title) => reference.failures && reference.failures.includes(title));
        const own = suite.failures.filter((title) => !alsoReference.includes(title));
        line.push(`suite ${suite.passes} passed, ${own.length} failed` +
            (alsoReference.length ? ` (+${alsoReference.length} the reference fails too)` : ''));
        for (const title of own) problems.push(`suite: ${title}`);
        for (const title of alsoReference) console.error(`  fails for the reference too: ${title}`);
    }
    if (express.failures) {
        line.push(`express ${express.passes} passed, ${express.failures.length} failed`);
        for (const title of express.failures) problems.push(`express: ${title}`);
    }
    if (kernel.failures) {
        line.push(`kernel ${kernel.passes} passed, ${kernel.failures.length} failed`);
        for (const failure of kernel.failures) problems.push(`kernel: ${failure}`);
    }
    if (differential.requests) {
        const statuses = Object.entries(differential.statuses).map(([status, n]) => `${status}:${n}`).join(' ');
        line.push(`differential ${differential.requests} requests (seed ${differential.seed}; ${statuses}) ${differential.failed} differ, ` +
            `${differential.aborts} aborted downloads ${differential.leak || 'leave no descriptor'}`);
        problems.push(...differential.differences, ...differential.errors);
        if (differential.leak) problems.push(differential.leak);
    }
    for (const problem of problems) console.error(problem);
    console.log(`${name} on ${ENGINE}: ${line.join('; ')} — ${problems.length ? 'FAIL' : 'OK'}`);
    process.exit(problems.length ? 1 : 0);
}

module.exports = { check };
