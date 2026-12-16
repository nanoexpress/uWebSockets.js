/* Type tests of docs/index.d.ts: TypeScript written for express with @types/express 5 compiles unchanged when
 * express resolves to this package, and code of the uWS API compiles as before. No build needed:
 *
 *   node tests/types/run.js [--jobs <n>] [--keep] [filter...]
 *
 * filter: only the programs of these trees, module settings or TypeScript versions (package, nodenext, ts5);
 * --keep: leave the programs in the scratch directory (they are kept anyway when something fails).
 * The first run installs what package.json lists into tests/types/node_modules (npm, no scripts). Every
 * configuration is one tsc program (strict, noEmit) of the corpus, compiled against:
 *   reference  express and @types/express, @types/node and the typings of common middleware, as installed
 *   package    the same modules, with express and uWebSockets.js resolving to docs/index.d.ts as the
 *              package ships it (its package.json as on the binaries branch)
 *   bare       docs/index.d.ts alone: no @types/node, nothing else
 * in four module settings (commonjs with esModuleInterop; node16 in a CommonJS package; nodenext in an ES
 * module package; esnext with bundler resolution), skipLibCheck off and on, with TypeScript 6 and 5.
 *   express/          compiles everywhere (it needs no Node types)
 *   express-node/     streams, Node interop and middleware typings: compiles in reference and package
 *   uws/              the uWS API as it is imported today: compiles in package and bare
 *   extensions/       what the package has that Express has not (the JSON functions on express.json):
 *                     compiles in package and bare
 *   extensions-node/  the same with Node's types (a Buffer as the JSON text): compiles in package
 *   differences/      what @types/express declares that the runtime does not have: compiles in reference,
 *                     and in package has errors on exactly the lines marked "// differs"
 * A fifth setting, strictest, is nodenext with the flags strict leaves out (exactOptionalPropertyTypes,
 * noUncheckedIndexedAccess, noPropertyAccessFromIndexSignature, verbatimModuleSyntax, ...). The corpus is not
 * written for them, so there package and bare may have the errors reference has (same file, line and code),
 * and no other (uws/ is left out: it is not written for them either, and reference has nothing to compare
 * it with; extensions/ is written for them and has no errors there).
 * docs/index.d.ts also compiles alone with the lib of docs/tsconfig.json (es2017).
 * Exits with 1, listing the diagnostics, when any of this does not hold. Scratch: os.tmpdir()/uws-types */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const HERE = __dirname;
const ROOT = path.join(HERE, '..', '..');
const DECLARATIONS = path.join(ROOT, 'docs', 'index.d.ts');
const MODULES = path.join(HERE, 'node_modules');
const SCRATCH = path.join(os.tmpdir(), 'uws-types');
const PROGRAM_TIMEOUT_MS = 300000;

const COMPILERS = { 6: 'typescript', 5: 'typescript-5' };
const TREES = ['reference', 'package', 'bare'];
const DIRECTORIES = {
    reference: ['express', 'express-node', 'differences'],
    package: ['express', 'express-node', 'uws', 'extensions', 'extensions-node', 'differences'],
    bare: ['express', 'uws', 'extensions'],
};
const MODULE_SETTINGS = {
    commonjs: { type: 'commonjs', options: { module: 'commonjs', esModuleInterop: true } },
    node16: { type: 'commonjs', options: { module: 'node16' } },
    nodenext: { type: 'module', options: { module: 'nodenext' } },
    /* import = require() and require() are not for ES modules */
    bundler: { type: 'module', options: { module: 'esnext', moduleResolution: 'bundler' }, leaveOut: /\.c[jt]s$/ },
    strictest: {
        type: 'module',
        options: {
            module: 'nodenext',
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            noPropertyAccessFromIndexSignature: true,
            noImplicitOverride: true,
            noImplicitReturns: true,
            noFallthroughCasesInSwitch: true,
            isolatedModules: true,
            verbatimModuleSyntax: true,
        },
        relative: true,
        leaveOutDirectories: ['uws'],
    },
};
/* The package.json of the published package (the binaries branch), for the stand-ins of uWebSockets.js and express */
const PUBLISHED = { version: '0.0.0', main: 'index.js', types: './index.d.ts', exports: { import: './index.mjs', require: './index.js', types: './index.d.ts' } };
const MARK = /\/\/ differs:/;

