'use strict';

// One subject of the benchmark serving one scenario on 127.0.0.1:<port>:
//   node server.js <subject> <scenario> <port> <target>        (bun server.js ... for uws and uws-express)
// <target> is the main file of this package. express, as app.js requires it, resolves to it for uws-express (any other
// module that looks for express still finds Express), and uWebSockets.js resolves to it for every subject, so that
// all of them run on the same native core. Prints "listening" once it accepts connections.
//
// With BENCH_CONTROL=1 it also reads commands on stdin, one per line, and answers each with one line of JSON. They
// are what the profile mode of run.js uses, on Node:
//   cpu-start <interval in µs>    start the CPU profiler
//   cpu-stop <file>               stop it, write the profile to the file
//   heap-start <interval in B>    start the sampling heap profiler, objects that were collected again included
//   heap-stop <file>              stop it, write the profile to the file
//   stats-start                   count the bytes allocated (Node 26) and the garbage collections from here on
//   stats-stop                    what they came to since stats-start
//   count-start                   count the calls into the methods of the native res and req from here on (this wraps
//                                 them, for good)
//   count-stop                    the counts since count-start

const Module = require('module');
const path = require('path');

const [subject, scenario, port, target] = process.argv.slice(2);
const HOST = '127.0.0.1';
const APP = path.join(__dirname, 'app.js');

const expressOf = {
  'uws-express': target,
  'ultimate-express': require.resolve('ultimate-express'),
};
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'express' && parent?.filename === APP && expressOf[subject]) return expressOf[subject];
  if (request === 'uWebSockets.js') return target;
  return resolveFilename.call(this, request, parent, ...rest);
};

function listening(ok) {
  if (!ok) {
    console.error(`${subject}: cannot listen on ${HOST}:${port}`);
    process.exit(1);
  }
  console.log('listening');
}

if (subject === 'uws') {
  require('./uws')(scenario).listen(HOST, Number(port), listening);
} else if (subject === 'hyper-express') {
  require('./hyper')(scenario).listen(Number(port), HOST).then(() => listening(true), () => listening(false));
} else {
  require('./app')(scenario).listen(Number(port), HOST, () => listening(true));
}

if (process.env.BENCH_CONTROL) control();

function control() {
  const fs = require('fs');
  const inspector = require('inspector');
  const net = require('net');
  const readline = require('readline');
  const v8 = require('v8');
  const { PerformanceObserver } = require('perf_hooks');

  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (err, result) => (err ? reject(err) : resolve(result))));

  // the prototypes of the res and req objects of uWS, shared by all of them: taken from a request to an app of
  // their own (only needed by the subjects that run on uWS)
  const nativePrototypes = () =>
    new Promise((resolve, reject) => {
      const uWS = require(target);
      const app = uWS.App().get('/*', (res, req) => {
        resolve({ res: Object.getPrototypeOf(res), req: Object.getPrototypeOf(req) });
        res.end();
      });
      app.listen(HOST, 0, (token) => {
        if (!token) return reject(new Error('cannot listen'));
        const socket = net.connect(uWS.us_socket_local_port(token), HOST, () => socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'));
        socket.on('data', () => {
          socket.destroy();
          app.close();
        });
      });
    });

  let counts = null;
  let gcs = null;
  let allocatedBefore = 0;
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const kind = entry.detail?.kind ?? entry.kind;
      const name = { 1: 'minor', 2: 'major', 4: 'incremental', 8: 'weakcb' }[kind] ?? String(kind);
      gcs[name] ??= { count: 0, ms: 0 };
      gcs[name].count++;
      gcs[name].ms += entry.duration;
    }
  });

  const wrap = (prototype, prefix) => {
    for (const name of Object.getOwnPropertyNames(prototype)) {
      const original = prototype[name];
      if (typeof original !== 'function' || name === 'constructor') continue;
      const key = prefix + name;
      prototype[name] = function () {
        counts[key] = (counts[key] ?? 0) + 1;
        return original.apply(this, arguments);
      };
    }
  };

  const commands = {
    async 'cpu-start'(interval) {
      await post('Profiler.enable');
      await post('Profiler.setSamplingInterval', { interval: Number(interval) });
      await post('Profiler.start');
    },
    async 'cpu-stop'(file) {
      const { profile } = await post('Profiler.stop');
      fs.writeFileSync(file, JSON.stringify(profile));
    },
    async 'heap-start'(interval) {
      await post('HeapProfiler.enable');
      await post('HeapProfiler.startSampling', { samplingInterval: Number(interval), includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    },
    async 'heap-stop'(file) {
      const { profile } = await post('HeapProfiler.stopSampling');
      fs.writeFileSync(file, JSON.stringify(profile));
    },
    async 'stats-start'() {
      gcs = {};
      gcObserver.observe({ entryTypes: ['gc'] });
      allocatedBefore = v8.getHeapStatistics().total_allocated_bytes ?? NaN;
    },
    async 'stats-stop'() {
      const allocated = (v8.getHeapStatistics().total_allocated_bytes ?? NaN) - allocatedBefore;
      gcObserver.disconnect();
      return { allocated, gcs };
    },
    async 'count-start'() {
      if (counts === null && subject !== 'express') {
        const prototypes = await nativePrototypes();
        wrap(prototypes.res, 'res.');
        wrap(prototypes.req, 'req.');
      }
      counts = {};
    },
    async 'count-stop'() {
      const result = counts;
      counts = {};
      return result;
    },
  };

  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const [command, argument] = line.trim().split(/\s+/);
    Promise.resolve(commands[command] ? commands[command](argument) : Promise.reject(new Error(`unknown command ${command}`))).then(
      (result) => console.log(JSON.stringify({ ok: true, result })),
      (err) => console.log(JSON.stringify({ ok: false, error: err.message })),
    );
  });
}
