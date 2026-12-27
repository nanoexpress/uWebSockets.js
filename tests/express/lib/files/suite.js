/* Runs test files of another project with mocha. The project is cloned at its release tag into a
 * scratch folder outside the repository (EXPRESS_SUITES_DIR, else the temp folder) and never edited:
 * only the module resolution around it is adapted. */

'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const TESTS = path.join(__dirname, '..', '..');
const SCRATCH = process.env.EXPRESS_SUITES_DIR || path.join(os.tmpdir(), 'uws-express-suites');

/* the checkout of github.com/<repo> at <tag>, cloned on first use */
function fetchSuite(repo, tag) {
    const dir = path.join(SCRATCH, `${repo.replace('/', '-')}-${tag}`);
    if (fs.existsSync(dir)) return dir;
    fs.mkdirSync(SCRATCH, { recursive: true });
    const partial = `${dir}.${process.pid}`;
    execFileSync('git', ['-c', 'advice.detachedHead=false', 'clone', '-q', '--depth', '1', '--branch', tag,
        `https://github.com/${repo}.git`, partial], { stdio: ['ignore', 'ignore', 'inherit'] });
    try {
        fs.renameSync(partial, dir);
    } catch (err) {
        /* another run cloned it first */
        fs.rmSync(partial, { recursive: true, force: true });
        if (!fs.existsSync(dir)) throw err;
    }
    return dir;
}

/* From the files in <suite>/test, '..' is `subject` and what the project does not provide comes from
 * tests/express/node_modules; from the installed express, the names in `replace` are the given files */
function resolveAround(suite, subject, replace) {
    const tests = path.join(suite, 'test');
    const express = path.dirname(require.resolve('express/package.json', { paths: [TESTS] }));
    const resolveFilename = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, ...rest) {
        const from = parent && parent.filename ? parent.filename : '';
        if (from.startsWith(tests + path.sep)) {
            if ((request === '..' || request === '../') && path.dirname(from) === tests) return subject;
            try {
                return resolveFilename.call(this, request, parent, ...rest);
            } catch {
                return require.resolve(request, { paths: [TESTS] });
            }
        }
        if (from.startsWith(express + path.sep) && Object.hasOwn(replace, request)) return replace[request];
        return resolveFilename.call(this, request, parent, ...rest);
    };
}

/* Runs `files` (relative to `suite`) with `suite` as the working directory, as the project's own
 * test script does; resolves to { passes, pending, failures: [title and error] } */
function runMocha(suite, files, options) {
    const Mocha = require(require.resolve('mocha', { paths: [TESTS] }));
    const result = { passes: 0, pending: 0, failures: [] };
    class Collect {
        constructor(runner) {
            runner.on('pass', () => result.passes++);
            runner.on('pending', () => result.pending++);
            runner.on('fail', (test, err) => result.failures.push(`${test.fullTitle()}: ${err && err.message}`));
        }
    }
    process.chdir(suite);
    const mocha = new Mocha({ reporter: Collect, checkLeaks: true, ...options });
    for (const file of files) mocha.addFile(path.join(suite, file));
    return new Promise((resolve) => mocha.run(() => resolve(result)));
}

module.exports = { TESTS, fetchSuite, resolveAround, runMocha };