function options(argv) {
    const result = { jobs: 4, keep: false, filter: [] };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--jobs') result.jobs = Number(argv[++i]);
        else if (argv[i] === '--keep') result.keep = true;
        else result.filter.push(argv[i]);
    }
    return result;
}

/* ---- the modules, the trees and the corpus ---- */

function installed() {
    const { devDependencies } = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
    return Object.entries(devDependencies).every(([name, spec]) => {
        try {
            return JSON.parse(fs.readFileSync(path.join(MODULES, name, 'package.json'), 'utf8')).version === spec.replace(/^npm:.*@/, '');
        } catch {
            return false;
        }
    });
}

function install() {
    if (installed()) return;
    console.log('installing the modules of the type tests');
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--cache', path.join(SCRATCH, 'npm-cache')], { cwd: HERE, stdio: 'inherit' });
}

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 4) + '\n');
}

/* A package as it is published, its declarations docs/index.d.ts (copied: tsc would follow a link to where it is) */
function standIn(modules, name) {
    const dir = path.join(modules, name);
    write(path.join(dir, 'package.json'), { name, ...PUBLISHED });
    fs.copyFileSync(DECLARATIONS, path.join(dir, 'index.d.ts'));
    write(path.join(dir, 'index.js'), '');
    write(path.join(dir, 'index.mjs'), '');
}

/* reference: the installed modules; package: them with express being this package; bare: this package alone.
 * Copies, as typings that import express have to find it next to them */
function makeTree(tree) {
    const modules = path.join(SCRATCH, tree, 'node_modules');
    const leaveOut = new Set(['.bin', '.package-lock.json', 'typescript', 'typescript-5']);
    if (tree === 'package') leaveOut.add('express').add(path.join('@types', 'express'));
    if (tree !== 'bare') {
        fs.cpSync(MODULES, modules, { recursive: true, filter: (source) => !leaveOut.has(path.relative(MODULES, source)) });
    }
    if (tree !== 'reference') {
        standIn(modules, 'express');
        standIn(modules, 'uWebSockets.js');
    }
    /* uWS.sqlite has its types from this package, which is installed here and not in bare */
    if (tree === 'package') {
        for (const file of ['package.json', 'index.d.ts', 'index.d.mts']) write(path.join(modules, '@nanoexpress', 'sqlite', file), fs.readFileSync(path.join(ROOT, 'sqlite', file), 'utf8'));
    }
}

function corpusFiles(dirs, leaveOut) {
    const files = ['assert.ts'];
    for (const dir of dirs) {
        for (const name of fs.readdirSync(path.join(HERE, dir)).sort()) {
            if (/\.(ts|cts|mts|cjs)$/.test(name) && !(leaveOut && leaveOut.test(name))) files.push(path.posix.join(dir, name));
        }
    }
    return files;
}

/* One directory per tree and module setting: the corpus, a package.json for the module format, a tsconfig
 * per skipLibCheck */
function makeProject(tree, moduleName) {
    const setting = MODULE_SETTINGS[moduleName];
    const dir = path.join(SCRATCH, tree, moduleName);
    const files = corpusFiles(DIRECTORIES[tree].filter((d) => !(setting.leaveOutDirectories || []).includes(d)), setting.leaveOut);
    for (const file of files) write(path.join(dir, file), fs.readFileSync(path.join(HERE, file), 'utf8'));
    write(path.join(dir, 'package.json'), { private: true, type: setting.type });
    for (const skipLibCheck of [false, true]) {
        write(path.join(dir, `tsconfig.${skipLibCheck ? 'skiplib' : 'checklib'}.json`), {
            compilerOptions: {
                strict: true,
                noEmit: true,
                target: 'es2022',
                allowJs: true,
                skipLibCheck,
                types: tree === 'bare' ? [] : ['node'],
                ...setting.options,
            },
            files,
        });
    }
    return { dir, files };
}

