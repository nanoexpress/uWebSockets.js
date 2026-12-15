/* What require() does on an x64 processor without AVX2, BMI2 or FMA, which the addon is compiled for: it says so,
 * and does not end the process with "Illegal instruction". Where dlopen refuses the addon for it, the package loads
 * without it, as anywhere else its addon does not load (index.js). Copies of the addon find such a processor
 * anywhere: one asks for a level that no processor has, others have an invalid instruction in the place of one that
 * src/ProcessorCheck.h tries. On Windows and on arm64 the addon runs on every processor */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

if (process.arch !== 'x64' || process.platform === 'win32') {
    console.log('Skipped: the addon runs on every processor here');
    process.exit(0);
}

const dist = path.join(__dirname, '../dist');
/* musl libc (Alpine) has an addon of its own, which index.js tells by the Node.js built for it */
const musl = process.platform === 'linux' && !('RTLD_DEEPBIND' in os.constants.dlopen);
const name = `uws_${process.platform}_x64${musl ? '_musl' : ''}_${process.versions.modules}.node`;
const addon = fs.readFileSync(path.join(dist, name));
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true }));
fs.copyFileSync(path.join(dist, 'index.js'), path.join(folder, 'index.js'));
let failures = 0;

function check(what, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* Runs code in a process of its own, where load() requires a copy of the addon in which some bytes, in hex, are
 * replaced by others. Returns the exit code and all that was printed */
function run(code, replaced = {}) {
    const copy = Buffer.from(addon);
    for (const bytes in replaced) {
        let at = copy.indexOf(bytes, 0, 'hex');
        if (at === -1) throw new Error(`${bytes} is not in the addon: is it built with src/ProcessorCheck.h and linked as in build.c?`);
        for (; at !== -1; at = copy.indexOf(bytes, at + 1, 'hex')) {
            copy.write(replaced[bytes], at, 'hex');
        }
    }
    fs.writeFileSync(path.join(folder, name), copy);
    const { status, stdout, stderr } = spawnSync(process.execPath, ['-e', `const load = () => require(${JSON.stringify(folder)}); ${code}`], { encoding: 'utf8' });
    return `${status} ${stdout}${stderr}`;
}

const CATCH = 'try { load(); console.log("loaded"); } catch (e) { console.log(e.message.split("\\n")[0]); }';

check('this processor: loaded', run(CATCH), '0 loaded\n');
check('this processor: the SIGILL handler of the application stays', run(`
    process.on('SIGILL', () => { console.log('called'); process.exit(); });
    load();
    process.kill(process.pid, 'SIGILL');
    setTimeout(() => {}, 5000);
`), '0 called\n');

/* The instructions as they are tried, and ud2 for them, which is invalid on every processor */
const AVX2 = { c5fdfec0c5f877: '0f0b' }, BMI2 = { c4e37bf0c001: '0f0b' }, FMA = { c4e27999c0: '0f0b' };
for (const [missing, replaced] of [['AVX2', AVX2], ['BMI2', BMI2], ['FMA', FMA], ['AVX2 BMI2 FMA', { ...AVX2, ...BMI2, ...FMA }]]) {
    check(`without ${missing}: one line, exit code 1`, run(CATCH, replaced),
        `1 uWebSockets.js cannot run here: the processor or the virtual machine lacks ${missing}. On x64 it needs AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator).\n`);
}

/* On Linux the addon names the level it needs, for dlopen (GNU_PROPERTY_X86_ISA_1_NEEDED, 4 is x86-64-v3), which
 * refuses it on a processor that lacks it. The package loads without the addon then: what needs it says why when it
 * is called, and the Express API serves with node:http (tests/express/no-addon.js). LLD, which build.c does not
 * link with, writes none, and the dlopen of musl reads none: there the checks above are all */
if (process.platform === 'linux' && !musl && !addon.includes('Linker: LLD')) {
    const refused = { '028000c00400000004000000': '028000c00400000000800000' };
    check('a level this processor lacks: the package loads', run(CATCH, refused), '0 loaded\n');
    check('a level this processor lacks: App() says why', run('try { load().App(); console.log("an app"); } catch (e) { console.log(e.message.split("\\n")[0]); }', refused),
        '0 uWebSockets.js cannot run here: on x64 it needs a processor with AVX2, BMI2 and FMA (x86-64-v3: Intel since Haswell, AMD since Excavator), which this one or the virtual machine lacks. '
        + 'Its Express API works without the addon, served by node:http.\n');
}

if (failures) {
    console.error(`\n${failures} processor tests failed`);
    process.exit(1);
}
console.log('\nAll processor tests passed');
