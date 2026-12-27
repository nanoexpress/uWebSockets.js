/* server.shouldUpgradeCallback: asked for each request that wants an upgrade, whether the listeners get it */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/{*path}', (req, res) => res.send(`application, upgrade: ${req.upgrade}`));
    const server = await t.listen(app);
    t.record('default', { type: typeof server.shouldUpgradeCallback, own: Object.hasOwn(server, 'shouldUpgradeCallback'), without: server.shouldUpgradeCallback() });
    server.on('upgrade', (req, socket) => {
        t.record('upgrade', req.url);
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    });
    t.record('with a listener', server.shouldUpgradeCallback());
    server.shouldUpgradeCallback = function (req) {
        t.record('asked', { own: this === server, args: arguments.length, upgrade: req.upgrade, url: req.url, to: req.headers.upgrade });
        if (req.url === '/throws') throw new Error('not me');
        return req.url === '/yes';
    };
    const headers = { Connection: 'Upgrade', Upgrade: 'x' };
    await t.request({ path: '/yes', headers });
    await t.request({ path: '/no', headers });
    await t.request({ path: '/not-asked' });
    await t.request({ path: '/throws', headers, timeout: 200 });
    server.shouldUpgradeCallback = () => true;
    server.removeAllListeners('upgrade');
    await t.request({ path: '/nobody', headers });
};