/* docs/index.d.ts alone, as docs/tsconfig.json compiles it for the documentation */
function makeDocsProject() {
    const dir = path.join(SCRATCH, 'docs');
    write(path.join(dir, 'index.d.ts'), fs.readFileSync(DECLARATIONS, 'utf8'));
    write(path.join(dir, 'tsconfig.checklib.json'), { compilerOptions: { strict: true, noEmit: true, lib: ['es2017'], types: [] }, files: ['index.d.ts'] });
    return { dir, files: ['index.d.ts'] };
}

/* ---- compiling ---- */

/* tsc's diagnostics: { file (relative to the project, '' for none), line, code, text } */
function compile(ts, project, tsconfig) {
    return new Promise((resolve) => {
        const tsc = path.join(MODULES, COMPILERS[ts], 'bin', 'tsc');
        const child = spawn(process.execPath, [tsc, '-p', tsconfig, '--pretty', 'false'], { cwd: project.dir });
        let output = '';
        child.stdout.on('data', (chunk) => output += chunk);
        child.stderr.on('data', (chunk) => output += chunk);
        const timer = setTimeout(() => child.kill('SIGKILL'), PROGRAM_TIMEOUT_MS);
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            const diagnostics = [];
            for (const line of output.split('\n')) {
                if (line.trim() === '' || /^Found \d+ errors?/.test(line)) continue;
                const match = /^(.+?)\((\d+),\d+\): (error|warning) (TS\d+): /.exec(line);
                if (match) {
                    const file = path.relative(project.dir, path.resolve(project.dir, match[1])).split(path.sep).join('/');
                    diagnostics.push({ file, line: Number(match[2]), code: match[4], text: line });
                } else if (/^\s/.test(line) && diagnostics.length !== 0) {
                    diagnostics[diagnostics.length - 1].text += '\n' + line;
                } else {
                    diagnostics.push({ file: '', line: 0, code: '', text: line });
                }
            }
            if (signal) diagnostics.push({ file: '', line: 0, code: '', text: `tsc ended by ${signal} after ${PROGRAM_TIMEOUT_MS / 1000}s` });
            else if (code !== 0 && diagnostics.length === 0) diagnostics.push({ file: '', line: 0, code: '', text: `tsc exited with ${code}` });
            resolve(diagnostics);
        });
    });
}

/* What does not hold in one program: in package, the errors of a file of differences/ have to be on its
 * marked lines, each of them; anything else is a failure, but where reference has it too in a relative
 * setting (baseline: the diagnostics of reference, there) */
function judge(tree, project, diagnostics, baseline) {
    if (baseline && tree === 'reference') return [];
    const failures = [];
    const known = new Set((baseline || []).map((d) => `${d.file}:${d.line}:${d.code}`));
    const marked = new Map();
    if (tree === 'package') {
        for (const file of project.files.filter((f) => f.startsWith('differences/'))) {
            const lines = fs.readFileSync(path.join(project.dir, file), 'utf8').split('\n');
            marked.set(file, new Set(lines.flatMap((text, i) => MARK.test(text) ? [i + 1] : [])));
        }
    }
    for (const d of diagnostics) {
        if (marked.has(d.file) && marked.get(d.file).has(d.line)) continue;
        if (d.file !== '' && known.has(`${d.file}:${d.line}:${d.code}`)) continue;
        failures.push(d.text);
    }
    for (const [file, lines] of marked) {
        for (const line of lines) {
            if (!diagnostics.some((d) => d.file === file && d.line === line)) failures.push(`${file}(${line}): no error on a line marked "differs"`);
        }
    }
    return failures;
}

