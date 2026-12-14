'use strict';

// What the profile mode of run.js prints: for each subject, where its server spends the time of a request (CPU
// profile of the main thread: functions by self and by total time, with file and line, and the totals per group),
// what it allocates (exactly, and where, from the sampling heap profile), how often it calls into the addon, and
// what its threads other than the main one cost. With more than one subject, a table of them side by side first,
// and what the others spend beyond the first (uws).

const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const MODULES = path.join(HERE, 'node_modules') + path.sep;
const APP_FILES = new Set(['app.js', 'uws.js', 'hyper.js', 'data.js', 'server.js'].map((file) => path.join(HERE, file)));
const TOP = 25;

const GROUPS = [
  ['layer', "the layer's JavaScript"],
  ['application', 'the application (and its middleware from npm)'],
  ['addon', 'calls into the addon (uWS API)'],
  ['natives', 'V8 builtins and Node bindings'],
  ['node', "Node's JavaScript (node:*)"],
  ['gc', 'garbage collection (main thread)'],
  ['program', 'native code outside JS: uWS, libuv (and idle)'],
  ['kernel', 'the kernel (system time of the main thread)'],
];

function fileOf(url) {
  return url.startsWith('file://') ? decodeURIComponent(url.slice(7)) : url;
}

// the group a frame of a subject's profile counts in
function classifier(subject, target, nativeNames) {
  const layerDir = path.dirname(target) + path.sep;
  return (callFrame) => {
    const { functionName, url } = callFrame;
    if (url === '') {
      if (functionName === '(garbage collector)') return 'gc';
      // Node marks the whole poll phase of the event loop idle while a profile runs: what uWS does there outside JS
      if (functionName === '(program)' || functionName === '(idle)') return 'program';
      if (functionName === '(root)') return 'root';
      return nativeNames.has(functionName) ? 'addon' : 'natives';
    }
    if (url.startsWith('node:')) return 'node';
    const file = fileOf(url);
    if (APP_FILES.has(file)) return 'application';
    if (subject === 'uws-express') {
      if (file.startsWith(layerDir)) return 'layer';
      if (file.startsWith(MODULES)) return 'application';
    } else if (file.startsWith(MODULES)) {
      return file.startsWith(path.join(MODULES, 'cookie-parser') + path.sep) ? 'application' : 'layer';
    }
    return 'natives';
  };
}

function where(callFrame, target) {
  const { url, lineNumber } = callFrame;
  if (!url) return '';
  const file = fileOf(url);
  const base = [path.dirname(target), HERE].find((dir) => file.startsWith(dir + path.sep));
  const short = file.includes('/node_modules/') ? file.slice(file.lastIndexOf('/node_modules/') + 1) : base ? path.relative(base, file) : file;
  return `${short}:${lineNumber + 1}`;
}

const keyOf = (callFrame) => `${callFrame.functionName}|${callFrame.url}|${callFrame.lineNumber}|${callFrame.columnNumber}`;

// self and total samples per function, and per group, from a CPU profile (.cpuprofile of node:inspector)
function cpuProfile(file, classify) {
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  const nodes = new Map(profile.nodes.map((node) => [node.id, { ...node, self: 0 }]));
  for (const id of profile.samples) nodes.get(id).self++;
  const functions = new Map();
  const groups = {};
  const active = new Map();
  // depth first, keeping the functions on the path, so that a recursive function counts once in total
  const visit = (node) => {
    const key = keyOf(node.callFrame);
    let entry = functions.get(key);
    if (!entry) functions.set(key, (entry = { callFrame: node.callFrame, group: classify(node.callFrame), self: 0, total: 0 }));
    entry.self += node.self;
    groups[entry.group] = (groups[entry.group] ?? 0) + node.self;
    let subtree = node.self;
    active.set(key, (active.get(key) ?? 0) + 1);
    for (const child of node.children ?? []) subtree += visit(nodes.get(child));
    active.set(key, active.get(key) - 1);
    if (!active.get(key)) entry.total += subtree;
    return subtree;
  };
  visit(nodes.get(profile.nodes[0].id));
  return { functions: [...functions.values()], groups, samples: profile.samples.length, duration: (profile.endTime - profile.startTime) / 1e6 };
}

// bytes allocated per function, and per group, from a sampling heap profile
function heapProfile(file, classify) {
  const { head } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const functions = new Map();
  const groups = {};
  let total = 0;
  const visit = (node) => {
    const key = keyOf(node.callFrame);
    let entry = functions.get(key);
    if (!entry) functions.set(key, (entry = { callFrame: node.callFrame, group: classify(node.callFrame), self: 0 }));
    entry.self += node.selfSize;
    groups[entry.group] = (groups[entry.group] ?? 0) + node.selfSize;
    total += node.selfSize;
    for (const child of node.children) visit(child);
  };
  visit(head);
  return { functions: [...functions.values()], groups, total };
}

