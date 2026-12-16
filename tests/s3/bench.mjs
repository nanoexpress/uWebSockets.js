/* Speed and memory of src/s3.js next to Bun's client and those of npm, all on one server, taking turns. Behind gw.sh:
 *   CLIENTS=/dir/with/node_modules tests/s3/gw.sh node tests/s3/bench.mjs speed|large|memory [rounds]
 * SUBJECTS="name=command client;..." says which. Prints medians, with the lowest and the highest behind. */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [, , what = 'speed', rounds = 7] = process.argv;
const subjects = process.env.SUBJECTS.split(';').map(s => { const [name, command] = s.split('='); return { name, command: command.split(' ') }; });
const pin = process.env.BENCH_CLIENT_CPU ? ['taskset', '-c', process.env.BENCH_CLIENT_CPU] : [];
const file = fileURLToPath(new URL('bench-client.mjs', import.meta.url));

function start({ command: [runtime, client] }) {
    const args = [...pin, runtime, file, client];
    const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
        async run(operation, n) {
            child.stdin.write(`${operation} ${n}\n`);
            const { value, done } = await lines.next();
            if (done) throw new Error('ended: ' + args.join(' '));
            const result = JSON.parse(value);
            if (result?.error) throw new Error(`${client} on ${runtime}, ${operation}: ${result.error}`);
            return result;
        },
        end: () => new Promise(resolve => { child.on('exit', resolve); child.stdin.end(); })
    };
}
const show = values => {
    values.sort((a, b) => a - b);
    const f = v => v >= 100 ? v.toFixed(0) : v.toFixed(1);
    return `${f(values[values.length >> 1])} (${f(values[0])}-${f(values[values.length - 1])})`;
};
const sets = {
    speed: { presign: 20000, 'write 1 kB': 700, 'read 1 kB': 1000, 'write 4 MiB': 12, 'read 4 MiB': 60, exists: 1000, stat: 1000, 'list 100': 100,
        'write 1 kB, 64 at once': 1500, 'read 1 kB, 64 at once': 2500 },
    large: { 'up 1 GB': 1, 'down 1 GB': 1 },
    memory: { idle: 1, '1000 small': 1000, '1000 at once': 1000, 'up 1 GB': 1, 'down 1 GB': 1 }
};
const operations = Object.entries(sets[what]).filter(([o]) => !process.env.ONLY || process.env.ONLY.split(';').includes(o));

const first = start(subjects[0]);
await first.run('prepare', 1);
if (what !== 'speed') await first.run('prepare 1 GB', 1);
await first.end();

const results = {};
const keep = (operation, name, result) => result && ((results[operation] ??= {})[name] ??= []).push(result);
if (what === 'memory') {
    for (let round = 0; round < rounds; round++) for (const [operation, n] of operations) for (const subject of subjects) {
        const child = start(subject);
        keep(operation, subject.name, await child.run(operation, n));
        await child.end();
    }
} else {
    const children = subjects.map(start);
    for (let round = what === 'large' ? 0 : -1; round < rounds; round++) for (const [operation, n] of operations) {
        /* Another one begins each time. What the first round gives, with nothing compiled, is thrown away but for 1 GB */
        for (let i = 0; i < subjects.length; i++) {
            const at = (i + round + 1) % subjects.length, result = await children[at].run(operation, n);
            if (round >= 0) keep(operation, subjects[at].name, result);
        }
    }
    await Promise.all(children.map(child => child.end()));
}
const columns = what === 'memory' ? ['peak', 'rss'] : ['wall', 'cpu'];
for (const operation in results) {
    console.log(`\n${operation} [${what === 'memory' ? 'MiB' : /GB/.test(operation) ? 'ms' : 'us'} ${columns.join(', ')}]`);
    for (const name in results[operation]) {
        const scale = /GB/.test(operation) && what !== 'memory' ? 1000 : 1;
        console.log('  ' + name.padEnd(12) + columns.map(c => show(results[operation][name].map(r => r[c] / scale)).padEnd(26)).join(' '));
    }
}