async function main(opts) {
    install();
    fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 });
    const projects = new Map();
    for (const tree of TREES) {
        makeTree(tree);
        for (const moduleName of Object.keys(MODULE_SETTINGS)) projects.set(`${tree} ${moduleName}`, makeProject(tree, moduleName));
    }
    projects.set('bare docs', makeDocsProject());
    const jobs = [];
    for (const ts of Object.keys(COMPILERS).sort().reverse()) {
        for (const moduleName of [...Object.keys(MODULE_SETTINGS), 'docs']) {
            for (const tree of TREES) {
                const project = projects.get(`${tree} ${moduleName}`);
                if (project === undefined) continue;
                for (const skipLibCheck of moduleName === 'docs' ? [false] : [false, true]) {
                    const job = { ts, moduleName, tree, skipLibCheck, project };
                    /* a relative setting needs reference */
                    const needed = MODULE_SETTINGS[moduleName]?.relative && tree === 'reference';
                    if (needed || opts.filter.every((f) => f === tree || f === moduleName || f === `ts${ts}`)) jobs.push(job);
                }
            }
        }
    }
    const filtered = jobs.filter((job) => !(MODULE_SETTINGS[job.moduleName]?.relative && job.tree === 'reference')
        || jobs.some((other) => other !== job && other.ts === job.ts && other.moduleName === job.moduleName && other.skipLibCheck === job.skipLibCheck));
    jobs.length = 0;
    jobs.push(...filtered);

    let next = 0;
    const worker = async () => {
        while (next < jobs.length) {
            const job = jobs[next++];
            job.diagnostics = await compile(job.ts, job.project, `tsconfig.${job.skipLibCheck ? 'skiplib' : 'checklib'}.json`);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.jobs) }, worker));
    for (const job of jobs) {
        const reference = MODULE_SETTINGS[job.moduleName]?.relative
            ? jobs.find((r) => r.tree === 'reference' && r.ts === job.ts && r.moduleName === job.moduleName && r.skipLibCheck === job.skipLibCheck)
            : undefined;
        job.failures = judge(job.tree, job.project, job.diagnostics, reference && reference.diagnostics);
    }

    const line = (...cells) => cells.map((cell, i) => String(cell).padEnd([4, 10, 14, 12, 12][i] ?? 12)).join('').trimEnd();
    console.log(line('ts', 'module', 'skipLibCheck', ...TREES));
    let failed = 0;
    const rows = new Map();
    for (const job of jobs) {
        const key = `${job.ts} ${job.moduleName} ${job.skipLibCheck}`;
        if (!rows.has(key)) rows.set(key, { job, cells: Object.fromEntries(TREES.map((t) => [t, '-'])) });
        const baseline = MODULE_SETTINGS[job.moduleName]?.relative && job.tree === 'reference';
        rows.get(key).cells[job.tree] = baseline ? `base ${job.project.files.length}` : job.failures.length === 0 ? `ok ${job.project.files.length}` : `FAIL ${job.failures.length}`;
        failed += job.failures.length;
    }
    for (const { job, cells } of rows.values()) console.log(line(job.ts, job.moduleName, job.skipLibCheck ? 'on' : 'off', ...TREES.map((t) => cells[t])));
    for (const job of jobs) {
        if (job.failures.length === 0) continue;
        console.log(`\n--- TypeScript ${job.ts}, ${job.moduleName}, skipLibCheck ${job.skipLibCheck ? 'on' : 'off'}, ${job.tree} (${job.project.dir})`);
        for (const failure of job.failures) console.log(failure);
    }
    if (failed === 0 && !opts.keep) fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 });
    console.log(failed === 0 ? '\nall configurations hold' : `\n${failed} failures; the programs are in ${SCRATCH}`);
    process.exitCode = failed === 0 ? 0 : 1;
}

main(options(process.argv.slice(2))).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