const fixed = (n, digits = 2) => (Number.isFinite(n) ? n.toFixed(digits) : 'n/a');
const integer = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : 'n/a');
const pad = (cells, widths) => cells.map((cell, i) => (i ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i]))).join('  ');

function table(header, rows) {
  const widths = header.map((_, i) => Math.max(...[header, ...rows].map((row) => String(row[i]).length)));
  return [pad(header, widths), ...rows.map((row) => pad(row, widths))].join('\n');
}

const rate = (load) => load.responses / load.seconds;
const processCpu = (load) => ((load.serverUserSeconds + load.serverSystemSeconds) / load.responses) * 1e6;

// what one subject's files say, per request. native: the µs per request of native code outside JS to take for it
// (by default its own, from its samples)
function analyse(subject, entry, dir, target, native) {
  const calls = entry.counts?.result ?? {};
  // the native functions of the profile with the name of a method of res or req the counting saw called
  const nativeNames = new Set(Object.keys(calls).map((name) => name.slice(name.indexOf('.') + 1)));
  const classify = classifier(subject, target, nativeNames);
  const cpu = cpuProfile(path.join(dir, entry.cpu.file), classify);
  const heap = heapProfile(path.join(dir, entry.heap.file), classify);
  const statsRequests = entry.stats.load.responses;
  const perRequest = (seconds) => (seconds / statsRequests) * 1e6;
  const threads = Object.fromEntries(Object.entries(entry.stats.threads).map(([name, [user, system]]) => [name, perRequest(user + system)]));
  // the main thread's cpu time per request without the profiler, which stretches it, is the kernel (its system time),
  // native code outside JS and the rest, shared among the other groups in proportion to their samples. Native code
  // outside JS is the share of the samples there (where the kernel is entered too), less the kernel: none where JS
  // enters the kernel itself (synchronous fs), whose time is then in the samples of those calls as well
  const kernel = perRequest(entry.stats.threads.main[1]);
  const outside = cpu.groups.program ?? 0;
  native ??= Math.max(0, (outside / cpu.samples) * threads.main - kernel);
  const usPerSample = (threads.main - kernel - native) / (cpu.samples - outside);
  const groups = Object.fromEntries(Object.entries(cpu.groups).map(([group, samples]) => [group, samples * usPerSample]));
  Object.assign(groups, { program: native, kernel });
  return {
    subject,
    rate: rate(entry.stats.load),
    processCpu: processCpu(entry.stats.load),
    instructions: entry.stats.load.serverInstructions / statsRequests,
    threads,
    sampleRate: cpu.samples / cpu.duration,
    allocated: entry.stats.result.allocated / statsRequests,
    gcs: entry.stats.result.gcs,
    statsRequests,
    profiledRate: rate(entry.cpu.load),
    profiledCpu: processCpu(entry.cpu.load),
    groups,
    functions: cpu.functions.map((f) => ({ ...f, selfUs: f.self * usPerSample, totalUs: f.total * usPerSample, where: where(f.callFrame, target) })),
    sampled: heap.total / entry.heap.load.responses,
    allocations: heap.functions.map((f) => ({ ...f, bytes: f.self / entry.heap.load.responses, where: where(f.callFrame, target) })),
    allocationGroups: Object.fromEntries(Object.entries(heap.groups).map(([group, bytes]) => [group, bytes / entry.heap.load.responses])),
    calls: Object.fromEntries(Object.entries(calls).map(([name, count]) => [name, count / entry.counts.load.responses])),
  };
}

const label = (f) => `${f.callFrame.functionName || '(anonymous)'}${f.where ? `  ${f.where}` : ''}`;

