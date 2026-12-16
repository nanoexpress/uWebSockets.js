'use strict';
// node proxy.js <port>: a proxy to the server at PGTEST_PORT whose behaviour the client picks with application_name:
//   cut:N  ends the connection after N bytes of the server's. reset:N resets it. hang:N forwards no more.
//   chunk:N  forwards N bytes at a time. xor:N:V  byte N is changed by V. slow:MS  each piece that much later.
//   nocancel  cancel requests are dropped
const net = require('net');
const port = +process.argv[2], target = +process.env.PGTEST_PORT;
net.createServer(client => {
  client.setNoDelay(true);
  client.on('error', () => {});
  client.once('data', hello => {
    client.pause();
    const m = /application_name\0([^\0]*)/.exec(hello.toString('latin1'));
    const [mode, a, b] = (m ? m[1] : '').split(':');
    const n = +a;
    if (mode === 'mute') return;
    if (mode === 'drop') return client.destroy();
    if (mode === 'say') { client.end(Buffer.from(a, 'hex')); return; }
    const server = net.connect(target, '127.0.0.1', () => { server.write(hello); client.resume(); });
    server.setNoDelay(true);
    server.on('error', () => client.destroy());
    client.on('data', d => server.write(d));
    client.on('close', () => server.destroy());
    client.on('end', () => server.end());
    let sent = 0;
    const queue = []; let busy = false;
    const pump = () => {
      if (!queue.length) { busy = false; return; }
      busy = true;
      const d = queue[0], part = d.subarray(0, n);
      if (part.length === d.length) queue.shift(); else queue[0] = d.subarray(n);
      client.write(part, () => setTimeout(pump, 0));
    };
    server.on('data', d => {
      switch (mode) {
        case 'cut': case 'reset': case 'hang': {
          const left = n - sent;
          sent += d.length;
          if (left <= 0) return;
          client.write(d.subarray(0, left));
          if (sent >= n) { if (mode === 'cut') client.end(); else if (mode === 'reset') client.resetAndDestroy(); }
          return;
        }
        case 'xor':
          if (n >= sent && n < sent + d.length) { d = Buffer.from(d); d[n - sent] ^= +b; }
          sent += d.length;
          client.write(d);
          return;
        case 'chunk': queue.push(d); if (!busy) pump(); return;
        case 'slow': setTimeout(() => client.write(d), n); return;
      }
      client.write(d);
    });
    server.on('end', () => { if (mode === 'hang') return; if (mode === 'chunk') { const w = () => queue.length ? setTimeout(w, 1) : client.end(); return w(); } setTimeout(() => client.end(), mode === 'slow' ? n + 5 : 0); });
  });
}).listen(port, '127.0.0.1');
