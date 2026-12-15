/* Which requests go to the 'upgrade' listener, and which to the application */
const express = require('express');

const UPGRADE = [
    ['Connection: Upgrade', 'Upgrade: x'],
    ['Connection: upgrade', 'Upgrade: x'],
    ['Connection: keep-alive, Upgrade', 'Upgrade: x'],
    ['Connection: close, \t uPGRADE ,', 'Upgrade: x'],
    ['Connection: keep-alive', 'Connection: Upgrade', 'Upgrade: x'],
    ['Upgrade: x', 'Connection: Upgrade'],
    ['Connection: Upgrade', 'Upgrade: h2c, websocket'],
    ['Connection: Upgrade', 'Upgrade: x', 'Expect: 100-continue'],
    ['Connection: Upgrade'],
    ['Upgrade: x'],
    ['Connection: Upgrade', 'Upgrade:'],
    ['Connection: upgradex', 'Upgrade: x'],
    ['Connection: foo Upgrade', 'Upgrade: x'],
    ['Connection: upgrade;q=1', 'Upgrade: x'],
    ['X-Connection: Upgrade', 'Upgrade: x'],
];

module.exports = async (t) => {
    const app = express();
    app.all('/{*path}', (req, res) => res.send(`application, upgrade: ${req.upgrade}`));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket) => {
        t.record('upgrade', { method: req.method, version: req.httpVersion, connection: req.headers.connection, upgrade: req.headers.upgrade });
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    });
    for (const lines of UPGRADE) {
        await t.request({ path: '/up', headers: lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trimStart()]) });
    }
    const headers = { Connection: 'Upgrade', Upgrade: 'x' };
    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'QUERY']) await t.request({ method, path: '/up', headers });
    await t.request({ version: '1.0', path: '/up', headers });
};