function printSubject(a) {
  console.log(`\n#### ${a.subject}\n`);
  console.log(`${integer(a.rate)} req/s, ${fixed(a.processCpu)} µs of process CPU and ${integer(a.instructions)} user-space instructions per request; ` +
    `profiled: ${integer(a.profiledRate)} req/s, ${fixed(a.profiledCpu)} µs/req, ${integer(a.sampleRate)} samples/s`);
  console.log(`CPU per request by thread (µs): ${Object.entries(a.threads).map(([name, us]) => `${name} ${fixed(us)}`).join(', ')}; ` +
    `the main thread's ${fixed(a.groups.kernel)} in the kernel`);
  const gcs = Object.entries(a.gcs).map(([kind, { count, ms }]) => `${kind} ${fixed((count / a.statsRequests) * 1e4, 1)} per 10k requests (${fixed((ms * 1e3) / a.statsRequests, 3)} µs/req)`).join(', ');
  console.log(`allocated per request: ${integer(a.allocated)} bytes (sampled: ${integer(a.sampled)}); garbage collections: ${gcs || 'none'}`);
  const busy = a.functions.filter((f) => f.group !== 'root');
  const top = (key) => busy.filter((f) => f[key] > 0).sort((x, y) => y[key] - x[key]).slice(0, TOP);
  console.log('\nself time, µs per request:\n');
  console.log(table(['function  file:line', 'µs/req', 'group'], top('selfUs').map((f) => [label(f), fixed(f.selfUs, 3), f.group])));
  console.log('\ntotal time, µs per request:\n');
  console.log(table(['function  file:line', 'µs/req', 'group'], top('totalUs').filter((f) => f.group !== 'program').map((f) => [label(f), fixed(f.totalUs, 3), f.group])));
  console.log('\nallocations, bytes per request (sampled):\n');
  console.log(table(['allocated in  file:line', 'B/req', 'group'], a.allocations.filter((f) => f.bytes > 0).sort((x, y) => y.bytes - x.bytes).slice(0, 15).map((f) => [label(f), integer(f.bytes), f.group])));
  const calls = Object.entries(a.calls).sort((x, y) => y[1] - x[1]);
  if (calls.length) console.log(`\ncalls into the addon per request: ${calls.map(([name, n]) => `${name} ${fixed(n)}`).join(', ')}`);
}

function report(scenario, dir, summary, o) {
  // the share of samples outside JS varies from one run to the next by more than the work there differs from a
  // subject to the next (it is uWS parsing the request and sending the response): the first subject's is taken for
  // all of them
  const [first, ...others] = Object.entries(summary.subjects);
  const floor = analyse(...first, dir, summary.target);
  const analyses = [floor, ...others.map(([subject, entry]) => analyse(subject, entry, dir, summary.target, floor.groups.program))];
  console.log(`\n### Profile of ${scenario.name}: ${scenario.what}\n`);
  console.log(`${summary.engine}, ${summary.connections} connections, target ${summary.target} (${summary.targetHash}), ${summary.date}`);
  if (analyses.length > 1) {
    const header = ['per request', ...analyses.map((a) => a.subject), ...analyses.slice(1).map((a) => `${a.subject} − ${floor.subject}`)];
    const row = (name, value, format = fixed) => [name, ...analyses.map((a) => format(value(a))), ...analyses.slice(1).map((a) => format(value(a) - value(floor)))];
    const rows = [
      row('process CPU, µs', (a) => a.processCpu),
      row('instructions', (a) => a.instructions, integer),
      row('main thread, µs', (a) => a.threads.main),
      ...GROUPS.map(([group, name]) => row(`  ${name}`, (a) => a.groups[group] ?? 0)),
      row('other threads, µs', (a) => Object.entries(a.threads).reduce((sum, [name, us]) => sum + (name === 'main' ? 0 : us), 0)),
      row('bytes allocated', (a) => a.allocated, integer),
      row('calls into the addon', (a) => Object.values(a.calls).reduce((sum, n) => sum + n, 0)),
    ];
    console.log(`\n${table(header, rows)}`);
    console.log(`\n(CPU, instructions, threads and the kernel come from a window without profiler. Native code outside JS is ${floor.subject}'s share of samples there, less its kernel, for every subject; ` +
      "the rest of the main thread's time is shared among the other groups in proportion to their samples)");
    for (const a of analyses.slice(1)) {
      const theirs = new Map(floor.functions.map((f) => [keyOf(f.callFrame), f]));
      const extra = a.functions
        .filter((f) => !['root', 'program'].includes(f.group))
        .map((f) => ({ ...f, delta: f.selfUs - (theirs.get(keyOf(f.callFrame))?.selfUs ?? 0) }))
        .filter((f) => f.delta > 0.005)
        .sort((x, y) => y.delta - x.delta)
        .slice(0, TOP);
      console.log(`\nwhat ${a.subject} spends beyond ${floor.subject}, by function (self time, µs per request):\n`);
      console.log(table(['function  file:line', 'µs/req', 'group'], extra.map((f) => [label(f), fixed(f.delta, 3), f.group])));
      const names = new Set([...Object.keys(a.calls), ...Object.keys(floor.calls)]);
      const callDelta = [...names].map((name) => [name, (a.calls[name] ?? 0) - (floor.calls[name] ?? 0)]).filter(([, n]) => Math.abs(n) >= 0.01).sort((x, y) => y[1] - x[1]);
      if (callDelta.length) console.log(`\ncalls into the addon beyond ${floor.subject}, per request: ${callDelta.map(([name, n]) => `${name} ${n > 0 ? '+' : ''}${fixed(n)}`).join(', ')}`);
    }
  }
  for (const a of analyses) printSubject(a);
}

module.exports = { report };
